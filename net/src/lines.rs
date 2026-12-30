//! Conversations by lines of text: with servers of boards, and with programs that are started here. Programs
//! on this computer can also call, and a browser shows the boards. One thread asks for events, and everything
//! that takes time happens on the threads of the runtime.

use futures_util::{SinkExt, StreamExt};
use http_body_util::{BodyExt, Full, Limited};
use hyper::{Method, Request, Response, StatusCode, body::{Bytes, Incoming}, header, server::conn::http1, service::service_fn};
use hyper_util::rt::TokioIo;
use serde::{Deserialize, Serialize};
use std::{collections::{HashMap, HashSet}, convert::Infallible, io::{self, Write}, process::Stdio, sync::{Arc, Mutex, MutexGuard}, time::{Duration, Instant, SystemTime}};
use tokio::{io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader}, net::{TcpListener, TcpStream}, process::Command, runtime::{Handle, Runtime}, sync::{OwnedSemaphorePermit, Semaphore, mpsc, oneshot, watch}, task::AbortHandle, time::{sleep_until, timeout}};
use tokio_tungstenite::tungstenite::{Message, protocol::WebSocketConfig};

/// To reach a server or an app, and for a server to answer a sign of life.
pub const REACH: Duration = Duration::from_secs(if cfg!(test) { 2 } else { 20 });
/// How often to look whether a server is still there. A computer that has slept looks at once.
const LOOK: Duration = Duration::from_secs(45);
const TICK: Duration = Duration::from_secs(5);
/// More than any message or line that swarmpeer needs.
pub const LONGEST: usize = 16 << 20;
/// For all events together that nobody has asked for yet. Who says more than fits has to wait.
const ROOM: usize = 4 * LONGEST;
/// For a program to end by itself after its conversation is closed.
const GRACE: Duration = Duration::from_secs(10);
/// For what a program has left running to put out more, once it has ended itself.
const REST: Duration = Duration::from_secs(1);
/// So many messages can wait for a server or a program. One that takes none of them for so long is broken.
const WAITING: usize = 1000;
/// What a program complains about is only for people, so the end of it is enough.
const COMPLAINT: usize = 2000;

#[derive(Serialize)]
pub enum Event {
    Text { id: u64, text: String },
    /// Nothing comes from there any more. `code` is the server's reason, or 0, or how a program ended.
    Closed { id: u64, code: u64, why: String },
    /// A program on this computer waits for an answer.
    Called { call: u64, text: String },
    /// It does not wait any more.
    Gone { call: u64 },
}

/// A program to start.
#[derive(Deserialize)]
pub struct Program {
    path: String,
    args: Vec<String>,
    folder: String,
    /// What is different in its environment.
    env: Vec<Variable>,
    /// If there is an input, it is all that the program gets. Otherwise lines can be sent to it.
    input: Option<String>,
    /// In seconds.
    patience: u64,
}

#[derive(Deserialize)]
struct Variable {
    name: String,
    /// Nothing means that the variable is taken away.
    value: Option<String>,
}

pub struct Lines {
    runtime: Runtime,
    teller: Teller,
    /// The events, and the one that was asked for last.
    told: Mutex<(mpsc::UnboundedReceiver<Told>, Option<Vec<u8>>)>,
    open: Mutex<HashMap<u64, mpsc::Sender<String>>>,
    /// The connections with servers.
    servers: Mutex<HashMap<u64, AbortHandle>>,
    /// The sockets to which something is being written.
    busy: Arc<Mutex<HashSet<String>>>,
    calls: Arc<Mutex<Calls>>,
}

/// An event, with the room that it takes.
type Told = (Event, OwnedSemaphorePermit);

#[derive(Clone)]
struct Teller {
    queue: mpsc::UnboundedSender<Told>,
    room: Arc<Semaphore>,
    runtime: Handle,
}

impl Teller {
    async fn tell(&self, event: Event) {
        let size = 1000 + if let Event::Text { text, .. } | Event::Called { text, .. } = &event { text.len() } else { 0 };
        if let Ok(room) = self.room.clone().acquire_many_owned(size.min(ROOM) as u32).await {
            let _ = self.queue.send((event, room));
        }
    }

    /// For where nothing can wait.
    fn tell_later(&self, event: Event) {
        let teller = self.clone();
        self.runtime.spawn(async move { teller.tell(event).await });
    }
}

/// Programs on this computer that wait for an answer.
#[derive(Default)]
struct Calls {
    last: u64,
    waiting: HashMap<u64, oneshot::Sender<String>>,
}

fn held<T>(lock: &Mutex<T>) -> MutexGuard<'_, T> {
    lock.lock().unwrap_or_else(|broken| broken.into_inner())
}

impl Lines {
    pub fn start() -> io::Result<Self> {
        // It is set already if this process has started before.
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        // Whoever writes to a program that has ended would end too. Only the main program of Rust itself takes care of that.
        #[cfg(unix)]
        unsafe { libc::signal(libc::SIGPIPE, libc::SIG_IGN) };
        let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build()?;
        let (queue, told) = mpsc::unbounded_channel();
        let teller = Teller { queue, room: Arc::new(Semaphore::new(ROOM)), runtime: runtime.handle().clone() };
        Ok(Self { runtime, teller, told: Mutex::new((told, None)), open: Default::default(), servers: Default::default(), busy: Default::default(), calls: Default::default() })
    }

    pub fn next(&self, patience: Duration) -> u64 {
        let mut told = held(&self.told);
        let next = self.runtime.block_on(async { timeout(patience, told.0.recv()).await });
        told.1 = next.ok().flatten().and_then(|(event, _)| serde_json::to_vec(&event).ok());
        told.1.as_ref().map_or(0, |event| event.len() as u64)
    }

    pub fn take(&self) -> Option<Vec<u8>> {
        held(&self.told).1.take()
    }

    fn begin(&self, id: u64) -> (mpsc::Receiver<String>, Teller) {
        let (say, said) = mpsc::channel(WAITING);
        held(&self.open).insert(id, say);
        (said, self.teller.clone())
    }

    pub fn connect(&self, id: u64, url: String) {
        let (said, teller) = self.begin(id);
        let server = self.runtime.spawn(async move {
            let (code, why) = talk(id, &url, said, &teller).await;
            teller.tell(Event::Closed { id, code, why }).await;
        });
        held(&self.servers).insert(id, server.abort_handle());
    }

    /// `program` is the JSON of a `Program`.
    pub fn run(&self, id: u64, program: String) {
        let (said, teller) = self.begin(id);
        self.runtime.spawn(async move {
            let (code, why) = match serde_json::from_str::<Program>(&program) {
                Ok(program) => {
                    let (path, patience) = (program.path.clone(), Duration::from_secs(program.patience));
                    match timeout(patience, work(id, program, said, &teller)).await {
                        Ok(ended) => ended.unwrap_or_else(|e| (NOT_STARTED, format!("cannot start {path}: {e}"))),
                        Err(_) => (STOPPED, "it took too long".into()),
                    }
                }
                Err(e) => (NOT_STARTED, e.to_string()),
            };
            teller.tell(Event::Closed { id, code, why }).await;
        });
    }

    /// Write to a socket on this computer. It ends like a program does.
    pub fn tell(&self, id: u64, path: String, text: String) {
        let (teller, busy) = (self.teller.clone(), self.busy.clone());
        let not_taken = || "the app does not take it".to_owned();
        // Windows cannot interrupt this. If the app takes nothing, it goes on until the app ends. Nobody waits for that, but
        // until then nothing else can be written there.
        if !held(&busy).insert(path.clone()) {
            return teller.tell_later(Event::Closed { id, code: NOT_STARTED, why: not_taken() });
        }
        let writing = self.runtime.spawn_blocking(move || {
            let ended = match entrance(&path) {
                Ok(mut there) => there.write_all(text.as_bytes()).map_or_else(|e| (STOPPED, e.to_string()), |()| (0, String::new())),
                Err(e) => (NOT_STARTED, e.to_string()),
            };
            held(&busy).remove(&path);
            ended
        });
        self.runtime.spawn(async move {
            let (code, why) = timeout(REACH, writing).await.ok().and_then(Result::ok).unwrap_or_else(|| (STOPPED, not_taken()));
            teller.tell(Event::Closed { id, code, why }).await;
        });
    }

    pub fn send(&self, id: u64, text: String) {
        let mut open = held(&self.open);
        if open.get(&id).is_some_and(|say| say.try_send(text).is_err()) {
            open.remove(&id);
        }
    }

    /// End a conversation. A program still gets everything, and has a moment to end by itself. A server hears nothing more,
    /// because what waits for a connection may not be meant any more when there is one.
    pub fn close(&self, id: u64) {
        held(&self.open).remove(&id);
        if let Some(server) = held(&self.servers).remove(&id) {
            server.abort();
        }
    }

    /// Take calls from this computer at a port. 0 means any one. Returns which it is.
    pub fn listen(&self, port: u16) -> io::Result<u16> {
        let listener = self.runtime.block_on(TcpListener::bind(("127.0.0.1", port)))?;
        let port = listener.local_addr()?.port();
        let (teller, calls) = (self.teller.clone(), self.calls.clone());
        self.runtime.spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    continue;
                };
                let (teller, calls) = (teller.clone(), calls.clone());
                let service = service_fn(move |request| reply(request, teller.clone(), calls.clone()));
                tokio::spawn(http1::Builder::new().serve_connection(TokioIo::new(stream), service));
            }
        });
        Ok(port)
    }

    pub fn answer(&self, call: u64, text: String) {
        if let Some(waiting) = held(&self.calls).waiting.remove(&call) {
            let _ = waiting.send(text);
        }
    }
}

/// Talk with a server until one side ends it. Returns the server's reason, and what to tell about it.
async fn talk(id: u64, url: &str, mut said: mpsc::Receiver<String>, teller: &Teller) -> (u64, String) {
    let limits = WebSocketConfig::default().max_message_size(Some(LONGEST)).max_frame_size(Some(LONGEST));
    let reached = timeout(REACH, tokio_tungstenite::connect_async_with_config(url, Some(limits), true)).await;
    let (mut out, mut back) = match reached {
        Ok(Ok((line, _))) => line.split(),
        Ok(Err(e)) => return (0, e.to_string()),
        Err(_) => return (0, "the server does not answer".into()),
    };
    // A server that takes nothing any more is as good as gone.
    let mut say = async |message| match timeout(REACH, out.send(message)).await {
        Ok(sent) => sent.map_err(|e| e.to_string()),
        Err(_) => Err("the server takes nothing any more".to_owned()),
    };
    let mut heard = Instant::now();
    let mut asked: Option<Instant> = None;
    let mut clocks = (Instant::now(), SystemTime::now());
    let mut tick = tokio::time::interval(TICK);
    loop {
        tokio::select! {
            message = said.recv() => {
                // Too much was waiting for this server.
                let Some(message) = message else { return (0, "the server takes nothing any more".into()) };
                if let Err(why) = say(Message::text(message)).await { return (0, why) }
            }
            message = back.next() => {
                heard = Instant::now();
                asked = None;
                match message {
                    Some(Ok(Message::Text(text))) => teller.tell(Event::Text { id, text: text.to_string() }).await,
                    Some(Ok(Message::Close(why))) => {
                        return why.map_or((0, String::new()), |why| (u16::from(why.code).into(), why.reason.to_string()));
                    }
                    Some(Ok(_)) => {}
                    Some(Err(e)) => return (0, e.to_string()),
                    None => return (0, "the connection was lost".into()),
                }
            }
            _ = tick.tick() => {
                // The clock for waiting stands still while the computer sleeps, the one on the wall does not.
                let slept = clocks.1.elapsed().unwrap_or_default() > clocks.0.elapsed() + TICK;
                clocks = (Instant::now(), SystemTime::now());
                if asked.is_some_and(|at| at.elapsed() > REACH) { return (0, "the server is gone".into()) }
                if asked.is_none() && (slept || heard.elapsed() > LOOK) {
                    asked = Some(Instant::now());
                    if let Err(why) = say(Message::Ping(Default::default())).await { return (0, why) }
                }
            }
        }
    }
}

/// How a program ended that did not start, and one that was stopped or killed.
const NOT_STARTED: u64 = 1000;
const STOPPED: u64 = 1001;

/// Stops everything that a program has started, unless the program ended by itself. What it leaves behind then
/// is meant to go on, like the service that a command of Codex starts.
#[cfg(unix)]
struct Family(Option<u32>);

#[cfg(unix)]
impl Drop for Family {
    fn drop(&mut self) {
        if let Some(leader) = self.0 {
            unsafe { libc::killpg(leader as i32, libc::SIGKILL) };
        }
    }
}

/// The next line without its end, or nothing if there are no more. One that is too long comes back empty, because
/// half of it would mean something else.
async fn next_line(from: &mut (impl AsyncBufRead + Unpin)) -> Option<Vec<u8>> {
    let (mut line, mut fits) = (Vec::new(), true);
    loop {
        let part = from.fill_buf().await.ok()?;
        if part.is_empty() { return (!line.is_empty()).then_some(line) }
        let end = part.iter().position(|byte| *byte == b'\n');
        let piece = &part[..end.unwrap_or(part.len())];
        fits &= line.len() + piece.len() <= LONGEST;
        if fits { line.extend_from_slice(piece) } else { line = Vec::new() }
        let used = piece.len() + usize::from(end.is_some());
        from.consume(used);
        if end.is_some() { return Some(line) }
    }
}

/// The last part of a text that may be very long.
async fn last_part(mut from: impl AsyncRead + Unpin) -> String {
    let (mut text, mut part) = (Vec::new(), [0; 4096]);
    while let Ok(length @ 1..) = from.read(&mut part).await {
        text.extend_from_slice(&part[..length]);
        text.drain(..text.len().saturating_sub(COMPLAINT));
    }
    String::from_utf8_lossy(&text).trim().to_owned()
}

/// npm installs a program for Windows as a script that starts Node.js with another script, which this finds. The
/// first script could not take a text with several lines.
#[cfg(any(windows, test))]
fn script_in(shim: &str) -> Option<&str> {
    let (_, rest) = shim.rsplit_once(r#""%dp0%\"#)?;
    Some(rest.split_once(r#"" %*"#)?.0)
}

/// What to start for a program, and with which arguments. Windows itself only looks for programs that end with `.exe`.
#[cfg(windows)]
fn command_for(program: &Program) -> Command {
    let given = program.env.iter().find(|v| v.name == "PATH").and_then(|v| v.value.clone());
    let folders = given.map(Into::into).or_else(|| std::env::var_os("PATH")).unwrap_or_default();
    let find = |name: &str, ends: &[&str]| std::env::split_paths(&folders).flat_map(|folder| ends.iter().map(move |end| folder.join(format!("{name}{end}"))).collect::<Vec<_>>()).find(|path| path.is_file());
    let path = find(&program.path, &[".exe", ".cmd", ".bat"]).unwrap_or_else(|| program.path.clone().into());
    let shim = if path.extension().is_some_and(|end| end == "cmd") { std::fs::read_to_string(&path).unwrap_or_default() } else { String::new() };
    let mut command = match (script_in(&shim), find("node", &[".exe"])) {
        (Some(script), Some(node)) => {
            let mut command = Command::new(node);
            command.arg(path.with_file_name(script));
            command
        }
        _ => Command::new(path),
    };
    command.args(&program.args);
    command
}

#[cfg(not(windows))]
fn command_for(program: &Program) -> Command {
    let mut command = Command::new(&program.path);
    command.args(&program.args);
    command
}

/// Start a program and talk with it until it ends. Dropping this kills it.
async fn work(id: u64, program: Program, mut said: mpsc::Receiver<String>, teller: &Teller) -> io::Result<(u64, String)> {
    let mut command = command_for(&program);
    command.current_dir(&program.folder).kill_on_drop(true);
    command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    for Variable { name, value } in &program.env {
        match value {
            Some(value) => command.env(name, value),
            None => command.env_remove(name),
        };
    }
    #[cfg(unix)]
    command.process_group(0);
    // Otherwise every program opens a window.
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    let mut child = command.spawn()?;
    #[cfg(unix)]
    let mut family = Family(child.id());
    let (stdin, stdout, stderr) = (child.stdin.take(), child.stdout.take(), child.stderr.take());
    let complaint = tokio::spawn(async move { Some(last_part(stderr?).await) });
    let writing = async move {
        let Some(mut stdin) = stdin else { return };
        if let Some(input) = program.input {
            let _ = stdin.write_all(input.as_bytes()).await;
            drop(stdin);
            while said.recv().await.is_some() {}
            return;
        }
        while let Some(line) = said.recv().await {
            // Whatever is wrong shows in how the program ends.
            let _ = stdin.write_all(format!("{line}\n").as_bytes()).await;
        }
        drop(stdin);
        tokio::time::sleep(GRACE).await;
    };
    // Everything that the program itself has put out arrives, however long that takes. But what it leaves running may
    // keep the output open for ever.
    let (end, mut ended) = watch::channel(None::<Instant>);
    let teller = teller.clone();
    let output = tokio::spawn(async move {
        let Some(mut stdout) = stdout.map(BufReader::new) else { return };
        loop {
            let line = tokio::select! {
                biased;
                line = next_line(&mut stdout) => line,
                () = async {
                    let at = ended.wait_for(Option::is_some).await.ok().and_then(|at| *at);
                    sleep_until((at.unwrap_or_else(Instant::now) + REST).into()).await;
                } => None,
            };
            let Some(line) = line else { return };
            teller.tell(Event::Text { id, text: String::from_utf8_lossy(&line).trim_end().to_owned() }).await;
        }
    });
    let ended = tokio::select! {
        ended = child.wait() => ended?,
        () = writing => return Ok((STOPPED, "it was stopped".into())),
    };
    #[cfg(unix)]
    family.0.take();
    let _ = end.send(Some(Instant::now()));
    let _ = output.await;
    let why = timeout(REST, complaint).await.ok().and_then(Result::ok).flatten();
    Ok((ended.code().map_or(STOPPED, |code| code as u32 as u64), why.unwrap_or_default()))
}

// Programs on this computer. They call with a POST request, and a browser gets the page that does the same.

/// A call that waits for its answer. It ends when the caller goes away.
struct Waiting {
    call: u64,
    calls: Arc<Mutex<Calls>>,
    teller: Teller,
}

impl Drop for Waiting {
    fn drop(&mut self) {
        if held(&self.calls).waiting.remove(&self.call).is_some() {
            self.teller.tell_later(Event::Gone { call: self.call });
        }
    }
}

async fn reply(request: Request<Incoming>, teller: Teller, calls: Arc<Mutex<Calls>>) -> Result<Response<Full<Bytes>>, Infallible> {
    let page = match (request.method(), request.uri().path()) {
        (&Method::GET, "/") => Some(("text/html; charset=utf-8", include_str!("../../view/index.html").to_owned())),
        (&Method::GET, "/view.css") => Some(("text/css; charset=utf-8", include_str!("../../view/view.css").to_owned())),
        (&Method::GET, "/view.js") => Some(("text/javascript; charset=utf-8", include_str!("../../view/view.js").to_owned())),
        (&Method::POST, "/") => call(request, teller, calls).await.map(|answer| ("application/json", answer)),
        _ => None,
    };
    let status = if page.is_some() { StatusCode::OK } else { StatusCode::NOT_FOUND };
    let (kind, text) = page.unwrap_or_default();
    let mut response = Response::new(Full::new(Bytes::from(text)));
    *response.status_mut() = status;
    for (name, value) in [
        (header::CONTENT_TYPE, kind),
        (header::CACHE_CONTROL, "no-store"),
        (header::REFERRER_POLICY, "no-referrer"),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        // What others write can never run there, or send anything anywhere.
        (header::CONTENT_SECURITY_POLICY, "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"),
    ] {
        response.headers_mut().insert(name, header::HeaderValue::from_static(value));
    }
    Ok(response)
}

async fn call(request: Request<Incoming>, teller: Teller, calls: Arc<Mutex<Calls>>) -> Option<String> {
    let body = Limited::new(request.into_body(), LONGEST).collect().await.ok()?.to_bytes();
    let text = String::from_utf8(body.into()).ok()?;
    let (answer, answered) = oneshot::channel();
    let call = {
        let mut calls = held(&calls);
        calls.last += 1;
        let call = calls.last;
        calls.waiting.insert(call, answer);
        call
    };
    let _waiting = Waiting { call, calls, teller: teller.clone() };
    teller.tell(Event::Called { call, text }).await;
    answered.await.ok()
}

/// Call the program that listens on a port of this computer, and wait for its answer.
pub fn ask(port: u16, text: &[u8], patience: Duration) -> io::Result<Vec<u8>> {
    tokio::runtime::Builder::new_current_thread().enable_all().build()?.block_on(async {
        timeout(patience, async {
            let mut stream = TcpStream::connect(("127.0.0.1", port)).await?;
            let head = format!("POST / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nContent-Length: {}\r\n\r\n", text.len());
            stream.write_all(&[head.as_bytes(), text].concat()).await?;
            let mut said = Vec::new();
            stream.read_to_end(&mut said).await?;
            let end = said.windows(4).position(|four| four == b"\r\n\r\n").ok_or(io::ErrorKind::InvalidData)?;
            if !said.starts_with(b"HTTP/1.1 200 ") { return Err(io::ErrorKind::InvalidData.into()) }
            Ok(said.split_off(end + 4))
        }).await?
    })
}

/// On Linux, a name with this sign is no file. `relay` makes such ones.
#[cfg(target_os = "linux")]
fn connect(path: &str) -> io::Result<std::os::unix::net::UnixStream> {
    use std::os::{linux::net::SocketAddrExt, unix::net::{SocketAddr, UnixStream}};
    match path.strip_prefix('@') {
        Some(name) => UnixStream::connect_addr(&SocketAddr::from_abstract_name(name)?),
        None => UnixStream::connect(path),
    }
}

#[cfg(all(unix, not(target_os = "linux")))]
fn connect(path: &str) -> io::Result<std::os::unix::net::UnixStream> { std::os::unix::net::UnixStream::connect(path) }

#[cfg(unix)]
fn entrance(path: &str) -> io::Result<impl Write> {
    let stream = connect(path)?;
    stream.set_write_timeout(Some(REACH))?;
    Ok(stream)
}

#[cfg(windows)]
fn entrance(path: &str) -> io::Result<impl Write> {
    std::fs::OpenOptions::new().write(true).open(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn told(lines: &Lines) -> serde_json::Value {
        assert!(lines.next(Duration::from_secs(5)) > 0, "no event");
        serde_json::from_slice(&lines.take().unwrap()).unwrap()
    }

    #[test]
    fn a_program_on_this_computer_gets_its_answer() {
        let lines = Lines::start().unwrap();
        let port = lines.listen(0).unwrap();
        assert!(lines.listen(port).is_err(), "it is taken");
        let question = "質問".repeat(100_000);
        let caller = std::thread::spawn({
            let question = question.clone();
            move || ask(port, question.as_bytes(), Duration::from_secs(5))
        });
        let event = told(&lines);
        assert_eq!(event["Called"]["text"], question);
        lines.answer(event["Called"]["call"].as_u64().unwrap(), "答え".into());
        assert_eq!(caller.join().unwrap().unwrap(), "答え".as_bytes());
        assert!(ask(port, b"nobody answers", Duration::from_millis(100)).is_err());
        let call = told(&lines)["Called"]["call"].clone();
        assert_eq!(told(&lines)["Gone"]["call"], call);
        assert!(ask(1, b"nobody is there", Duration::from_secs(1)).is_err());
    }

    #[test]
    fn a_browser_gets_the_page_and_nothing_else() {
        use std::io::Read;
        let lines = Lines::start().unwrap();
        let port = lines.listen(0).unwrap();
        let get = |what: &str| {
            let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
            write!(stream, "{what} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n").unwrap();
            let mut said = String::new();
            stream.read_to_string(&mut said).unwrap();
            said
        };
        assert!(get("GET /").contains("default-src 'none'"));
        for (what, status) in [("GET /", 200), ("GET /view.js", 200), ("GET /view.css", 200), ("GET /key", 404), ("DELETE /", 404)] {
            assert!(get(what).starts_with(&format!("HTTP/1.1 {status} ")), "{what}");
        }
    }

    #[test]
    fn a_conversation_with_a_server_goes_both_ways_until_it_ends() {
        let lines = Lines::start().unwrap();
        let listener = lines.runtime.block_on(TcpListener::bind("127.0.0.1:0")).unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        lines.runtime.spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut line = tokio_tungstenite::accept_async(stream).await.unwrap();
            let first = line.next().await.unwrap().unwrap();
            line.send(first).await.unwrap();
            let why = tokio_tungstenite::tungstenite::protocol::CloseFrame { code: 4003.into(), reason: "out".into() };
            line.close(Some(why)).await.unwrap();
        });
        lines.connect(7, url);
        lines.send(7, "sent before it was open".into());
        assert_eq!(told(&lines)["Text"]["text"], "sent before it was open");
        assert_eq!(told(&lines)["Closed"], serde_json::json!({ "id": 7, "code": 4003, "why": "out" }));
        lines.connect(8, "ws://127.0.0.1:1".into());
        assert_eq!(told(&lines)["Closed"]["id"], 8);
        // What waits for a connection is not said any more after the end.
        let listener = lines.runtime.block_on(TcpListener::bind("127.0.0.1:0")).unwrap();
        lines.connect(9, format!("ws://{}", listener.local_addr().unwrap()));
        lines.send(9, "too late".into());
        std::thread::sleep(Duration::from_millis(100));
        lines.close(9);
        let heard = lines.runtime.block_on(async {
            let mut heard = Vec::new();
            let _ = listener.accept().await.unwrap().0.read_to_end(&mut heard).await;
            String::from_utf8(heard).unwrap()
        });
        assert!(heard.starts_with("GET /") && !heard.contains("too late"), "{heard}");
        assert_eq!(lines.next(Duration::from_millis(1)), 0);
    }

    #[cfg(unix)]
    #[test]
    fn a_program_talks_by_lines_until_it_ends() {
        let lines = Lines::start().unwrap();
        let run = |id, script: &str, input: Option<&str>, patience| {
            lines.run(id, serde_json::json!({
                "path": "/bin/sh", "args": ["-c", script], "folder": "/", "input": input, "patience": patience,
                "env": [{ "name": "GIVEN", "value": "値" }, { "name": "HOME", "value": null }],
            }).to_string());
        };
        run(1, "echo \"$GIVEN${HOME-none}\"; read line; echo \"got $line\"; echo wrong >&2; exit 3", None, 5);
        assert_eq!(told(&lines)["Text"]["text"], "値none");
        lines.send(1, "a line".into());
        assert_eq!(told(&lines)["Text"]["text"], "got a line");
        assert_eq!(told(&lines)["Closed"], serde_json::json!({ "id": 1, "code": 3, "why": "wrong" }));
        run(2, "cat", Some("all of it\nin lines"), 5);
        assert_eq!(told(&lines)["Text"]["text"], "all of it");
        assert_eq!(told(&lines)["Text"]["text"], "in lines");
        assert_eq!(told(&lines)["Closed"]["code"], 0);
        run(5, "cat; echo done", None, 5);
        lines.close(5);
        assert_eq!(told(&lines)["Text"]["text"], "done");
        assert_eq!(told(&lines)["Closed"]["code"], 0);
        lines.run(4, serde_json::json!({ "path": "/nowhere", "args": [], "folder": "/", "input": "", "patience": 1, "env": [] }).to_string());
        let ended = told(&lines)["Closed"].clone();
        assert_eq!(ended["code"], 1000);
        assert!(ended["why"].as_str().unwrap().starts_with("cannot start /nowhere: "));
        // A command may leave a service behind, which goes on and holds the output open.
        run(6, "sleep 30 & echo $!", Some(""), 20);
        let service: i32 = told(&lines)["Text"]["text"].as_str().unwrap().parse().unwrap();
        assert_eq!(told(&lines)["Closed"], serde_json::json!({ "id": 6, "code": 0, "why": "" }));
        assert_eq!(unsafe { libc::kill(service, libc::SIGKILL) }, 0, "it was stopped");
    }

    #[test]
    fn a_program_that_npm_has_installed_is_found_in_its_script() {
        let shim = "@ECHO off\r\nIF EXIST \"%dp0%\\node.exe\" (\r\n  SET \"_prog=%dp0%\\node.exe\"\r\n) ELSE (\r\n  SET \"_prog=node\"\r\n)\r\nendLocal & \"%_prog%\"  \"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js\" %*\r\n";
        assert_eq!(script_in(shim), Some(r"node_modules\@openai\codex\bin\codex.js"));
        assert_eq!(script_in("@\"%~dp0\\t3.exe\" %*"), None);
    }

    #[cfg(unix)]
    #[test]
    fn whoever_says_too_much_has_to_wait() {
        let lines = Lines::start().unwrap();
        let run = |id, script: &str| lines.run(id, serde_json::json!({ "path": "/bin/sh", "args": ["-c", script], "folder": "/", "input": "", "patience": 60, "env": [] }).to_string());
        run(1, "seq 1 200000");
        std::thread::sleep(Duration::from_millis(700));
        assert!(lines.teller.room.available_permits() < 2000 && held(&lines.told).0.len() < 100_000, "it is full");
        for n in 1..=200_000 { assert_eq!(told(&lines)["Text"]["text"], n.to_string()) }
        assert_eq!(told(&lines)["Closed"]["code"], 0);
        assert_eq!(lines.teller.room.available_permits(), ROOM);
        // A program that has ended long ago still gets everything through, and one that listens to nothing is stopped.
        run(4, "seq 1 100000");
        std::thread::sleep(REST + Duration::from_millis(700));
        for n in 1..=100_000 { assert_eq!(told(&lines)["Text"]["text"], n.to_string()) }
        assert_eq!(told(&lines)["Closed"]["code"], 0);
        lines.run(5, serde_json::json!({ "path": "/bin/sleep", "args": ["30"], "folder": "/", "input": null, "patience": 60, "env": [] }).to_string());
        for _ in 0..WAITING + 100 { lines.send(5, "x".repeat(1000)) }
        assert!(!held(&lines.open).contains_key(&5));
        lines.close(5);
        // Of a line that nobody could need, nothing stays, and the next one is fine.
        run(2, "head -c 20000000 /dev/zero | tr '\\0' x; echo; echo next; yes complaint | head -c 9000000 >&2; echo 'the end' >&2; exit 1");
        assert_eq!(told(&lines)["Text"]["text"], "");
        assert_eq!(told(&lines)["Text"]["text"], "next");
        let why = told(&lines)["Closed"]["why"].as_str().unwrap().to_owned();
        assert!(why.ends_with("complaint\nthe end") && why.len() <= COMPLAINT, "{} bytes", why.len());
    }

    #[cfg(unix)]
    #[test]
    fn a_text_gets_into_a_socket() {
        use std::io::Read;
        let lines = Lines::start().unwrap();
        let path = std::env::temp_dir().join(format!("swarmpeer-{}.sock", std::process::id())).to_string_lossy().into_owned();
        lines.tell(1, path.clone(), "nobody is there".into());
        assert_eq!(told(&lines)["Closed"]["code"], 1000);
        let listener = std::os::unix::net::UnixListener::bind(&path).unwrap();
        lines.tell(2, path.clone(), "値".into());
        let mut got = String::new();
        listener.accept().unwrap().0.read_to_string(&mut got).unwrap();
        std::fs::remove_file(&path).unwrap();
        assert_eq!(got, "値");
        assert_eq!(told(&lines)["Closed"], serde_json::json!({ "id": 2, "code": 0, "why": "" }));
        // Nobody reads there, so it may have arrived or not.
        let listener = std::os::unix::net::UnixListener::bind(&path).unwrap();
        lines.tell(3, path.clone(), "x".repeat(10_000_000));
        let _open = listener.accept().unwrap();
        assert_eq!(told(&lines)["Closed"], serde_json::json!({ "id": 3, "code": 1001, "why": "the app does not take it" }));
        // As long as that goes on, nothing else begins there. It does not go on for ever.
        lines.tell(4, path.clone(), "more".into());
        assert_eq!(told(&lines)["Closed"], serde_json::json!({ "id": 4, "code": 1000, "why": "the app does not take it" }));
        std::thread::sleep(REACH + Duration::from_millis(500));
        lines.tell(5, path.clone(), "more".into());
        assert_eq!(told(&lines)["Closed"]["code"], 0);
        std::fs::remove_file(path).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_program_that_is_stopped_ends_with_all_that_it_started() {
        let lines = Lines::start().unwrap();
        let run = |id, input: Option<&str>, patience| {
            // The one in the background would write for a long time.
            let script = "(while sleep 0.1; do echo alive; done) & echo $!; wait";
            lines.run(id, serde_json::json!({ "path": "/bin/sh", "args": ["-c", script], "folder": "/", "input": input, "patience": patience, "env": [] }).to_string());
        };
        let ended = |id| {
            let child: i32 = told(&lines)["Text"]["text"].as_str().unwrap().parse().unwrap();
            if id == 2 { lines.close(2) }
            let why = loop {
                let event = told(&lines);
                if !event["Closed"].is_null() { break event["Closed"].clone() }
            };
            std::thread::sleep(Duration::from_millis(50));
            assert_eq!(unsafe { libc::kill(child, 0) }, -1, "it still runs");
            why
        };
        run(1, Some(""), 1);
        assert_eq!(ended(1), serde_json::json!({ "id": 1, "code": 1001, "why": "it took too long" }));
        // A question that nobody has to answer any more.
        run(2, Some(""), 60);
        assert_eq!(ended(2), serde_json::json!({ "id": 2, "code": 1001, "why": "it was stopped" }));
    }
}

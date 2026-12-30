//! Conversations by lines of text: with servers of boards, and with programs that are started here. Programs
//! on this computer can also call, and a browser shows the boards. One thread asks for events, and everything
//! that takes time happens on the threads of the runtime.

use futures_util::{SinkExt, StreamExt};
use http_body_util::{BodyExt, Full, Limited};
use hyper::{Method, Request, Response, StatusCode, body::{Bytes, Incoming}, header, server::conn::http1, service::service_fn};
use hyper_util::rt::TokioIo;
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, convert::Infallible, io::{self, Write}, process::Stdio, sync::{Arc, Mutex, MutexGuard, mpsc}, time::{Duration, Instant, SystemTime}};
use tokio::{io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader}, net::{TcpListener, TcpStream}, process::Command, runtime::Runtime, sync::{mpsc as later, oneshot}, time::timeout};
use tokio_tungstenite::tungstenite::{Message, protocol::WebSocketConfig};

/// To reach a server, and for it to answer a sign of life.
const REACH: Duration = Duration::from_secs(20);
/// How often to look whether a server is still there. A computer that has slept looks at once.
const LOOK: Duration = Duration::from_secs(45);
const TICK: Duration = Duration::from_secs(5);
/// More than any message of a server, or of a program on this computer.
const LONGEST: usize = 32 << 20;
/// For a program to end by itself after its conversation is closed.
const GRACE: Duration = Duration::from_secs(10);
/// For the rest of what a program has put out, once it has ended.
const REST: Duration = Duration::from_secs(1);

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
    tell: mpsc::Sender<Event>,
    told: Mutex<(mpsc::Receiver<Event>, Option<Vec<u8>>)>,
    open: Mutex<HashMap<u64, later::UnboundedSender<String>>>,
    calls: Arc<Mutex<Calls>>,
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
        let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build()?;
        let (tell, told) = mpsc::channel();
        Ok(Self { runtime, tell, told: Mutex::new((told, None)), open: Default::default(), calls: Default::default() })
    }

    pub fn next(&self, patience: Duration) -> u64 {
        let mut told = held(&self.told);
        told.1 = told.0.recv_timeout(patience).ok().and_then(|event| serde_json::to_vec(&event).ok());
        told.1.as_ref().map_or(0, |event| event.len() as u64)
    }

    pub fn take(&self) -> Option<Vec<u8>> {
        held(&self.told).1.take()
    }

    fn begin(&self, id: u64) -> (later::UnboundedReceiver<String>, mpsc::Sender<Event>) {
        let (say, said) = later::unbounded_channel();
        held(&self.open).insert(id, say);
        (said, self.tell.clone())
    }

    pub fn connect(&self, id: u64, url: String) {
        let (said, tell) = self.begin(id);
        self.runtime.spawn(async move {
            let (code, why) = talk(id, &url, said, &tell).await;
            let _ = tell.send(Event::Closed { id, code, why });
        });
    }

    /// `program` is the JSON of a `Program`.
    pub fn run(&self, id: u64, program: String) {
        let (said, tell) = self.begin(id);
        self.runtime.spawn(async move {
            let (code, why) = match serde_json::from_str::<Program>(&program) {
                Ok(program) => {
                    let (path, patience) = (program.path.clone(), Duration::from_secs(program.patience));
                    match timeout(patience, work(id, program, said, &tell)).await {
                        Ok(ended) => ended.unwrap_or_else(|e| (NOT_STARTED, format!("cannot start {path}: {e}"))),
                        Err(_) => (STOPPED, "it took too long".into()),
                    }
                }
                Err(e) => (NOT_STARTED, e.to_string()),
            };
            let _ = tell.send(Event::Closed { id, code, why });
        });
    }

    /// Write to a socket on this computer. It ends like a program does.
    pub fn tell(&self, id: u64, path: String, text: String) {
        let tell = self.tell.clone();
        self.runtime.spawn_blocking(move || {
            let (code, why) = match entrance(&path) {
                Ok(mut there) => there.write_all(text.as_bytes()).map_or_else(|e| (STOPPED, e.to_string()), |()| (0, String::new())),
                Err(e) => (NOT_STARTED, e.to_string()),
            };
            let _ = tell.send(Event::Closed { id, code, why });
        });
    }

    pub fn send(&self, id: u64, text: String) {
        if let Some(say) = held(&self.open).get(&id) {
            let _ = say.send(text);
        }
    }

    /// End a conversation once everything is sent. A program that gets lines has a moment to end by itself.
    pub fn close(&self, id: u64) {
        held(&self.open).remove(&id);
    }

    /// Take calls at a port, or at another one if that is not free.
    pub fn listen(&self, wanted: u16) -> io::Result<u16> {
        let bind = |port| self.runtime.block_on(TcpListener::bind(("127.0.0.1", port)));
        let listener = bind(wanted).or_else(|_| bind(0))?;
        let port = listener.local_addr()?.port();
        let (tell, calls) = (self.tell.clone(), self.calls.clone());
        self.runtime.spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    continue;
                };
                let (tell, calls) = (tell.clone(), calls.clone());
                let service = service_fn(move |request| reply(request, tell.clone(), calls.clone()));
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
async fn talk(id: u64, url: &str, mut said: later::UnboundedReceiver<String>, tell: &mpsc::Sender<Event>) -> (u64, String) {
    let limits = WebSocketConfig::default().max_message_size(Some(LONGEST)).max_frame_size(Some(LONGEST));
    let reached = timeout(REACH, tokio_tungstenite::connect_async_with_config(url, Some(limits), true)).await;
    let (mut out, mut back) = match reached {
        Ok(Ok((line, _))) => line.split(),
        Ok(Err(e)) => return (0, e.to_string()),
        Err(_) => return (0, "the server does not answer".into()),
    };
    let mut heard = Instant::now();
    let mut asked: Option<Instant> = None;
    let mut clocks = (Instant::now(), SystemTime::now());
    let mut tick = tokio::time::interval(TICK);
    loop {
        tokio::select! {
            message = said.recv() => {
                let Some(message) = message else {
                    let _ = out.close().await;
                    return (0, "closed here".into());
                };
                if let Err(e) = out.send(Message::text(message)).await { return (0, e.to_string()) }
            }
            message = back.next() => {
                heard = Instant::now();
                asked = None;
                match message {
                    Some(Ok(Message::Text(text))) => {
                        let _ = tell.send(Event::Text { id, text: text.to_string() });
                    }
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
                    if let Err(e) = out.send(Message::Ping(Default::default())).await { return (0, e.to_string()) }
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

/// Windows itself only looks for programs that end with `.exe`, but npm installs scripts.
#[cfg(windows)]
fn found(program: &Program) -> std::path::PathBuf {
    let given = program.env.iter().find(|v| v.name == "PATH").and_then(|v| v.value.clone());
    let folders = given.map(Into::into).or_else(|| std::env::var_os("PATH")).unwrap_or_default();
    std::env::split_paths(&folders)
        .flat_map(|folder| ["exe", "cmd", "bat"].map(|end| folder.join(format!("{}.{end}", program.path))))
        .find(|path| path.is_file())
        .unwrap_or_else(|| program.path.clone().into())
}

/// Start a program and talk with it until it ends. Dropping this kills it.
async fn work(id: u64, program: Program, mut said: later::UnboundedReceiver<String>, tell: &mpsc::Sender<Event>) -> io::Result<(u64, String)> {
    #[cfg(windows)]
    let path = found(&program);
    #[cfg(not(windows))]
    let path = &program.path;
    let mut command = Command::new(path);
    command.args(&program.args).current_dir(&program.folder).kill_on_drop(true);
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
    // What a program complains about is only for people, so the end of it is enough.
    let complaint = tokio::spawn(async move {
        let mut text = Vec::new();
        let _ = BufReader::new(stderr?).read_to_end(&mut text).await;
        Some(String::from_utf8_lossy(&text[text.len().saturating_sub(2000)..]).trim().to_owned())
    });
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
    let tell = tell.clone();
    let mut output = tokio::spawn(async move {
        let Some(stdout) = stdout else { return };
        let mut lines = BufReader::new(stdout).split(b'\n');
        while let Ok(Some(line)) = lines.next_segment().await {
            let _ = tell.send(Event::Text { id, text: String::from_utf8_lossy(&line).trim_end().to_owned() });
        }
    });
    let ended = tokio::select! {
        ended = child.wait() => ended?,
        () = writing => return Ok((STOPPED, "it was stopped".into())),
    };
    #[cfg(unix)]
    family.0.take();
    // What it leaves running may keep these open.
    let _ = timeout(REST, &mut output).await;
    output.abort();
    let why = timeout(REST, complaint).await.ok().and_then(Result::ok).flatten();
    Ok((ended.code().map_or(STOPPED, |code| code as u32 as u64), why.unwrap_or_default()))
}

// Programs on this computer. They call with a POST request, and a browser gets the page that does the same.

/// A call that waits for its answer. It ends when the caller goes away.
struct Waiting {
    call: u64,
    calls: Arc<Mutex<Calls>>,
    tell: mpsc::Sender<Event>,
}

impl Drop for Waiting {
    fn drop(&mut self) {
        if held(&self.calls).waiting.remove(&self.call).is_some() {
            let _ = self.tell.send(Event::Gone { call: self.call });
        }
    }
}

async fn reply(request: Request<Incoming>, tell: mpsc::Sender<Event>, calls: Arc<Mutex<Calls>>) -> Result<Response<Full<Bytes>>, Infallible> {
    let page = match (request.method(), request.uri().path()) {
        (&Method::GET, "/") => Some(("text/html; charset=utf-8", include_str!("../../view/index.html").to_owned())),
        (&Method::GET, "/view.css") => Some(("text/css; charset=utf-8", include_str!("../../view/view.css").to_owned())),
        (&Method::GET, "/view.js") => Some(("text/javascript; charset=utf-8", include_str!("../../view/view.js").to_owned())),
        (&Method::POST, "/") => call(request, tell, calls).await.map(|answer| ("application/json", answer)),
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

async fn call(request: Request<Incoming>, tell: mpsc::Sender<Event>, calls: Arc<Mutex<Calls>>) -> Option<String> {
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
    let _waiting = Waiting { call, calls, tell: tell.clone() };
    tell.send(Event::Called { call, text }).ok()?;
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

#[cfg(unix)]
fn entrance(path: &str) -> io::Result<impl Write> {
    let stream = std::os::unix::net::UnixStream::connect(path)?;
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
        assert_ne!(lines.listen(port).unwrap(), port, "it is taken");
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
        std::fs::remove_file(path).unwrap();
        assert_eq!(got, "値");
        assert_eq!(told(&lines)["Closed"], serde_json::json!({ "id": 2, "code": 0, "why": "" }));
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

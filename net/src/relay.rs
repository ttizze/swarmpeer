//! Claude Code takes texts for an open session at a socket. In its mode without questions, it only lets those in at once that
//! come from programs of the session itself. On Linux it looks at who connects, so what the service writes has to come through
//! swarmpeer's MCP server, which the session has started. Elsewhere, the token of the session is enough.

/// Returns where to write instead of `path`, for as long as this program runs.
#[cfg(target_os = "linux")]
pub fn relay(path: &[u8], token: &[u8]) -> Option<Vec<u8>> {
    use std::os::{linux::net::SocketAddrExt, unix::net::{SocketAddr, UnixListener}};
    let (path, token) = (String::from_utf8(path.into()).ok()?, String::from_utf8(token.into()).ok()?);
    let mut chance = [0; 16];
    getrandom::fill(&mut chance).ok()?;
    let name = chance.iter().fold("swarmpeer-".to_owned(), |name, byte| format!("{name}{byte:02x}"));
    let listener = UnixListener::bind_addr(&SocketAddr::from_abstract_name(&name).ok()?).ok()?;
    std::thread::spawn(move || {
        for from in listener.incoming().flatten() {
            let (path, token) = (path.clone(), token.clone());
            std::thread::spawn(move || pass(from, &path, &token));
        }
    });
    Some(format!("@{name}").into_bytes())
}

/// Everybody on this computer can connect here, so the first line has to show the token.
#[cfg(target_os = "linux")]
fn pass(from: std::os::unix::net::UnixStream, path: &str, token: &str) -> std::io::Result<()> {
    use std::io::{Read, Write};
    let mut text = String::new();
    from.set_read_timeout(Some(crate::lines::REACH))?;
    from.take(crate::lines::LONGEST as u64).read_to_string(&mut text)?;
    let first: serde_json::Value = serde_json::from_str(text.lines().next().unwrap_or_default())?;
    if first["token"] != token { return Ok(()) }
    std::os::unix::net::UnixStream::connect(path)?.write_all(text.as_bytes())
}

#[cfg(not(target_os = "linux"))]
pub fn relay(_path: &[u8], _token: &[u8]) -> Option<Vec<u8>> { None }

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use std::{io::{Read, Write}, os::{linux::net::SocketAddrExt, unix::net::{SocketAddr, UnixListener, UnixStream}}};

    #[test]
    fn only_who_knows_the_token_gets_through() {
        let path = std::env::temp_dir().join(format!("swarmpeer-relay-{}.sock", std::process::id()));
        let session = UnixListener::bind(&path).unwrap();
        let given = super::relay(path.to_str().unwrap().as_bytes(), b"right").unwrap();
        let name = String::from_utf8(given).unwrap()[1..].to_owned();
        for (token, text) in [("wrong", "evil"), ("right", "値")] {
            let mut there = UnixStream::connect_addr(&SocketAddr::from_abstract_name(&name).unwrap()).unwrap();
            there.write_all(format!("{{\"type\":\"auth\",\"token\":\"{token}\"}}\n{text}\n").as_bytes()).unwrap();
        }
        let mut got = String::new();
        session.accept().unwrap().0.read_to_string(&mut got).unwrap();
        assert_eq!(got, "{\"type\":\"auth\",\"token\":\"right\"}\n値\n");
        std::fs::remove_file(path).unwrap();
    }
}

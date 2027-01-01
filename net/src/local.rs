//! Filesystem primitives used by the daemon. No client records are copied to the swarmpeer profile.
use std::{
    fs,
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    path::{Component, Path},
};

/// Return a project-relative path without traversing links or a hard-linked file.
pub fn relative(root: &[u8], input: &[u8]) -> Option<Vec<u8>> {
    let root = Path::new(std::str::from_utf8(root).ok()?);
    let path = Path::new(std::str::from_utf8(input).ok()?);
    if !root.is_absolute() {
        return None;
    }
    let mut at = root.canonicalize().ok()?;
    let relative = if path.is_absolute() {
        path.strip_prefix(root)
            .or_else(|_| path.strip_prefix(&at))
            .ok()?
    } else {
        path
    };
    for part in relative.components() {
        let Component::Normal(name) = part else {
            return None;
        };
        at.push(name);
        match fs::symlink_metadata(&at) {
            Ok(m) => {
                if !m.is_dir() && !m.is_file() {
                    return None;
                }
                #[cfg(unix)]
                if m.is_file() && std::os::unix::fs::MetadataExt::nlink(&m) != 1 {
                    return None;
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            _ => return None,
        }
    }
    Some(relative.to_str()?.as_bytes().to_vec())
}

/// Locate just this Codex rollout and read its header and a bounded tail. Ignore partial records.
pub fn rollout(home: &[u8], session: &[u8]) -> Option<Vec<u8>> {
    let session = std::str::from_utf8(session).ok()?;
    if session.is_empty()
        || !session
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-')
    {
        return None;
    }
    let suffix = format!("-{session}.jsonl");
    let mut dirs = vec![Path::new(std::str::from_utf8(home).ok()?).join("sessions")];
    for _ in 0..3 {
        dirs = dirs
            .into_iter()
            .flat_map(|p| fs::read_dir(p).into_iter().flatten().flatten())
            .filter(|e| {
                e.file_type().is_ok_and(|t| t.is_dir())
                    && e.file_name()
                        .to_string_lossy()
                        .bytes()
                        .all(|c| c.is_ascii_digit())
            })
            .map(|e| e.path())
            .collect();
    }
    let mut files = dirs
        .into_iter()
        .flat_map(|p| fs::read_dir(p).into_iter().flatten().flatten())
        .filter(|e| {
            e.file_type().is_ok_and(|t| t.is_file())
                && e.file_name().to_string_lossy().ends_with(&suffix)
        });
    let path = files.next()?.path();
    if files.next().is_some() {
        return None;
    }
    let mut file = BufReader::new(fs::File::open(path).ok()?);
    let mut out = Vec::new();
    file.by_ref()
        .take(524288)
        .read_until(b'\n', &mut out)
        .ok()?;
    if !out.ends_with(b"\n") {
        return None;
    }
    let size = file.get_ref().metadata().ok()?.len();
    if size > out.len() as u64 + 524288 {
        file.seek(SeekFrom::End(-524288)).ok()?;
        file.skip_until(b'\n').ok()?;
    }
    file.take(524288).read_to_end(&mut out).ok()?;
    out.truncate(out.iter().rposition(|&b| b == b'\n')? + 1);
    Some(out)
}

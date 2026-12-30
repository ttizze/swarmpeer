//! Which program has started this one.

/// Its path, as UTF-8.
pub fn starter() -> Option<Vec<u8>> {
    Some(program()?.into_os_string().into_string().ok()?.into_bytes())
}

#[cfg(target_os = "linux")]
fn program() -> Option<std::path::PathBuf> {
    std::fs::read_link(format!("/proc/{}/exe", std::os::unix::process::parent_id())).ok()
}

#[cfg(target_os = "macos")]
fn program() -> Option<std::path::PathBuf> {
    use std::{ffi::OsString, os::unix::{ffi::OsStringExt, process::parent_id}};
    let mut path = vec![0; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    let length = unsafe { libc::proc_pidpath(parent_id() as i32, path.as_mut_ptr().cast(), path.len() as u32) };
    path.truncate(usize::try_from(length).ok().filter(|length| *length > 0)?);
    Some(OsString::from_vec(path).into())
}

#[cfg(windows)]
fn program() -> Option<std::path::PathBuf> {
    use std::{ffi::OsString, os::windows::{ffi::OsStringExt, io::{AsRawHandle, FromRawHandle, OwnedHandle}}, ptr::null_mut};
    use windows_sys::{Wdk::System::Threading::{NtQueryInformationProcess, ProcessBasicInformation}, Win32::System::Threading::{GetCurrentProcess, OpenProcess, PROCESS_BASIC_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW}};
    let mut own = PROCESS_BASIC_INFORMATION::default();
    let mut path = vec![0; 32768];
    let mut length = path.len() as u32;
    unsafe {
        if NtQueryInformationProcess(GetCurrentProcess(), ProcessBasicInformation, (&raw mut own).cast(), size_of_val(&own) as u32, null_mut()) != 0 { return None }
        let parent = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, own.InheritedFromUniqueProcessId as u32);
        if parent.is_null() { return None }
        let parent = OwnedHandle::from_raw_handle(parent);
        if QueryFullProcessImageNameW(parent.as_raw_handle(), 0, path.as_mut_ptr(), &mut length) == 0 { return None }
    }
    Some(OsString::from_wide(&path[..length as usize]).into())
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_starter_is_a_program() {
        let path = String::from_utf8(super::starter().unwrap()).unwrap();
        assert!(std::path::Path::new(&path).is_file(), "{path}");
    }
}

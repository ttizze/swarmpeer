//! What swarmpeer does not do in Blood: encryption, connections, programs and TOML. Nothing here decides anything.
//! `app/net.blood` declares the functions with C names.

// Every pointer and length comes from a slice that Blood lends for the length of a call.
#![allow(clippy::missing_safety_doc, clippy::not_unsafe_ptr_arg_deref)]

mod keys;
mod local;
mod lines;
mod relay;
mod starter;
mod toml;

use lines::Lines;
use std::{cell::RefCell, slice, time::Duration};

unsafe fn lent<'a>(at: *const u8, length: usize) -> &'a [u8] {
    if length == 0 { &[] } else { unsafe { slice::from_raw_parts(at, length) } }
}

unsafe fn text(at: *const u8, length: usize) -> String {
    String::from_utf8_lossy(unsafe { lent(at, length) }).into_owned()
}

/// Copy a result into the room that Blood lends for it. Returns its length, or 0 if there is no result or
/// not enough room.
unsafe fn give(result: Option<Vec<u8>>, at: *mut u8, room: usize) -> u64 {
    let Some(result) = result.filter(|r| !r.is_empty() && r.len() <= room) else { return 0 };
    let out = unsafe { slice::from_raw_parts_mut(at, room) };
    out[..result.len()].copy_from_slice(&result);
    result.len() as u64
}

/// Functions that take slices and give a result.
macro_rules! functions {
    ($($name:ident($($arg:ident $length:ident),*) => $body:expr;)*) => {$(
        #[unsafe(no_mangle)]
        pub unsafe extern "C" fn $name($($arg: *const u8, $length: usize,)* out: *mut u8, room: usize) -> u64 {
            unsafe {
                $(let $arg = lent($arg, $length);)*
                give($body, out, room)
            }
        }
    )*};
}

functions! {
    sp_relative(root r, path p) => local::relative(root, path);
    sp_rollout(home h, session s) => local::rollout(home, session);
    sp_seal(key key_length, context context_length, what what_length) => keys::seal(key, context, what);
    sp_open(key key_length, context context_length, sealed sealed_length) => keys::open(key, context, sealed);
    sp_derive(secret secret_length, label label_length) => keys::derive(secret, label);
    sp_hash(what what_length) => Some(keys::hash(what));
    sp_read_toml(doc doc_length, path path_length) => toml::read(doc, path);
    sp_edit_toml(doc doc_length, path path_length, new new_length) => toml::edit(doc, path, new);
    sp_starter() => starter::starter();
    sp_relay(path path_length, token token_length) => relay::relay(path, token);
}

// Connections. A handle is the address of its `Lines`, which live until `sp_stop`.

fn lines<'a>(handle: u64) -> &'a Lines {
    unsafe { &*(handle as *const Lines) }
}

/// Returns 0 if this system does not allow it.
#[unsafe(no_mangle)]
pub extern "C" fn sp_start() -> u64 {
    Lines::start().map_or(0, |lines| Box::into_raw(Box::new(lines)) as u64)
}

#[unsafe(no_mangle)]
pub extern "C" fn sp_stop(handle: u64) {
    drop(unsafe { Box::from_raw(handle as *mut Lines) });
}

/// Wait for the next event, but not longer than so many milliseconds. Returns the length of its JSON, which
/// `sp_take` copies, or 0.
#[unsafe(no_mangle)]
pub extern "C" fn sp_next(handle: u64, patience: u64) -> u64 {
    lines(handle).next(Duration::from_millis(patience))
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sp_take(handle: u64, out: *mut u8, room: usize) -> u64 {
    unsafe { give(lines(handle).take(), out, room) }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sp_connect(handle: u64, id: u64, url: *const u8, url_length: usize) {
    lines(handle).connect(id, unsafe { text(url, url_length) });
}

/// Start a program, described in JSON.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sp_run(handle: u64, id: u64, program: *const u8, program_length: usize) {
    lines(handle).run(id, unsafe { text(program, program_length) });
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sp_send(handle: u64, id: u64, what: *const u8, what_length: usize) {
    lines(handle).send(id, unsafe { text(what, what_length) });
}

#[unsafe(no_mangle)]
pub extern "C" fn sp_close(handle: u64, id: u64) {
    lines(handle).close(id);
}

/// Take calls from programs on this computer at a port. Returns 0 if somebody else has it.
#[unsafe(no_mangle)]
pub extern "C" fn sp_listen(handle: u64, port: u64) -> u64 {
    lines(handle).listen(port as u16).is_ok().into()
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sp_answer(handle: u64, call: u64, what: *const u8, what_length: usize) {
    lines(handle).answer(call, unsafe { text(what, what_length) });
}

thread_local! {
    static ANSWER: RefCell<Option<Vec<u8>>> = const { RefCell::new(None) };
}

/// Call the program that listens on this computer. Returns the length of the answer, which
/// `sp_take_answer` copies, or 0.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sp_ask(port: u64, what: *const u8, what_length: usize, patience: u64) -> u64 {
    let answer = lines::ask(port as u16, unsafe { lent(what, what_length) }, Duration::from_millis(patience));
    let length = answer.as_ref().map_or(0, Vec::len);
    ANSWER.set(answer.ok());
    length as u64
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn sp_take_answer(out: *mut u8, room: usize) -> u64 {
    unsafe { give(ANSWER.take(), out, room) }
}

/// Write to a Unix socket, or to a named pipe on Windows.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sp_tell(handle: u64, id: u64, path: *const u8, path_length: usize, what: *const u8, what_length: usize) {
    unsafe { lines(handle).tell(id, text(path, path_length), text(what, what_length)) };
}

#[unsafe(no_mangle)]
pub extern "C" fn sp_interactive() -> u64 {
    use std::io::IsTerminal;
    u64::from(std::io::stdin().is_terminal() && std::io::stdout().is_terminal())
}

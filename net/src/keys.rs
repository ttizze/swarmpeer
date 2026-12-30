//! Encryption with a key that all members of a board have.

use chacha20poly1305::{KeyInit, XChaCha20Poly1305, XNonce, aead::{Aead, Payload}};
use hkdf::Hkdf;
use sha2::{Digest, Sha256};

const NONCE: usize = 24;

/// A secret for one purpose, from another one. That has to be as long as a key, because what follows from less is no
/// secret.
pub fn derive(secret: &[u8], label: &[u8]) -> Option<Vec<u8>> {
    if secret.len() < 32 { return None }
    let mut out = vec![0; 32];
    Hkdf::<Sha256>::new(None, secret).expand(label, &mut out).ok()?;
    Some(out)
}

pub fn hash(what: &[u8]) -> Vec<u8> {
    Sha256::digest(what).to_vec()
}

/// Encrypt. `context` is not part of the result, but has to be the same when it is opened.
pub fn seal(key: &[u8], context: &[u8], text: &[u8]) -> Option<Vec<u8>> {
    let mut nonce = [0; NONCE];
    getrandom::fill(&mut nonce).ok()?;
    let cipher = XChaCha20Poly1305::new_from_slice(key).ok()?;
    let sealed = cipher.encrypt(&XNonce::from(nonce), Payload { msg: text, aad: context }).ok()?;
    Some([&nonce[..], &sealed].concat())
}

pub fn open(key: &[u8], context: &[u8], sealed: &[u8]) -> Option<Vec<u8>> {
    let (nonce, sealed) = sealed.split_first_chunk::<NONCE>()?;
    let cipher = XChaCha20Poly1305::new_from_slice(key).ok()?;
    cipher.decrypt(&XNonce::from(*nonce), Payload { msg: sealed, aad: context }).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &[u8] = &[1; 32];

    #[test]
    fn a_sealed_text_opens_with_its_key_and_context_only() {
        let sealed = seal(KEY, b"post 1", "内容".as_bytes()).unwrap();
        assert_eq!(open(KEY, b"post 1", &sealed).unwrap(), "内容".as_bytes());
        assert_ne!(seal(KEY, b"post 1", "内容".as_bytes()).unwrap(), sealed);
        assert!(open(&[2; 32], b"post 1", &sealed).is_none() && open(KEY, b"post 2", &sealed).is_none());
        for at in 0..sealed.len() {
            let mut damaged = sealed.clone();
            damaged[at] ^= 1;
            assert!(open(KEY, b"post 1", &damaged).is_none());
        }
        assert!(open(KEY, b"post 1", &sealed[..20]).is_none() && seal(b"short", b"", b"x").is_none());
    }

    #[test]
    fn old_boards_can_still_be_read() {
        // A change here would lock everybody out.
        let hex = |bytes: Vec<u8>| bytes.iter().map(|b| format!("{b:02x}")).collect::<String>();
        assert_eq!(hex(derive(KEY, b"label").unwrap()), "f27f1465158d7f7e7391ec3e8130489e750b0d01a1a26a9e67d21bc02c314de2");
        let old = |text: &str| (0..text.len()).step_by(2).map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap()).collect::<Vec<_>>();
        assert_eq!(open(KEY, b"post 1", &old(OLD)).unwrap(), b"text");
        assert!(derive(b"", b"label").is_none() && derive(&[1; 31], b"label").is_none());
    }
    const OLD: &str = "d69839f94541884f0b72f66f3750da6ec4a88b1347270df81e47399af98a5040a4a7bdce1926124f2933e88d";
}

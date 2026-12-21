//! `crypto.createCipheriv` and `createDecipheriv` for AES in GCM mode, answered by `aes-gcm`. `ring` takes 12-byte
//! nonces only, and a package may encrypt with a 16-byte IV, as `cryptr` does; what Node encrypted so must still decrypt.
//! Other ciphers, IVs of other lengths, tags shorter than 16 bytes, and text out in an encoding that keeps bytes back
//! between calls stop the program and are named.
use crate::buffer::{self, Encoding};
use crate::crypto::{inspected, kind};
use crate::key::Key;
use crate::{bytes, class, fail, fill, held, hold, wrong};
use aes_gcm::aead::array::Array;
use aes_gcm::aead::consts::{U12, U16};
use aes_gcm::aes::{Aes128, Aes192, Aes256};
use aes_gcm::{AeadInOut, AesGcm, KeyInit};
use js_value as js;
use js::realm::{methods, missing, proto};
use js::value::Value;
use js::{Call, Completion};
use std::cell::RefCell;

const BYTES: &str = "of type string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView";

/// Encrypts `data` in place, and gives the tag.
type Seal = fn(&[u8], &[u8], &[u8], &mut [u8]) -> Vec<u8>;
/// Whether `tag` is the tag of the ciphertext `data`.
type Holds = fn(&[u8], &[u8], &[u8], &[u8], &[u8]) -> bool;

fn seal<C: KeyInit + AeadInOut>(key: &[u8], iv: &[u8], aad: &[u8], data: &mut [u8]) -> Vec<u8> {
    let c = C::new_from_slice(key).expect("a key of the length that was checked");
    let iv = <&Array<u8, C::NonceSize>>::try_from(iv).expect("an IV of the length that was checked");
    c.encrypt_inout_detached(iv, aad, data.into()).unwrap_or_else(|_| missing("AES-GCM of more than 64 GiB")).to_vec()
}
fn holds<C: KeyInit + AeadInOut>(key: &[u8], iv: &[u8], aad: &[u8], data: &[u8], tag: &[u8]) -> bool {
    let c = C::new_from_slice(key).expect("a key of the length that was checked");
    let iv = <&Array<u8, C::NonceSize>>::try_from(iv).expect("an IV of the length that was checked");
    let tag = <&Array<u8, C::TagSize>>::try_from(tag).expect("a tag of the length that was checked");
    c.decrypt_inout_detached(iv, aad, data.to_vec().as_mut_slice().into(), tag).is_ok()
}
fn pick(key: usize, iv: usize) -> (Seal, Holds) {
    macro_rules! with { ($aes:ty, $iv:ty) => { (seal::<AesGcm<$aes, $iv>> as Seal, holds::<AesGcm<$aes, $iv>> as Holds) } }
    match (key, iv) {
        (16, 12) => with!(Aes128, U12), (16, 16) => with!(Aes128, U16),
        (24, 12) => with!(Aes192, U12), (24, 16) => with!(Aes192, U16),
        (32, 12) => with!(Aes256, U12), (32, 16) => with!(Aes256, U16),
        _ => unreachable!("lengths that were checked"),
    }
}

/// A cipher or a decipher. `aes-gcm` takes a message whole, so each `update` runs over all the data given so far and
/// gives the bytes that are new: GCM's keystream does not depend on the bytes after, so the earlier ones come out the
/// same each time.
struct Gcm { decrypting: bool, seal: Seal, holds: Holds, key: Vec<u8>, iv: Vec<u8>, tag_length: Option<usize>, now: RefCell<Now> }
#[derive(Default)]
struct Now {
    aad: Vec<u8>,
    data: Vec<u8>,
    done: bool,
    /// The tag that `final` made, or that `setAuthTag` was given.
    tag: Option<Vec<u8>>,
    /// The encoding of the text that `update` gave out, as Node's decoder keeps it.
    out: Option<Encoding>,
}

pub(crate) fn create(cx: &Call, decrypting: bool) -> Completion {
    let f = if decrypting { "crypto.createDecipheriv" } else { "crypto.createCipheriv" };
    let (name, k, iv, options) = (cx.arg(0), cx.arg(1), cx.arg(2), cx.arg(3));
    let Value::String(name) = &name else { return wrong("\"cipher\" argument", "of type string", &name) };
    let options = match &options { Value::Undefined | Value::Null => None, Value::Object(_) => Some(options.clone()), _ => missing(&format!("{f} with options that are not an object")) };
    if let Some(o) = &options { if !js::get(o, "encoding")?.is_undefined() { missing(&format!("{f} with the option encoding")) } }
    let key = match (held::<Key>(&k), &k) {
        (Some(Key::Secret(b)), _) => b.clone(),
        (Some(other), _) => return fail("TypeError", "ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE", &format!("Invalid key object type {}, expected secret.", kind(other))),
        (None, Value::String(s)) => Encoding::Utf8.decode(s),
        (None, v) => match bytes(v) { Some(b) => b, None => return wrong("\"key\" argument", "of type string or an instance of ArrayBuffer, Buffer, TypedArray, DataView, KeyObject, or CryptoKey", v) },
    };
    let iv = match &iv { Value::Null => None, Value::String(s) => Some(Encoding::Utf8.decode(s)), v => match bytes(v) { Some(b) => Some(b), None => return wrong("\"iv\" argument", BYTES, v) } };
    let tag_length = match &options {
        None => None,
        Some(o) => match js::get(o, "authTagLength")? {
            Value::Undefined => None,
            Value::Number(n) if n.fract() == 0.0 && (0.0..=4294967295.0).contains(&n) => Some(n as usize),
            Value::Number(n) => return fail("TypeError", "ERR_INVALID_ARG_VALUE", &format!("The property 'options.authTagLength' is invalid. Received {}", inspected(n))),
            _ => missing(&format!("{f} with an authTagLength that is not a number")),
        },
    };
    // in the order OpenSSL's side of Node looks at them
    let bits = match name.text().to_ascii_lowercase().as_str() {
        "aes-128-gcm" | "id-aes128-gcm" => 16, "aes-192-gcm" | "id-aes192-gcm" => 24, "aes-256-gcm" | "id-aes256-gcm" => 32,
        _ => missing(&format!("{f} with the cipher {}", name.text())),
    };
    let iv = match iv {
        Some(b) if b.len() == 12 || b.len() == 16 => b,
        Some(b) if !b.is_empty() => missing(&format!("AES-GCM with an IV of {} bytes", b.len())),
        _ => return fail("TypeError", "ERR_CRYPTO_INVALID_IV", "Invalid initialization vector"),
    };
    match tag_length {
        None | Some(16) => {}
        Some(4 | 8 | 12..=15) => missing("AES-GCM with a tag shorter than 16 bytes"),
        Some(n) => return fail("TypeError", "ERR_CRYPTO_INVALID_AUTH_TAG", &format!("Invalid authentication tag length: {n}")),
    }
    if key.len() != bits { return fail("RangeError", "ERR_CRYPTO_INVALID_KEYLEN", "Invalid key length"); }
    let (seal, holds) = pick(bits, iv.len());
    Ok(hold(if decrypting { "Decipheriv" } else { "Cipheriv" }, Gcm { decrypting, seal, holds, key, iv, tag_length, now: RefCell::default() }))
}

fn either(cx: &Call) -> &Gcm { match held::<Gcm>(&cx.this) { Some(g) => g, None => missing("a method of Cipheriv or Decipheriv called on another object") } }
fn own(cx: &Call, decrypting: bool) -> &Gcm {
    match held::<Gcm>(&cx.this) { Some(g) if g.decrypting == decrypting => g, _ => missing("a method of Cipheriv or Decipheriv called on another object") }
}
/// Text in an encoding, or bytes, as Node's `getArrayBufferOrView` takes them.
fn text_or_bytes(v: &Value, encoding: &Value, name: &str) -> Result<Vec<u8>, Value> {
    match v {
        Value::String(s) => Ok(match encoding { Value::String(e) if e.is("buffer") => Encoding::Utf8, e => Encoding::of(e)? }.decode(s)),
        v => match bytes(v) { Some(b) => Ok(b), None => wrong(&format!("\"{name}\" argument"), BYTES, v) },
    }
}
/// What `update` and `final` give: bytes, or text. Text is given only in an encoding that keeps nothing back between
/// calls, as hexadecimal and Latin-1 do; Node's decoder holds the rest of a character or of a group of base64.
fn out(now: &mut Now, b: Vec<u8>, encoding: &Value, of: &str) -> Completion {
    if !js::truthy(encoding) { return Ok(buffer::make(b)); }
    let Value::String(s) = encoding else { missing(&format!("{of} with an output encoding that is not text")) };
    if s.is("buffer") { return Ok(buffer::make(b)); }
    let e = Encoding::of(encoding)?;
    if now.out.is_some_and(|d| d != e) { missing(&format!("{of} with another output encoding than before")) }
    now.out = Some(e);
    if !b.is_empty() && !matches!(e, Encoding::Hex | Encoding::Latin1) { missing(&format!("{of} with the output encoding {}", s.text())) }
    buffer::out(b, encoding)
}

fn update(cx: &Call) -> Completion {
    let g = either(cx);
    let more = match &cx.arg(0) {
        Value::String(s) => {
            let e = match &cx.arg(1) {
                Value::String(e) if !e.is_empty() => match Encoding::named(&e.text()) { Some(x) => x, None => missing(&format!("Cipheriv.prototype.update with the input encoding {}", e.text())) },
                _ => Encoding::Utf8,
            };
            if e == Encoding::Hex && s.len() % 2 == 1 {
                return fail("TypeError", "ERR_INVALID_ARG_VALUE", &format!("The argument 'encoding' is invalid for data of length {}. Received '{}'", s.len(), js::to_string(&cx.arg(1))?.text()));
            }
            e.decode(s)
        }
        v => match bytes(v) { Some(b) => b, None => return wrong("\"data\" argument", "of type string or an instance of Buffer, TypedArray, or DataView", v) },
    };
    let mut now = g.now.borrow_mut();
    if now.done { return js::throw("Error", "Trying to add data in unsupported state"); }
    let from = now.data.len();
    now.data.extend(more);
    // The same keystream turns a ciphertext back into its text, which a decipher gives before `final` has checked the
    // tag, as Node's does.
    let mut all = now.data.clone();
    (g.seal)(&g.key, &g.iv, &now.aad, &mut all);
    out(&mut now, all.split_off(from), &cx.arg(2), "Cipheriv.prototype.update")
}
fn finish(cx: &Call) -> Completion {
    let g = either(cx);
    let mut now = g.now.borrow_mut();
    if now.done { return fail("Error", "ERR_CRYPTO_INVALID_STATE", "Invalid state"); }
    now.done = true;
    let mut all = now.data.clone();
    if g.decrypting {
        if !now.tag.as_ref().is_some_and(|t| (g.holds)(&g.key, &g.iv, &now.aad, &all, t)) { return js::throw("Error", "Unsupported state or unable to authenticate data"); }
    } else {
        now.tag = Some((g.seal)(&g.key, &g.iv, &now.aad, &mut all));
    }
    out(&mut now, vec![], &cx.arg(0), "Cipheriv.prototype.final")
}
fn auth_tag(cx: &Call) -> Completion {
    let now = own(cx, false).now.borrow();
    match (&now.tag, now.done) { (Some(t), true) => Ok(buffer::make(t.clone())), _ => fail("Error", "ERR_CRYPTO_INVALID_STATE", "Invalid state for operation getAuthTag") }
}
fn set_auth_tag(cx: &Call) -> Completion {
    let g = own(cx, true);
    let tag = text_or_bytes(&cx.arg(0), &cx.arg(1), "buffer")?;
    let mut now = g.now.borrow_mut();
    if now.done || now.tag.is_some() { return fail("Error", "ERR_CRYPTO_INVALID_STATE", "Invalid state for operation setAuthTag"); }
    let n = tag.len();
    if !g.tag_length.map_or(matches!(n, 4 | 8 | 12..=16), |l| l == n) { return fail("TypeError", "ERR_CRYPTO_INVALID_AUTH_TAG", &format!("Invalid authentication tag length: {n}")); }
    if n != 16 { missing("AES-GCM with a tag shorter than 16 bytes") }
    now.tag = Some(tag);
    Ok(cx.this.clone())
}
fn set_aad(cx: &Call) -> Completion {
    let g = either(cx);
    if !cx.arg(1).is_undefined() { missing("Cipheriv.prototype.setAAD with options") }
    let aad = text_or_bytes(&cx.arg(0), &Value::Undefined, "aadbuf")?;
    let mut now = g.now.borrow_mut();
    // OpenSSL takes more of it until the first byte of the message
    if now.done || !now.data.is_empty() { return fail("Error", "ERR_CRYPTO_INVALID_STATE", "Invalid state for operation setAAD"); }
    now.aad.extend(aad);
    Ok(cx.this.clone())
}
/// GCM pads nothing, and Node says yes until `final`.
fn auto_padding(cx: &Call) -> Completion {
    if either(cx).now.borrow().done { return fail("Error", "ERR_CRYPTO_INVALID_STATE", "Invalid state for operation setAutoPadding"); }
    Ok(cx.this.clone())
}

/// The prototypes of `Cipheriv` and `Decipheriv`.
pub(crate) fn classes() {
    for (name, path, own) in [("Cipheriv", "Cipheriv.prototype", ("getAuthTag", 0, auth_tag as fn(&Call) -> Completion)), ("Decipheriv", "Decipheriv.prototype", ("setAuthTag", 2, set_auth_tag))] {
        class(name, None, 4, |_| missing("the constructors Cipheriv and Decipheriv"));
        methods(&proto(name), &[("update", 3, update), ("final", 1, finish), ("setAutoPadding", 1, auto_padding), ("setAAD", 2, set_aad), own]);
        fill(&proto(name), path);
    }
}

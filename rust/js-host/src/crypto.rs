//! `crypto`, answered by `ring`: HMAC, signatures with RSA and with the curves P-256 and P-384, PBKDF2 and random bytes.
//! AES in GCM mode is in `cipher`.
use crate::buffer::{self, Encoding};
use crate::key::{read, Curve, Key, Refused};
use crate::{bytes, cipher, class, fail, fill, functions, held, hold, once, stops, wrong};
use js_value as js;
use js::realm::{getter, methods, missing, proto, tagged};
use js::value::{key, number_text, to_number, Value};
use js::{Call, Completion, Object, Prop};
use ring::{hmac, pbkdf2, rand::{SecureRandom, SystemRandom}, signature::*};
use std::cell::RefCell;
use std::num::NonZeroU32;

const BYTES: &str = "ArrayBuffer, Buffer, TypedArray, ";
const SALT_IS_DIGEST: f64 = -1.0;
const PKCS1: f64 = 1.0;
const PSS: f64 = 6.0;

/// An error that comes to JavaScript from OpenSSL's side, whose text has no code in it.
fn plain<T>(kind: &'static str, code: &'static str, message: &str) -> Result<T, Value> {
    let Err(e) = js::throw::<T>(kind, message) else { unreachable!() };
    if let Value::Object(o) = &e { o.put_prop(key("code"), Prop::plain(js::string(code))); }
    Err(e)
}
/// Text in an encoding, or bytes.
fn data(v: &Value, encoding: &Value) -> Result<Option<Vec<u8>>, Value> { Ok(match v { Value::String(s) => Some(Encoding::of(encoding)?.decode(s)), v => bytes(v) }) }

// ---- keys ------------------------------------------------------------------------------------------------------------

pub(crate) fn kind(k: &Key) -> &'static str { match k { Key::Secret(_) => "secret", Key::Rsa { private: Some(_), .. } | Key::Ec { scalar: Some(_), .. } | Key::Other { private: true, .. } => "private", _ => "public" } }
fn object(k: Key) -> Value { key_object(); hold(match kind(&k) { "secret" => "SecretKeyObject", "private" => "PrivateKeyObject", _ => "PublicKeyObject" }, k) }
fn own(cx: &Call) -> Result<&Key, Value> { match held::<Key>(&cx.this) { Some(k) => Ok(k), None => js::throw("TypeError", "Illegal invocation") } }
fn key_object() -> Value {
    once("KeyObject", || {
        let c = class("KeyObject", None, 2, |_| missing("the KeyObject constructor"));
        for (name, parent) in [("SecretKeyObject", "KeyObject"), ("AsymmetricKeyObject", "KeyObject"), ("PublicKeyObject", "AsymmetricKeyObject"), ("PrivateKeyObject", "AsymmetricKeyObject")] { class(name, Some(parent), 1, |_| missing("the KeyObject constructor")); }
        tagged(&proto("KeyObject"), "KeyObject");
        getter(&proto("KeyObject"), "type", |cx| Ok(js::string(kind(own(cx)?))));
        getter(&proto("SecretKeyObject"), "symmetricKeySize", |cx| Ok(if let Key::Secret(b) = own(cx)? { Value::from(b.len()) } else { Value::Undefined }));
        let p = proto("AsymmetricKeyObject");
        getter(&p, "asymmetricKeyType", |cx| Ok(match own(cx)? { Key::Rsa { .. } => js::string("rsa"), Key::Ec { .. } => js::string("ec"), Key::Other { name, .. } => js::string(name), Key::Secret(_) => Value::Undefined }));
        getter(&p, "asymmetricKeyDetails", |cx| Ok(Value::Object(match own(cx)? {
            Key::Rsa { modulus, .. } => { let o = js::object().with("modulusLength", Value::from(bits(modulus))); o.put_prop(key("publicExponent"), Prop::Missing("KeyObject.prototype.asymmetricKeyDetails.publicExponent, a BigInt")); o }
            Key::Ec { curve, .. } => js::object().with("namedCurve", js::string(curve.name())),
            _ => js::object(),
        })));
        for (name, export) in [("SecretKeyObject", "SecretKeyObject.prototype.export"), ("PublicKeyObject", "PublicKeyObject.prototype.export"), ("PrivateKeyObject", "PrivateKeyObject.prototype.export")] { proto(name).put_prop(key("export"), Prop::hidden(stops(export))); }
        for (name, path) in [("KeyObject", "KeyObject.prototype"), ("SecretKeyObject", "SecretKeyObject.prototype"), ("AsymmetricKeyObject", "AsymmetricKeyObject.prototype"), ("PublicKeyObject", "PublicKeyObject.prototype"), ("PrivateKeyObject", "PrivateKeyObject.prototype")] { fill(&proto(name), path); }
        fill(&c, "KeyObject");
        c
    })
}
/// What a key is wanted for. Each takes other kinds of objects, and says so in its own words.
#[derive(Clone, Copy, PartialEq)]
enum For { CreatePrivate, CreatePublic, Sign, Verify }
/// The key that `v` is: text, bytes, an object made before, or `{ key, passphrase, ... }` around one of these.
fn wanted(v: &Value, to: For) -> Result<Key, Value> {
    let private = matches!(to, For::CreatePrivate | For::Sign);
    let (name, inner, passphrase) = match v {
        Value::Object(_) if held::<Key>(v).is_none() && bytes(v).is_none() && !v.is_callable() => {
            match js::get(v, "format")? { Value::Undefined => {} Value::String(s) if s.is("pem") => {} _ => missing("a key in another format than PEM") }
            ("\"key.key\" property", js::get(v, "key")?, !js::get(v, "passphrase")?.is_nullish())
        }
        Value::Null => return js::throw("TypeError", "Cannot destructure property 'key' of 'key' as it is null."),
        _ => ("\"key\" argument", v.clone(), false),
    };
    if let (Some(k), true) = (held::<Key>(&inner), to != For::CreatePrivate) {
        let (kind, wants) = (kind(k), match to { For::Verify => "private or public", _ => "private" });
        if !wants.split(" or ").any(|w| w == kind) { return fail("TypeError", "ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE", &format!("Invalid key object type {kind}, expected {wants}.")); }
        return Ok(if private { k.clone() } else { public_half(k) });
    }
    let Some(text) = data(&inner, &if name.contains("key.key") { js::get(v, "encoding")? } else { Value::Undefined })? else {
        return wrong(name, &format!("of type string or an instance of {BYTES}{}", if to == For::CreatePrivate { "or DataView" } else { "DataView, KeyObject, or CryptoKey" }), &inner);
    };
    match read(&text, private, passphrase) {
        Ok(k) => Ok(if private { k } else { public_half(&k) }),
        Err(Refused::Unsupported) => plain("Error", "ERR_OSSL_UNSUPPORTED", "error:1E08010C:DECODER routines::unsupported"),
        Err(Refused::NeedsPassphrase) => plain("Error", "ERR_OSSL_CRYPTO_INTERRUPTED_OR_CANCELLED", "error:07880109:common libcrypto routines::interrupted or cancelled"),
    }
}
fn bits(number: &[u8]) -> usize { number.len() * 8 - number.first().map_or(0, |b| b.leading_zeros() as usize) }
fn public_half(k: &Key) -> Key {
    match k {
        Key::Rsa { modulus, exponent, .. } => Key::Rsa { private: None, modulus: modulus.clone(), exponent: exponent.clone() },
        Key::Ec { curve, point, .. } => Key::Ec { curve: *curve, scalar: None, point: point.clone() },
        Key::Other { name, .. } => Key::Other { name, private: false },
        k => k.clone(),
    }
}

// ---- signatures and HMAC ---------------------------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq)]
enum Digest { Sha1, Sha256, Sha384, Sha512 }
impl Digest {
    /// OpenSSL knows many more; those stop.
    fn named(v: &Value, what: &str, of: &str) -> Result<Digest, Value> {
        let Value::String(s) = v else { return wrong(&format!("\"{what}\" argument"), "of type string", v) };
        let t = s.text().to_ascii_lowercase();
        Ok(match t.strip_prefix("rsa-").unwrap_or(&t) { "sha1" => Digest::Sha1, "sha256" => Digest::Sha256, "sha384" => Digest::Sha384, "sha512" => Digest::Sha512, _ => missing(&format!("{of} with the digest {}", s.text())) })
    }
}
/// `update` collects, and the last call takes what there is.
struct Gathered<T> { with: T, data: RefCell<Option<Vec<u8>>> }
fn gather<T: 'static>(cx: &Call) -> Completion {
    let Some(g) = held::<Gathered<T>>(&cx.this) else { return js::throw("TypeError", "Illegal invocation") };
    let Some(more) = data(&cx.arg(0), &cx.arg(1))? else { return wrong("\"data\" argument", "of type string or an instance of Buffer, TypedArray, or DataView", &cx.arg(0)) };
    match g.data.borrow_mut().as_mut() { Some(all) => { all.extend(more); Ok(cx.this.clone()) } None => fail("Error", "ERR_CRYPTO_HASH_FINALIZED", "Digest already called") }
}
fn make<T: 'static>(proto: &'static str, with: T) -> Completion { Ok(hold(proto, Gathered { with, data: RefCell::new(Some(vec![])) })) }

fn create_hmac(cx: &Call) -> Completion {
    let digest = Digest::named(&cx.arg(0), "hmac", "createHmac")?;
    let k = cx.arg(1);
    let secret = match (held::<Key>(&k), data(&k, &Value::Undefined)?) {
        (Some(Key::Secret(b)), _) => b.clone(),
        (Some(k), _) => return fail("TypeError", "ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE", &format!("Invalid key object type {}, expected secret.", kind(k))),
        (_, Some(b)) => b,
        _ => return wrong("\"key\" argument", &format!("of type string or an instance of {BYTES}DataView, KeyObject, or CryptoKey"), &k),
    };
    let by = match digest { Digest::Sha1 => hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, Digest::Sha256 => hmac::HMAC_SHA256, Digest::Sha384 => hmac::HMAC_SHA384, Digest::Sha512 => hmac::HMAC_SHA512 };
    make("Hmac", hmac::Key::new(by, &secret))
}
fn digest(cx: &Call) -> Completion {
    let Some(g) = held::<Gathered<hmac::Key>>(&cx.this) else { return js::throw("TypeError", "Illegal invocation") };
    // a second call gives nothing, as in Node
    buffer::out(match g.data.borrow_mut().take() { Some(all) => hmac::sign(&g.with, &all).as_ref().to_vec(), None => vec![] }, &cx.arg(0))
}

/// The padding that `{ key, padding, saltLength }` asks for, for a digest of `len` bytes.
fn is_pss(options: &Value, len: usize) -> Result<bool, Value> {
    if options.as_object().is_none() || held::<Key>(options).is_some() || bytes(options).is_some() { return Ok(false); }
    let at = |name: &'static str| -> Result<Option<f64>, Value> { let v = js::get(options, name)?; if v.is_undefined() { Ok(None) } else { to_number(&v).map(Some) } };
    if !js::get(options, "dsaEncoding")?.is_undefined() { missing("the option dsaEncoding of a signature") }
    match (at("padding")?, at("saltLength")?) {
        (None | Some(PKCS1), _) => Ok(false),
        (Some(PSS), Some(n)) if n == SALT_IS_DIGEST || n == len as f64 => Ok(true),
        (Some(PSS), _) => missing("an RSA-PSS signature whose salt is not as long as the digest"),
        _ => missing("a signature with this padding"),
    }
}
fn finished<'a>(cx: &'a Call, what: &str) -> Result<(Digest, Vec<u8>), Value> {
    let Some(g) = held::<Gathered<Digest>>(&cx.this) else { return js::throw("TypeError", "Illegal invocation") };
    match g.data.borrow_mut().take() { Some(all) => Ok((g.with, all)), None => missing(&format!("a second {what} of one object")) }
}
fn length(d: Digest) -> usize { match d { Digest::Sha1 => 20, Digest::Sha256 => 32, Digest::Sha384 => 48, Digest::Sha512 => 64 } }

fn sign(cx: &Call) -> Completion {
    let k = cx.arg(0);
    if !js::truthy(&k) { return fail("Error", "ERR_CRYPTO_SIGN_KEY_REQUIRED", "No key provided to sign"); }
    let wanted = wanted(&k, For::Sign)?;
    let (digest, message) = finished(cx, "sign")?;
    let random = SystemRandom::new();
    let signed = match &wanted {
        Key::Rsa { private: Some(der), modulus, .. } => {
            if bits(modulus) < 2048 { missing("a signature with an RSA key under 2048 bits") }
            let padding: &'static dyn RsaEncoding = match (is_pss(&k, length(digest))?, digest) {
                (false, Digest::Sha256) => &RSA_PKCS1_SHA256, (false, Digest::Sha384) => &RSA_PKCS1_SHA384, (false, Digest::Sha512) => &RSA_PKCS1_SHA512,
                (true, Digest::Sha256) => &RSA_PSS_SHA256, (true, Digest::Sha384) => &RSA_PSS_SHA384, (true, Digest::Sha512) => &RSA_PSS_SHA512,
                (_, Digest::Sha1) => missing("an RSA signature with SHA-1"),
            };
            let pair = RsaKeyPair::from_der(der).unwrap_or_else(|e| panic!("js-host cannot use this RSA key: ring says {e}"));
            let mut out = vec![0; pair.public().modulus_len()];
            pair.sign(padding, &random, &message, &mut out).expect("the system gives random bytes");
            out
        }
        Key::Ec { curve, scalar: Some(scalar), point } => {
            let by = match (curve, digest) { (Curve::P256, Digest::Sha256) => &ECDSA_P256_SHA256_ASN1_SIGNING, (Curve::P384, Digest::Sha384) => &ECDSA_P384_SHA384_ASN1_SIGNING, _ => missing("an ECDSA signature but with P-256 and SHA-256 or P-384 and SHA-384") };
            let pair = EcdsaKeyPair::from_private_key_and_public_key(by, scalar, point, &random).unwrap_or_else(|e| panic!("js-host cannot use this EC key: ring says {e}"));
            pair.sign(&random, &message).expect("the system gives random bytes").as_ref().to_vec()
        }
        _ => missing("a signature with a key of this kind"),
    };
    buffer::out(signed, &cx.arg(1))
}
fn verify(cx: &Call) -> Completion {
    let k = cx.arg(0);
    let wanted = wanted(&k, For::Verify)?;
    let Some(signature) = data(&cx.arg(1), &cx.arg(2))? else { return wrong("\"signature\" argument", &format!("of type string or an instance of {BYTES}or DataView"), &cx.arg(1)) };
    let (digest, message) = finished(cx, "verify")?;
    let ok = match &wanted {
        Key::Rsa { modulus, exponent, .. } => {
            // `ring` would only say no to these
            if !(2048..=8192).contains(&bits(modulus)) { missing("an RSA key that is not of 2048 to 8192 bits") }
            if exponent.len() > 4 || exponent == &[1] || exponent.last().is_some_and(|b| b % 2 == 0) { missing("an RSA key with this public exponent") }
            let by = match (is_pss(&k, length(digest))?, digest) {
                (false, Digest::Sha256) => &RSA_PKCS1_2048_8192_SHA256, (false, Digest::Sha384) => &RSA_PKCS1_2048_8192_SHA384, (false, Digest::Sha512) => &RSA_PKCS1_2048_8192_SHA512,
                (true, Digest::Sha256) => &RSA_PSS_2048_8192_SHA256, (true, Digest::Sha384) => &RSA_PSS_2048_8192_SHA384, (true, Digest::Sha512) => &RSA_PSS_2048_8192_SHA512,
                (_, Digest::Sha1) => missing("an RSA signature with SHA-1"),
            };
            RsaPublicKeyComponents { n: modulus, e: exponent }.verify(by, &message, &signature).is_ok()
        }
        Key::Ec { curve, point, .. } => {
            let by: &'static dyn VerificationAlgorithm = match (curve, digest) {
                (Curve::P256, Digest::Sha256) => &ECDSA_P256_SHA256_ASN1, (Curve::P256, Digest::Sha384) => &ECDSA_P256_SHA384_ASN1, (Curve::P384, Digest::Sha256) => &ECDSA_P384_SHA256_ASN1, (Curve::P384, Digest::Sha384) => &ECDSA_P384_SHA384_ASN1,
                _ => missing("an ECDSA signature with SHA-512"),
            };
            UnparsedPublicKey::new(by, point).verify(&message, &signature).is_ok()
        }
        _ => missing("a signature with a key of this kind"),
    };
    Ok(Value::Bool(ok))
}
fn create_sign(cx: &Call) -> Completion { make("Sign", Digest::named(&cx.arg(0), "algorithm", "createSign")?) }
fn create_verify(cx: &Call) -> Completion { make("Verify", Digest::named(&cx.arg(0), "algorithm", "createVerify")?) }

fn timing_safe_equal(cx: &Call) -> Completion {
    let mut both = vec![];
    for (i, name) in ["buf1", "buf2"].into_iter().enumerate() { match bytes(&cx.arg(i)) { Some(b) => both.push(b), None => return plain("TypeError", "ERR_INVALID_ARG_TYPE", &format!("The \"{name}\" argument must be an instance of {BYTES}or DataView.")) } }
    if both[0].len() != both[1].len() { return plain("RangeError", "ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH", "Input buffers must have the same byte length"); }
    Ok(Value::Bool(constant_time_eq::constant_time_eq(&both[0], &both[1])))
}
fn create_secret(cx: &Call) -> Completion {
    match data(&cx.arg(0), &cx.arg(1))? { Some(b) => Ok(object(Key::Secret(b))), None => wrong("\"key\" argument", &format!("an instance of {BYTES}or DataView"), &cx.arg(0)) }
}
// ---- PBKDF2 and random bytes ---------------------------------------------------------------------------------------

/// A number as Node's messages show it.
pub(crate) fn inspected(n: f64) -> String { if n == 0.0 && n.is_sign_negative() { "-0".into() } else { number_text(n) } }
/// A number as `ERR_OUT_OF_RANGE` shows it: a whole number past 2^32 in groups of three.
fn out_of_range(n: f64) -> String {
    let t = inspected(n);
    if n.fract() != 0.0 || n.abs() <= 4294967296.0 { return t; }
    let (start, mut grouped, mut i) = (usize::from(t.starts_with('-')), String::new(), t.len());
    while i >= start + 4 { grouped = format!("_{}{grouped}", &t[i - 3..i]); i -= 3; }
    format!("{}{grouped}", &t[..i])
}
/// A whole number from `least` to 2^31 - 1, checked as Node's `validateInt32` checks it.
fn int32(v: &Value, name: &str, least: f64) -> Result<u32, Value> {
    let Value::Number(n) = v else { return wrong(&format!("\"{name}\" argument"), "of type number", v) };
    let outside = |must: &str| fail("RangeError", "ERR_OUT_OF_RANGE", &format!("The value of \"{name}\" is out of range. It must be {must}. Received {}", out_of_range(*n)));
    if n.fract() != 0.0 { return outside("an integer"); }
    if *n < least || *n > 2147483647.0 { return outside(&format!(">= {least} && <= 2147483647")); }
    Ok(*n as u32)
}
fn pbkdf2_sync(cx: &Call) -> Completion {
    let digest = cx.arg(4);
    if !matches!(digest, Value::String(_)) { return wrong("\"digest\" argument", "of type string", &digest); }
    let given = |i: usize, name: &str| match data(&cx.arg(i), &Value::Undefined)? { Some(b) => Ok(b), None => wrong(&format!("\"{name}\" argument"), &format!("of type string or an instance of {BYTES}or DataView"), &cx.arg(i)) };
    let (password, salt) = (given(0, "password")?, given(1, "salt")?);
    let (iterations, length) = (int32(&cx.arg(2), "iterations", 1.0)?, int32(&cx.arg(3), "keylen", 0.0)?);
    let by = match Digest::named(&digest, "digest", "pbkdf2Sync")? { Digest::Sha1 => pbkdf2::PBKDF2_HMAC_SHA1, Digest::Sha256 => pbkdf2::PBKDF2_HMAC_SHA256, Digest::Sha384 => pbkdf2::PBKDF2_HMAC_SHA384, Digest::Sha512 => pbkdf2::PBKDF2_HMAC_SHA512 };
    if length == 0 { return js::throw("Error", "Deriving bits failed"); }
    let mut out = vec![0; length as usize];
    pbkdf2::derive(by, NonZeroU32::new(iterations).expect("at least one, as was checked"), &salt, &password, &mut out);
    Ok(buffer::make(out))
}
fn random_bytes(cx: &Call) -> Completion {
    let size = cx.arg(0);
    let Value::Number(n) = size else { return wrong("\"size\" argument", "of type number", &size) };
    if !(0.0..=2147483647.0).contains(&n) { return fail("RangeError", "ERR_OUT_OF_RANGE", &format!("The value of \"size\" is out of range. It must be >= 0 && <= 2147483647. Received {}", out_of_range(n))); }
    let then = cx.arg(1);
    if !then.is_undefined() { if then.is_callable() { missing("crypto.randomBytes with a callback") } return wrong("\"callback\" argument", "of type function", &then); }
    let mut out = vec![0; n as usize];
    SystemRandom::new().fill(&mut out).expect("the system gives random bytes");
    Ok(buffer::make(out))
}
pub fn exports() -> Completion {
    Ok(once("crypto", || {
        let o: Object = js::object();
        functions(&o, &[
            ("createHmac", 3, create_hmac), ("createSign", 2, create_sign), ("createVerify", 2, create_verify), ("timingSafeEqual", 2, timing_safe_equal), ("createSecretKey", 2, create_secret),
            ("createPrivateKey", 1, |cx| Ok(object(wanted(&cx.arg(0), For::CreatePrivate)?))), ("createPublicKey", 1, |cx| Ok(object(wanted(&cx.arg(0), For::CreatePublic)?))),
            ("createCipheriv", 4, |cx| cipher::create(cx, false)), ("createDecipheriv", 4, |cx| cipher::create(cx, true)), ("pbkdf2Sync", 5, pbkdf2_sync), ("randomBytes", 2, random_bytes)]);
        cipher::classes();
        let constants = js::object().with("RSA_PKCS1_PADDING", Value::Number(PKCS1)).with("RSA_PKCS1_PSS_PADDING", Value::Number(PSS)).with("RSA_PSS_SALTLEN_DIGEST", Value::Number(SALT_IS_DIGEST));
        fill(&constants, "crypto.constants");
        o.put_prop(key("constants"), Prop::plain(Value::Object(constants)));
        o.put_prop(key("KeyObject"), Prop::plain(key_object()));
        for (name, path, all) in [
            ("Hmac", "Hmac.prototype", vec![("update", 2, gather::<hmac::Key> as fn(&Call) -> Completion), ("digest", 1, digest)]),
            ("Sign", "Sign.prototype", vec![("update", 2, gather::<Digest>), ("sign", 2, sign)]),
            ("Verify", "Verify.prototype", vec![("update", 2, gather::<Digest>), ("verify", 3, verify)])] {
            class(name, None, 2, |_| missing("the constructors Hmac, Sign and Verify"));
            methods(&proto(name), &all);
            fill(&proto(name), path);
        }
        fill(&o, "crypto");
        o
    }))
}

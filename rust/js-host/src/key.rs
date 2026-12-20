//! Keys: a secret, or half of an RSA or EC pair, out of PEM. `pem` reads the text and `ring`'s own DER reader the numbers.
//! A key that OpenSSL takes and `ring` does not stops the program. It is never an error that a package could catch: one
//! that did would go on to use the text of the key as a password.
use js_value::realm::missing;
use ring::{agreement, rand::SystemRandom};
use ring::io::der::{bit_string_with_no_unused_bits, expect_tag_and_get_value, nested, positive_integer, read_tag_and_get_value, small_nonnegative_integer, Tag};
use untrusted::{Input, Reader};

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Curve { P256, P384 }
impl Curve {
    /// The name OpenSSL has for it.
    pub(crate) fn name(self) -> &'static str { match self { Curve::P256 => "prime256v1", Curve::P384 => "secp384r1" } }
}
#[derive(Clone)]
pub(crate) enum Key {
    Secret(Vec<u8>),
    /// `private` is RSAPrivateKey in DER (RFC 8017, appendix A.1.2).
    Rsa { private: Option<Vec<u8>>, modulus: Vec<u8>, exponent: Vec<u8> },
    /// `point` is the public half, and `scalar` the private one.
    Ec { curve: Curve, scalar: Option<Vec<u8>>, point: Vec<u8> },
    /// A kind that is only known by its name.
    Other { name: &'static str, private: bool },
}
pub(crate) enum Refused { Unsupported, NeedsPassphrase }
type Broken = ring::error::Unspecified;
const BROKEN: Broken = ring::error::Unspecified;

fn whole<'a, T>(der: &'a [u8], f: impl FnOnce(&mut Reader<'a>) -> Result<T, Broken>) -> Result<T, Broken> { Input::from(der).read_all(BROKEN, f) }
fn sequence<'a, T>(r: &mut Reader<'a>, f: impl FnOnce(&mut Reader<'a>) -> Result<T, Broken>) -> Result<T, Broken> { nested(r, Tag::Sequence, BROKEN, f) }
fn rest(r: &mut Reader) { r.skip_to_end(); }

fn rsa(der: &[u8], private: bool) -> Result<Key, Broken> {
    let (n, e) = whole(der, |r| sequence(r, |r| {
        if private && small_nonnegative_integer(r)? != 0 { return Err(BROKEN); }
        let n = positive_integer(r)?.big_endian_without_leading_zero().to_vec();
        let e = positive_integer(r)?.big_endian_without_leading_zero().to_vec();
        if private { for _ in 0..6 { positive_integer(r)?; } }
        Ok((n, e))
    }))?;
    Ok(Key::Rsa { private: private.then(|| der.to_vec()), modulus: n, exponent: e })
}
fn curve(oid: &[u8]) -> Curve {
    match oid {
        [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07] => Curve::P256, [0x2b, 0x81, 0x04, 0x00, 0x22] => Curve::P384,
        [0x2b, 0x81, 0x04, 0x00, 0x23] => missing("a P-521 key"),
        _ => missing("this elliptic curve"),
    }
}
/// ECPrivateKey (RFC 5915). The curve is in it, or it came beside it.
fn ec(der: &[u8], beside: Option<Curve>) -> Result<Key, Broken> {
    let (scalar, inside, point) = whole(der, |r| sequence(r, |r| {
        if small_nonnegative_integer(r)? != 1 { return Err(BROKEN); }
        let scalar = expect_tag_and_get_value(r, Tag::OctetString)?.as_slice_less_safe().to_vec();
        let inside = if r.peek(Tag::ContextSpecificConstructed0 as u8) { Some(nested(r, Tag::ContextSpecificConstructed0, BROKEN, |r| expect_tag_and_get_value(r, Tag::OID))?) } else { None };
        let point = if r.peek(Tag::ContextSpecificConstructed1 as u8) { Some(nested(r, Tag::ContextSpecificConstructed1, BROKEN, bit_string_with_no_unused_bits)?) } else { None };
        Ok((scalar, inside.map(|i| curve(i.as_slice_less_safe())), point.map(|p| p.as_slice_less_safe().to_vec())))
    }))?;
    let Some(curve) = beside.or(inside) else { return Err(BROKEN) };
    let Some(point) = point else { missing("an EC private key without its public half") };
    Ok(Key::Ec { curve, scalar: Some(scalar), point: uncompressed(point) })
}
fn uncompressed(point: Vec<u8>) -> Vec<u8> { if point.first() == Some(&4) { point } else { missing("an EC key whose point is compressed") } }

enum Kind { Rsa, Ec(Curve), Other(&'static str) }
/// AlgorithmIdentifier.
fn algorithm(r: &mut Reader) -> Result<Kind, Broken> {
    sequence(r, |r| {
        let oid = expect_tag_and_get_value(r, Tag::OID)?;
        let kind = match oid.as_slice_less_safe() {
            [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01] => Kind::Rsa,
            [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01] => Kind::Ec(curve(expect_tag_and_get_value(r, Tag::OID)?.as_slice_less_safe())),
            [0x2b, 0x65, 0x6e] => Kind::Other("x25519"), [0x2b, 0x65, 0x70] => Kind::Other("ed25519"),
            _ => missing("a key of this kind (only RSA, EC, and the names of X25519 and Ed25519)"),
        };
        if matches!(kind, Kind::Rsa) && !r.at_end() && !expect_tag_and_get_value(r, Tag::Null)?.is_empty() { return Err(BROKEN); }
        Ok(kind)
    })
}
/// PrivateKeyInfo (RFC 5208).
fn pkcs8(der: &[u8]) -> Result<Key, Broken> {
    let (kind, key) = whole(der, |r| sequence(r, |r| {
        if small_nonnegative_integer(r)? > 1 { return Err(BROKEN); }
        let kind = algorithm(r)?;
        Ok((kind, expect_tag_and_get_value(r, Tag::OctetString)?.as_slice_less_safe()))
    }))?;
    match kind { Kind::Rsa => rsa(key, true), Kind::Ec(c) => ec(key, Some(c)), Kind::Other(name) => whole(key, |r| expect_tag_and_get_value(r, Tag::OctetString)).and_then(|k| other(name, true, k.as_slice_less_safe())) }
}
/// The two kinds whose keys are 32 bytes.
fn other(name: &'static str, private: bool, key: &[u8]) -> Result<Key, Broken> { if key.len() == 32 { Ok(Key::Other { name, private }) } else { Err(BROKEN) } }
/// What is inside SubjectPublicKeyInfo (RFC 5280, section 4.1).
fn public_info(r: &mut Reader) -> Result<Key, Broken> {
    let kind = algorithm(r)?;
    let key = bit_string_with_no_unused_bits(r)?.as_slice_less_safe();
    match kind { Kind::Rsa => rsa(key, false), Kind::Ec(curve) => Ok(Key::Ec { curve, scalar: None, point: uncompressed(key.to_vec()) }), Kind::Other(name) => other(name, false, key) }
}
/// The key in a certificate (RFC 5280, section 4.1). Nothing is verified but its whole shape, as OpenSSL does when it reads one.
fn certificate(der: &[u8]) -> Result<Key, Broken> {
    whole(der, |r| sequence(r, |r| {
        let key = sequence(r, |r| {
            if r.peek(Tag::ContextSpecificConstructed0 as u8) { nested(r, Tag::ContextSpecificConstructed0, BROKEN, small_nonnegative_integer)?; }
            match expect_tag_and_get_value(r, Tag::Integer)?.as_slice_less_safe() { [] | [0, 0..=0x7f, ..] | [0xff, 0x80..=0xff, ..] => return Err(BROKEN), _ => {} }
            signed_with(r)?;
            name(r)?;
            sequence(r, |r| { time(r)?; time(r) })?;
            name(r)?;
            let key = sequence(r, public_info)?;
            if !r.at_end() { nested(r, Tag::ContextSpecificConstructed3, BROKEN, |r| sequence(r, |r| all(r, |r| sequence(r, |r| { oid(r)?; if r.peek(Tag::Boolean as u8) { one_of(r, &[0x01])?; } one_of(r, &[0x04]) }))))?; }
            Ok(key)
        })?;
        signed_with(r)?;
        bit_string_with_no_unused_bits(r)?;
        Ok(key)
    }))
}
fn all(r: &mut Reader, each: fn(&mut Reader) -> Result<(), Broken>) -> Result<(), Broken> { while !r.at_end() { each(r)?; } Ok(()) }
fn one_of(r: &mut Reader, tags: &[u8]) -> Result<(), Broken> { if tags.contains(&read_tag_and_get_value(r)?.0) { Ok(()) } else { Err(BROKEN) } }
/// UTCTime or GeneralizedTime, to the second and in UTC.
fn time(r: &mut Reader) -> Result<(), Broken> { let (tag, t) = read_tag_and_get_value(r)?; if matches!((tag, t.len()), (0x17, 13) | (0x18, 15)) { Ok(()) } else { Err(BROKEN) } }
fn oid(r: &mut Reader) -> Result<(), Broken> {
    let v = expect_tag_and_get_value(r, Tag::OID)?.as_slice_less_safe();
    // the last byte of each number has its high bit clear, and no number begins with nothing
    if v.last().is_some_and(|b| b & 0x80 == 0) && !v.iter().enumerate().any(|(i, b)| *b == 0x80 && (i == 0 || v[i - 1] & 0x80 == 0)) { Ok(()) } else { Err(BROKEN) }
}
fn signed_with(r: &mut Reader) -> Result<(), Broken> { sequence(r, |r| { oid(r)?; if r.at_end() { Ok(()) } else { one_of(r, &[0x05]) } }) }
/// A list of sets of a name's parts, each as UTF8String, PrintableString, T61String or IA5String.
fn name(r: &mut Reader) -> Result<(), Broken> { sequence(r, |r| all(r, |r| {
    let (0x31, set) = read_tag_and_get_value(r)? else { return Err(BROKEN) };
    if set.is_empty() { return Err(BROKEN); }
    set.read_all(BROKEN, |r| all(r, |r| sequence(r, |r| {
        oid(r)?;
        let (tag, text) = read_tag_and_get_value(r)?;
        let text = text.as_slice_less_safe();
        if match tag { 0x0c => std::str::from_utf8(text).is_ok(), 0x13 | 0x14 | 0x16 => text.is_ascii(), _ => false } { Ok(()) } else { Err(BROKEN) }
    })))
})) }
/// Every value in DER, and the values in those that hold others, has a length that fits.
fn sound(r: &mut Reader) -> Result<(), Broken> {
    while !r.at_end() {
        let (tag, value) = read_tag_and_get_value(r)?;
        match tag {
            tag if tag & 0x20 != 0 => value.read_all(BROKEN, sound)?,
            0x05 if !value.is_empty() => return Err(BROKEN),
            0x01 if !matches!(value.as_slice_less_safe(), [0 | 0xff]) => return Err(BROKEN),
            _ => {}
        }
    }
    Ok(())
}

/// PEM text whose every block is laid out plainly, line by line: there `pem` and OpenSSL read the same. Nothing, when no line
/// begins a block, which is what OpenSSL goes by. `pem` would also take a key on one line, or behind a space; OpenSSL does
/// not. Text in between stops the program.
fn plain(text: &[u8]) -> Option<String> {
    const ODD: &str = "PEM text that is not laid out plainly";
    let Ok(text) = std::str::from_utf8(text) else { if text.windows(11).any(|w| w == b"-----BEGIN ") { missing(ODD) } return None };
    // OpenSSL takes a byte order mark off the text, and whitespace off the end of a line
    let lines: Vec<&str> = text.strip_prefix('\u{feff}').unwrap_or(text).split('\n').map(|l| l.trim_end_matches(|c| c <= ' ')).collect();
    let label = |l: &str, edge: &str| l.strip_prefix(edge).and_then(|l| l.strip_suffix("-----")).map(str::to_string);
    // it reads at most 254 bytes of a line at once
    let begins = |l: &[u8]| l.trim_ascii_end().strip_prefix(b"-----BEGIN ").is_some_and(|l| l.ends_with(b"-----"));
    if !lines.iter().any(|l| l.as_bytes().chunks(254).any(begins)) { return None; }
    let mut out = String::new();
    let mut at = lines.iter();
    while let Some(line) = at.next() {
        let Some(name) = label(line, "-----BEGIN ") else { if line.contains("-----") || line.len() > 200 || line.contains('\r') { missing(ODD) } continue };
        if name.is_empty() || !name.bytes().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == b' ') || name.trim() != name { missing(ODD) }
        let mut data = String::new();
        let mut headers = String::new();
        loop {
            let Some(l) = at.next() else { missing(ODD) };
            if label(l, "-----END ").as_ref() == Some(&name) { break; }
            let begins = data.is_empty() && headers.is_empty() && l.starts_with("Proc-Type: 4,ENCRYPTED");
            if begins && matches!(name.as_str(), "RSA PRIVATE KEY" | "EC PRIVATE KEY") {
                let (Some(how), Some(&"")) = (at.next().filter(|l| l.starts_with("DEK-Info: ")), at.next()) else { missing(ODD) };
                headers = format!("{l}\n{how}\n\n");
                continue;
            }
            if l.is_empty() || l.len() > 76 || !l.bytes().all(|c| c.is_ascii_alphanumeric() || b"+/=".contains(&c)) { missing(ODD) }
            data += l;
        }
        let letters = data.trim_end_matches('=');
        if letters.is_empty() || letters.contains('=') || data.len() % 4 != 0 || data.len() - letters.len() > 2 { missing(ODD) }
        let wrapped = data.as_bytes().chunks(64).map(|l| std::str::from_utf8(l).expect("it is ASCII")).collect::<Vec<_>>().join("\n");
        out += &format!("-----BEGIN {name}-----\n{headers}{wrapped}\n-----END {name}-----\n");
    }
    Some(out)
}
fn is_whole(der: &[u8]) -> bool { der.len() > 0xffff || whole(der, |r| { let v = expect_tag_and_get_value(r, Tag::Sequence); rest(r); v }).is_ok() }
/// What a block holds that has the label of something public.
fn public(label: &str, der: &[u8]) -> Result<Key, Broken> {
    match label { "PUBLIC KEY" => whole(der, |r| sequence(r, public_info)), "RSA PUBLIC KEY" => rsa(der, false), "CERTIFICATE" | "X509 CERTIFICATE" => certificate(der), _ => Err(BROKEN) }
}
/// What the DER of a block holds. DER that is whole and is still not understood stops: OpenSSL may well understand it.
fn inside(der: &[u8], read: impl FnOnce(&[u8]) -> Result<Key, Broken>) -> Result<Key, Refused> {
    whole(der, sound).and_then(|()| read(der)).map_err(|_| {
        if is_whole(der) { missing("a key whose DER is unusual") }
        Refused::Unsupported
    }).map(checked)
}
/// OpenSSL looks at the point of an EC key as it reads it. One that is not on its curve stops here.
fn checked(key: Key) -> Key {
    let Key::Ec { curve, point, .. } = &key else { return key };
    let by = match curve { Curve::P256 => &agreement::ECDH_P256, Curve::P384 => &agreement::ECDH_P384 };
    let mine = agreement::EphemeralPrivateKey::generate(by, &SystemRandom::new()).expect("the system gives random bytes");
    if agreement::agree_ephemeral(mine, &agreement::UnparsedPublicKey::new(by, point), |_| ()).is_err() { missing("an EC key whose point is not on its curve") }
    key
}

/// The key in PEM text. A private one is asked for, or else any, whose public half is then meant.
pub(crate) fn read(text: &[u8], private: bool, passphrase: bool) -> Result<Key, Refused> {
    let Some(text) = plain(text) else { return Err(Refused::Unsupported) };
    let blocks = pem::parse_many(text).unwrap_or_else(|e| panic!("js-host cannot read this PEM text: {e}"));
    // OpenSSL may go on from a broken block to the next one
    let only = |k: Result<Key, Refused>| if k.is_err() && blocks.len() > 1 { missing("a broken key among other PEM text") } else { k };
    if !private {
        // in this order, wherever they stand
        for label in ["PUBLIC KEY", "RSA PUBLIC KEY", "CERTIFICATE", "X509 CERTIFICATE"] {
            if let Some(b) = blocks.iter().find(|b| b.tag() == label) { return only(inside(b.contents(), |d| public(label, d))); }
        }
    }
    for b in &blocks {
        // a locked key begins with how it is locked, and an open one with a number
        let locked = b.headers().get("DEK-Info").is_some() || b.tag() == "ENCRYPTED PRIVATE KEY" && whole(b.contents(), |r| sequence(r, |r| { let s = r.peek(Tag::Sequence as u8); rest(r); Ok(s) })) == Ok(true);
        if locked { if passphrase { missing("a private key under a passphrase") } return only(Err(Refused::NeedsPassphrase)); }
        return only(match b.tag() {
            "PRIVATE KEY" => inside(b.contents(), pkcs8), "RSA PRIVATE KEY" => inside(b.contents(), |d| rsa(d, true)), "EC PRIVATE KEY" => inside(b.contents(), |d| ec(d, None)),
            t if t.ends_with("PRIVATE KEY") => missing(&format!("a private key called {t}")),
            // OpenSSL goes by what a block holds, whatever it is called
            t => { if is_whole(b.contents()) && public(t, b.contents()).is_err() { missing(&format!("PEM text called {t} that is something else")) } continue }
        });
    }
    Err(Refused::Unsupported)
}

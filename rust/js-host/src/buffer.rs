//! `Buffer`: a Uint8Array that can be made from text and turned into text. It always has bytes of its own, so what would
//! share them (`slice`, `subarray`) stops.
use crate::{bytes, class as new_class, fail, fill, functions, once, wrong};
use base64::alphabet::STANDARD;
use base64::engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig, STANDARD as PADDED, URL_SAFE_NO_PAD};
use base64::engine::DecodePaddingMode;
use base64::Engine;
use js_value as js;
use js::object::Kind;
use js::realm::{methods, missing, proto, WellKnown};
use js::value::{key, to_integer, to_number, wrap32, JsString, Value};
use js::{Call, Completion, Object, Prop};
use std::cell::RefCell;

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Encoding { Utf8, Hex, Base64, Base64Url, Latin1, Ascii, Utf16 }
impl Encoding {
    pub(crate) fn named(s: &str) -> Option<Encoding> {
        Some(match s.to_ascii_lowercase().as_str() {
            "utf8" | "utf-8" => Encoding::Utf8, "hex" => Encoding::Hex, "base64" => Encoding::Base64, "base64url" => Encoding::Base64Url,
            "latin1" | "binary" => Encoding::Latin1, "ascii" => Encoding::Ascii, "ucs2" | "ucs-2" | "utf16le" | "utf-16le" => Encoding::Utf16, _ => return None,
        })
    }
    /// The encoding an argument asks for. Without one it is UTF-8.
    pub(crate) fn of(v: &Value) -> Result<Encoding, Value> {
        match v {
            Value::String(s) if !s.is_empty() => match Encoding::named(&s.text()) { Some(e) => Ok(e), None => fail("TypeError", "ERR_UNKNOWN_ENCODING", &format!("Unknown encoding: {}", s.text())) },
            _ => Ok(Encoding::Utf8),
        }
    }
    pub(crate) fn decode(self, s: &JsString) -> Vec<u8> {
        match self {
            Encoding::Utf8 => s.text().into_bytes(),
            Encoding::Latin1 | Encoding::Ascii => s.units().iter().map(|u| *u as u8).collect(),
            Encoding::Utf16 => s.units().iter().flat_map(|u| u.to_le_bytes()).collect(),
            Encoding::Hex => {
                let digit = |u: u16| char::from_u32(u as u32).and_then(|c| c.to_digit(16)).map(|d| d as u8);
                s.units().chunks_exact(2).map_while(|p| Some(digit(p[0])? << 4 | digit(p[1])?)).collect()
            }
            Encoding::Base64 | Encoding::Base64Url => from_base64(s),
        }
    }
    /// What `Buffer.byteLength` gives: for these three it goes by the length of the text alone, whatever is in it.
    fn length(self, s: &JsString) -> usize {
        let t = s.units();
        match self {
            Encoding::Hex => t.len() / 2,
            Encoding::Base64 | Encoding::Base64Url => {
                let pad = t.iter().rev().take(2).take_while(|u| **u == b'=' as u16).count().min(t.len().saturating_sub(1));
                (t.len() - pad) * 3 / 4
            }
            _ => self.decode(s).len(),
        }
    }
    pub(crate) fn encode(self, b: &[u8]) -> Value {
        match self {
            Encoding::Utf8 => js::string(&String::from_utf8_lossy(b)),
            Encoding::Latin1 => js::units(&b.iter().map(|b| *b as u16).collect::<Vec<_>>()),
            Encoding::Ascii => js::units(&b.iter().map(|b| (*b & 0x7f) as u16).collect::<Vec<_>>()),
            Encoding::Utf16 => js::units(&b.chunks_exact(2).map(|p| u16::from_le_bytes([p[0], p[1]])).collect::<Vec<_>>()),
            Encoding::Hex => js::string(&b.iter().map(|b| format!("{b:02x}")).collect::<String>()),
            Encoding::Base64 => js::string(&PADDED.encode(b)),
            Encoding::Base64Url => js::string(&URL_SAFE_NO_PAD.encode(b)),
        }
    }
}
/// Both alphabets at once, as Node reads them: what is in neither is passed over, and the text ends at the first `=`.
fn from_base64(s: &JsString) -> Vec<u8> {
    const LOOSE: GeneralPurpose = GeneralPurpose::new(&STANDARD, GeneralPurposeConfig::new().with_decode_allow_trailing_bits(true).with_decode_padding_mode(DecodePaddingMode::RequireNone));
    // and a wide letter for its low byte
    let mut t: Vec<u8> = s.units().iter().map(|u| *u as u8).take_while(|c| *c != b'=').filter_map(|c| match c {
        b'-' => Some(b'+'), b'_' => Some(b'/'), c if c.is_ascii_alphanumeric() || c == b'+' || c == b'/' => Some(c), _ => None,
    }).collect();
    // one letter alone holds no byte
    if t.len() % 4 == 1 { t.pop(); }
    LOOSE.decode(t).expect("only letters of the alphabet are left")
}

pub(crate) fn make(b: Vec<u8>) -> Value { class(); Value::Object(Object::new(Kind::Bytes(RefCell::new(b.into())), Some(proto("Buffer")))) }
/// Text in the encoding that `encoding` names, or a Buffer without one.
pub(crate) fn out(b: Vec<u8>, encoding: &Value) -> Completion { match encoding { Value::Undefined => Ok(make(b)), Value::String(s) if s.is("buffer") => Ok(make(b)), e => Ok(Encoding::of(e)?.encode(&b)) } }
pub(crate) fn is_buffer(v: &Value) -> bool {
    let mut at = v.as_object().and_then(|o| o.proto());
    while let Some(o) = at { if o.same(&proto("Buffer")) { return true; } at = o.proto(); }
    false
}

const FIRST: &str = "of type string or an instance of Buffer, ArrayBuffer, or Array or an Array-like Object";
fn from(v: &Value, second: &Value) -> Completion {
    let Value::Object(o) = v else {
        return if let Value::String(s) = v { Ok(make(Encoding::of(second)?.decode(s))) } else { wrong("first argument", FIRST, v) };
    };
    if let Some(b) = bytes(v) { return Ok(make(b)); }
    if !v.is_callable() {
        let inner = js::get(v, "valueOf")?;
        if js::truthy(&inner) {
            let inner = js::call(&inner, v, vec![])?;
            if matches!(inner, Value::String(_) | Value::Object(_)) && !js::strict_equals(&inner, v) { return from(&inner, second); }
        }
        let len = js::get(v, "length")?;
        if !len.is_undefined() || v.is_array() { return if let Value::Number(_) = len { elements(v) } else { Ok(make(vec![])) }; }
        let data = js::get(v, "data")?;
        if js::strict_equals(&js::get(v, "type")?, &js::string("Buffer")) && data.is_array() { return elements(&data); }
        let primitive = o.get(&WellKnown::ToPrimitive.key(), v)?;
        if primitive.is_callable() { if let Value::String(s) = js::call(&primitive, v, vec![js::string("string")])? { return Ok(make(Encoding::of(second)?.decode(&s))); } }
    }
    wrong("first argument", FIRST, v)
}
fn elements(v: &Value) -> Completion {
    let n = to_integer(&js::get(v, "length")?)?.max(0.0) as usize;
    Ok(make((0..n).map(|i| Ok(wrap32(to_number(&js::get_at(v, &Value::from(i))?)?) as u8)).collect::<Result<_, Value>>()?))
}
/// A length, checked as Node checks it.
fn size(v: &Value, name: &str) -> Result<usize, Value> {
    let Value::Number(n) = v else { return wrong(&format!("\"{name}\" argument"), "of type number", v) };
    if (0.0..=9007199254740991.0).contains(n) { return Ok(*n as usize); }
    fail("RangeError", "ERR_OUT_OF_RANGE", &format!("The value of \"{name}\" is out of range. It must be >= 0 && <= 9007199254740991. Received {}", js::value::number_text(*n)))
}
fn alloc(cx: &Call) -> Completion {
    let n = size(&cx.arg(0), "size")?;
    let with = match cx.arg(1) {
        Value::Undefined => vec![],
        Value::String(s) => { let b = Encoding::of(&cx.arg(2))?.decode(&s); if b.is_empty() && !s.is_empty() {
            let s = s.text();
            if !s.bytes().all(|c| (b' '..=b'~').contains(&c) && c != b'\'' && c != b'\\') { missing("an error about this text") }
            return fail("TypeError", "ERR_INVALID_ARG_VALUE", &format!("The argument 'value' is invalid. Received '{s}'"));
        }
        b }
        v => match bytes(&v) { Some(b) => b, None => vec![wrap32(to_number(&v)?) as u8] },
    };
    Ok(make(if with.is_empty() { vec![0; n] } else { with.into_iter().cycle().take(n).collect() }))
}
fn plain(cx: &Call) -> Completion { Ok(make(vec![0; size(&cx.arg(0), "size")?])) }
fn concat(cx: &Call) -> Completion {
    let list = cx.arg(0);
    if !list.is_array() { return wrong("\"list\" argument", "an instance of Array", &list); }
    let (list, mut all) = (js::spread(&list)?, vec![]);
    if list.is_empty() { return Ok(make(all)); }
    for (i, v) in list.iter().enumerate() {
        match bytes(v) { Some(b) => all.extend(b), None => return wrong(&format!("\"list[{i}]\" argument"), "an instance of Buffer or Uint8Array", v) }
    }
    if !cx.arg(1).is_undefined() { all.resize(size(&cx.arg(1), "length")?, 0); }
    Ok(make(all))
}
fn own(cx: &Call) -> Result<&RefCell<Box<[u8]>>, Value> { match cx.this.as_object().map(|o| &o.0.kind) { Some(Kind::Bytes(b)) => Ok(b), _ => js::throw("TypeError", "argument must be a buffer") } }
/// A place in a buffer of `len` bytes, where a number is asked for and may be left out.
fn place(v: &Value, len: usize, without: usize) -> Result<usize, Value> { if v.is_undefined() { Ok(without) } else { Ok(to_integer(v)?.clamp(0.0, len as f64) as usize) } }
fn text(cx: &Call) -> Completion {
    if !is_buffer(&cx.this) { if cx.args.is_empty() { return js::throw("TypeError", "this.utf8Slice is not a function"); } missing("Buffer.prototype.toString of something else") }
    let b = own(cx)?.borrow();
    let (from, to) = (place(&cx.arg(1), b.len(), 0)?, place(&cx.arg(2), b.len(), b.len())?);
    let e = Encoding::of(&cx.arg(0))?;
    Ok(if from < to { e.encode(&b[from..to]) } else { js::string("") })
}
/// `copy(target, targetStart, sourceStart, sourceEnd)`: the count of the bytes copied.
fn copy(cx: &Call) -> Completion {
    let from = own(cx)?.borrow().to_vec();
    let to = cx.arg(0);
    let Some(Kind::Bytes(to)) = to.as_object().map(|o| &o.0.kind) else { return wrong("\"target\" argument", "an instance of Buffer or Uint8Array", &to) };
    let at = |i: usize, name: &str, without: usize, most: f64| -> Result<usize, Value> {
        let v = cx.arg(i);
        if v.is_undefined() { return Ok(without); }
        let n = to_integer(&v)?;
        if n < 0.0 || n > most { return fail("RangeError", "ERR_OUT_OF_RANGE", &format!("The value of \"{name}\" is out of range. It must be >= 0{}. Received {}", if most.is_finite() { format!(" && <= {most}") } else { String::new() }, js::value::number_text(n))); }
        Ok(n.min(usize::MAX as f64) as usize)
    };
    let (start, first, last) = (at(1, "targetStart", 0, f64::INFINITY)?, at(2, "sourceStart", 0, from.len() as f64)?, at(3, "sourceEnd", from.len(), f64::INFINITY)?.min(from.len()));
    let mut to = to.borrow_mut();
    if start >= to.len() || first >= last { return Ok(Value::from(0usize)); }
    let n = (last - first).min(to.len() - start);
    to[start..start + n].copy_from_slice(&from[first..first + n]);
    Ok(Value::from(n))
}
fn two(a: &Value, b: &Value, names: [&str; 2]) -> Result<(Vec<u8>, Vec<u8>), Value> {
    match (bytes(a), bytes(b)) {
        (Some(a), Some(b)) => Ok((a, b)),
        (a0, _) => { let i = a0.is_some() as usize; wrong(&format!("\"{}\" argument", names[i]), "an instance of Buffer or Uint8Array", [a, b][i]) }
    }
}
fn order((a, b): (Vec<u8>, Vec<u8>)) -> Value { Value::Number(a.cmp(&b) as i8 as f64) }

pub fn class() -> Value {
    once("Buffer", || {
        let c = new_class("Buffer", Some("Uint8Array"), 2, |cx| match cx.arg(0) { Value::Number(_) => plain(cx), v => from(&v, &cx.arg(1)) });
        c.set_proto(proto("Uint8Array").raw(&key("constructor")).as_object().cloned());
        c.put_prop(key("poolSize"), Prop::plain(Value::Number(8192.0)));
        functions(&c, &[
            ("from", 3, |cx| from(&cx.arg(0), &cx.arg(1))), ("alloc", 3, alloc), ("allocUnsafe", 1, plain), ("allocUnsafeSlow", 1, plain), ("concat", 2, concat),
            ("isBuffer", 1, |cx| Ok(Value::Bool(is_buffer(&cx.arg(0))))), ("isEncoding", 1, |cx| Ok(Value::Bool(matches!(cx.arg(0), Value::String(s) if Encoding::named(&s.text()).is_some())))),
            ("byteLength", 2, |cx| match cx.arg(0) { Value::String(s) => Ok(Value::from(Encoding::named(&if let Value::String(e) = cx.arg(1) { e.text() } else { String::new() }).unwrap_or(Encoding::Utf8).length(&s))),
                v => match bytes(&v) { Some(b) => Ok(Value::from(b.len())), None => wrong("\"string\" argument", "of type string or an instance of Buffer or ArrayBuffer", &v) } }),
            ("compare", 2, |cx| Ok(order(two(&cx.arg(0), &cx.arg(1), ["buf1", "buf2"])?)))]);
        let p = proto("Buffer");
        methods(&p, &[
            ("toString", 3, text), ("copy", 4, copy),
            ("equals", 1, |cx| { let (a, b) = two(&cx.this, &cx.arg(0), ["this", "otherBuffer"])?; Ok(Value::Bool(a == b)) }),
            ("toJSON", 0, |cx| Ok(Value::Object(js::object().with("type", js::string("Buffer")).with("data", js::array(own(cx)?.borrow().iter().map(|b| Value::from(*b as usize)).collect())))))]);
        fill(&p, "Buffer.prototype");
        fill(&c, "Buffer");
        c
    })
}
pub fn exports() -> Completion {
    Ok(once("buffer", || {
        let slow = new_class("SlowBuffer", Some("Uint8Array"), 1, |_| missing("buffer.SlowBuffer"));
        let o = js::object().with("Buffer", class()).with("SlowBuffer", Value::Object(slow));
        fill(&o, "buffer");
        o
    }))
}

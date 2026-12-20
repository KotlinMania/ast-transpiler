//! String, and the functions on URIs (ECMA-262, sections 19.2.6, 22.1 and B.2).
use crate::array::iterator;
use crate::object::{Call, Kind, Object};
use crate::realm::{constructor, methods, proto, throw, WellKnown};
use crate::value::*;
use crate::{array, call, get, get_key, proto_from, shown};

/// `this` as text, for a method that any value but null and undefined can use.
fn this(cx: &Call, name: &str) -> Result<JsString, Value> {
    if cx.this.is_nullish() { return throw("TypeError", &format!("String.prototype.{name} called on null or undefined")); }
    to_string(&cx.this)
}
fn own(cx: &Call) -> Result<JsString, Value> {
    match &cx.this { Value::String(s) => return Ok(s.clone()), Value::Object(o) => if let Kind::String(s) = &o.0.kind { return Ok(s.clone()); }, _ => {} }
    throw("TypeError", "String.prototype.valueOf requires that 'this' be a String")
}
fn cut(s: &JsString, a: f64, b: f64) -> Completion { Ok(Value::String(s.slice(a as usize, b.max(a) as usize))) }
fn unit(s: &JsString, i: f64) -> Option<u16> { if i >= 0.0 { s.units().get(i as usize).copied() } else { None } }
/// The character at `i`, both halves when it has two.
fn point(s: &JsString, i: usize) -> (u32, usize) {
    let u = s.units();
    if (0xD800..0xDC00).contains(&u[i]) { if let Some(&l) = u.get(i + 1) { if (0xDC00..0xE000).contains(&l) { return (0x10000 + ((u[i] as u32 - 0xD800) << 10) + (l as u32 - 0xDC00), 2); } } }
    (u[i] as u32, 1)
}
fn push_point(out: &mut Vec<u16>, c: u32) { if c < 0x10000 { out.push(c as u16); } else { out.extend([(0xD800 + ((c - 0x10000) >> 10)) as u16, (0xDC00 + ((c - 0x10000) & 0x3FF)) as u16]); } }
fn not_regexp(v: &Value, name: &str) -> Result<JsString, Value> {
    if crate::regexp::is_regexp(v)? { return throw("TypeError", &format!("First argument to String.prototype.{name} must not be a regular expression")); }
    to_string(v)
}
fn place(v: &Value, len: usize) -> Result<usize, Value> { Ok(to_integer(v)?.clamp(0.0, len as f64) as usize) }
fn last_index_of(cx: &Call) -> Completion {
    let s = this(cx, "lastIndexOf")?; let f = to_string(&cx.arg(0))?; let n = to_number(&cx.arg(1))?;
    if f.len() > s.len() { return Ok(Value::Number(-1.0)); }
    let from = if n.is_nan() { f64::INFINITY } else { n.trunc() }.clamp(0.0, (s.len() - f.len()) as f64) as usize;
    Ok(Value::Number((0..=from).rev().find(|&i| &s.units()[i..i + f.len()] == f.units()).map_or(-1.0, |i| i as f64)))
}
fn pad(cx: &Call, start: bool) -> Completion {
    let s = this(cx, if start { "padStart" } else { "padEnd" })?; let len = to_length(&cx.arg(0))?;
    if len <= s.len() as f64 { return Ok(Value::String(s)); }
    let fill = if cx.arg(1).is_undefined() { JsString::from(" ") } else { to_string(&cx.arg(1))? };
    if fill.is_empty() { return Ok(Value::String(s)); }
    if len > 536870888.0 { return throw("RangeError", "Invalid string length"); }
    let more = JsString::from(fill.units().iter().copied().cycle().take(len as usize - s.len()).collect::<Vec<_>>());
    Ok(if start { crate::concat(&[more, s]) } else { crate::concat(&[s, more]) })
}
fn repeat(cx: &Call) -> Completion {
    let s = this(cx, "repeat")?; let n = to_integer(&cx.arg(0))?;
    if n < 0.0 || n.is_infinite() { return throw("RangeError", &format!("Invalid count value: {}", shown(&cx.arg(0)))); }
    if n * s.len() as f64 > 536870888.0 { return throw("RangeError", "Invalid string length"); }
    Ok(Value::String(JsString::from(s.units().repeat(if s.is_empty() { 0 } else { n as usize }))))
}
/// The method a pattern brings with it: `s.replace(p)` is `p[Symbol.replace](s)`.
fn theirs(cx: &Call, w: WellKnown, name: &str, args: &[Value]) -> Result<Option<Value>, Value> {
    if cx.this.is_nullish() { return throw("TypeError", &format!("String.prototype.{name} called on null or undefined")); }
    if cx.arg(0).as_object().is_none() { return Ok(None); }
    let f = get_key(&cx.arg(0), &w.key())?;
    if f.is_nullish() { return Ok(None); }
    let mut all = vec![cx.this.clone()]; all.extend(args.iter().cloned());
    call(&f, &cx.arg(0), all).map(Some)
}
fn replace(cx: &Call) -> Completion { swap(cx, false) }
fn replace_all(cx: &Call) -> Completion {
    if crate::regexp::is_regexp(&cx.arg(0))? && !to_string(&get(&cx.arg(0), "flags")?)?.units().contains(&103) { return throw("TypeError", "replaceAll must be called with a global RegExp"); }
    swap(cx, true)
}
fn swap(cx: &Call, every: bool) -> Completion {
    let name = if every { "replaceAll" } else { "replace" };
    if let Some(r) = theirs(cx, WellKnown::Replace, name, &[cx.arg(1)])? { return Ok(r); }
    let s = this(cx, name)?; let find = to_string(&cx.arg(0))?; let with = cx.arg(1);
    let text = if with.is_callable() { None } else { Some(to_string(&with)?) };
    let (mut places, mut at) = (vec![], 0);
    while let Some(i) = s.find(&find, at) { places.push(i); if !every { break; } at = i + find.len().max(1); }
    if places.is_empty() { return Ok(Value::String(s)); }
    let (mut out, mut next) = (Vec::<u16>::new(), 0);
    for i in places {
        out.extend(&s.units()[next..i]); next = i + find.len();
        let new = match &text { Some(t) => crate::regexp::substitute(t, &s, i, next, &[], &Value::Undefined)?, None => to_string(&call(&with, &Value::Undefined, vec![Value::String(find.clone()), Value::from(i), Value::String(s.clone())])?)? };
        out.extend(new.units());
    }
    out.extend(&s.units()[next..]);
    Ok(Value::String(JsString::from(out)))
}
fn split(cx: &Call) -> Completion {
    if let Some(r) = theirs(cx, WellKnown::Split, "split", &[cx.arg(1)])? { return Ok(r); }
    let s = this(cx, "split")?;
    let limit = if cx.arg(1).is_undefined() { u32::MAX } else { to_int32(&cx.arg(1))? as u32 } as usize;
    let sep = to_string(&cx.arg(0))?;
    if limit == 0 { return Ok(array(vec![])); }
    if cx.arg(0).is_undefined() { return Ok(array(vec![Value::String(s)])); }
    if s.is_empty() { return Ok(array(if sep.is_empty() { vec![] } else { vec![Value::String(s)] })); }
    if sep.is_empty() { return Ok(array((0..s.len().min(limit)).map(|i| Value::String(s.slice(i, i + 1))).collect())); }
    let (mut out, mut at) = (vec![], 0);
    while let Some(i) = s.find(&sep, at) { out.push(Value::String(s.slice(at, i))); if out.len() == limit { return Ok(array(out)); } at = i + sep.len(); }
    out.push(Value::String(s.slice(at, s.len())));
    Ok(array(out))
}
/// `s.match(p)`, `s.search(p)` and `s.matchAll(p)`, where `p` may be text to make a regular expression of.
fn by_pattern(cx: &Call, w: WellKnown, name: &'static str) -> Completion {
    if w == WellKnown::MatchAll && crate::regexp::is_regexp(&cx.arg(0))? && !to_string(&get(&cx.arg(0), "flags")?)?.units().contains(&103) { return throw("TypeError", "String.prototype.matchAll called with a non-global RegExp argument"); }
    if let Some(r) = theirs(cx, w, name, &[])? { return Ok(r); }
    let s = this(cx, name)?;
    let source = if cx.arg(0).is_undefined() { JsString::from("") } else { to_string(&cx.arg(0))? };
    let r = crate::regexp::literal_of(&source, &JsString::from(if w == WellKnown::MatchAll { "g" } else { "" }))?;
    call(&get_key(&r, &w.key())?, &r, vec![Value::String(s)])
}
/// Upper or lower case, half a pair left as it is.
fn cased(s: &JsString, f: fn(&str) -> String) -> Completion {
    let (mut out, mut run) = (Vec::with_capacity(s.len()), String::new());
    for c in char::decode_utf16(s.units().iter().copied()) {
        match c { Ok(c) => run.push(c), Err(e) => { out.extend(f(&run).encode_utf16()); run.clear(); out.push(e.unpaired_surrogate()); } }
    }
    out.extend(f(&run).encode_utf16());
    Ok(Value::String(JsString::from(out)))
}
fn trimmed(cx: &Call, name: &str, a: bool, b: bool) -> Completion { let s = this(cx, name)?; Ok(Value::String(JsString::new(trim(s.units(), a, b)))) }

const PLAIN: &str = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
fn encode(cx: &Call, more: &str) -> Completion {
    let s = to_string(&cx.arg(0))?; let mut out = String::new(); let mut i = 0;
    while i < s.len() {
        let (c, n) = point(&s, i); i += n;
        match char::from_u32(c) {
            None => return throw("URIError", "URI malformed"),
            Some(c) if PLAIN.contains(c) || more.contains(c) => out.push(c),
            Some(c) => for b in c.encode_utf8(&mut [0; 4]).bytes() { out.push_str(&format!("%{b:02X}")); },
        }
    }
    Ok(Value::from(out))
}
fn decode(cx: &Call, keep: &str) -> Completion {
    let s = to_string(&cx.arg(0))?; let u = s.units(); let mut out = Vec::new(); let mut i = 0;
    let bad = || throw("URIError", "URI malformed");
    let hex = |i: usize| if u.get(i) == Some(&37) { u.get(i + 1..i + 3).and_then(|d| digits_of(d, 16)).map(|n| n as u8) } else { None };
    while i < u.len() {
        if u[i] != 37 { out.push(u[i]); i += 1; continue; }
        let Some(b) = hex(i) else { return bad() };
        let n = match b { 0..=0x7F => 1, 0xC2..=0xDF => 2, 0xE0..=0xEF => 3, 0xF0..=0xF4 => 4, _ => return bad() };
        let Some(bytes) = (0..n).map(|k| hex(i + 3 * k)).collect::<Option<Vec<u8>>>() else { return bad() };
        let Some(c) = std::str::from_utf8(&bytes).ok().and_then(|t| t.chars().next()) else { return bad() };
        if n == 1 && keep.contains(c) { out.extend(&u[i..i + 3]); } else { push_point(&mut out, c as u32); }
        i += 3 * n;
    }
    Ok(Value::String(JsString::from(out)))
}
fn escape(cx: &Call) -> Completion {
    let mut out = String::new();
    for &c in to_string(&cx.arg(0))?.units() { match char::from_u32(c as u32) { Some(ch) if PLAIN.contains(ch) || "@*_+-./".contains(ch) => out.push(ch), _ if c < 256 => out.push_str(&format!("%{c:02X}")), _ => out.push_str(&format!("%u{c:04X}")) } }
    Ok(Value::from(out))
}
fn unescape(cx: &Call) -> Completion {
    let s = to_string(&cx.arg(0))?; let u = s.units(); let mut out = Vec::new(); let mut i = 0;
    while i < u.len() {
        let read = |a: usize, b: usize| u.get(a..b).and_then(|d| digits_of(d, 16)).map(|n| n as u16);
        if u[i] == 37 {
            if u.get(i + 1) == Some(&117) { if let Some(c) = read(i + 2, i + 6) { out.push(c); i += 6; continue; } }
            else if let Some(c) = read(i + 1, i + 3) { out.push(c); i += 3; continue; }
        }
        out.push(u[i]); i += 1;
    }
    Ok(Value::String(JsString::from(out)))
}

pub fn install(g: &Object) {
    let c = constructor(g, "String", 1, |cx| {
        let s = if cx.args.is_empty() { JsString::from("") } else if let (Value::Symbol(s), true) = (cx.arg(0), cx.new_target.is_undefined()) { return Ok(Value::from(Key::Symbol(s).text())) } else { to_string(&cx.arg(0))? };
        if cx.new_target.is_undefined() { Ok(Value::String(s)) } else { Ok(Value::Object(Object::new(Kind::String(s), Some(proto_from(&cx.new_target, "String")?)))) }
    });
    methods(&c, &[
        ("fromCharCode", 1, |cx| Ok(Value::String(JsString::from(cx.args.iter().map(|v| to_int32(v).map(|n| n as u16)).collect::<Result<Vec<u16>, _>>()?)))),
        ("fromCodePoint", 1, |cx| { let mut out = vec![]; for v in &cx.args { let n = to_number(v)?; if n.fract() != 0.0 || !(0.0..=1114111.0).contains(&n) { return throw("RangeError", &format!("Invalid code point {}", to_string(v)?.text())); } push_point(&mut out, n as u32); } Ok(Value::String(JsString::from(out))) }),
        ("raw", 1, |cx| { let raw = to_object(&get(&Value::Object(to_object(&cx.arg(0))?), "raw")?)?; let n = crate::array::length(&raw)? as usize; let mut all = vec![]; for i in 0..n { all.push(to_string(&crate::array::item(&raw, i as f64)?)?); if i + 1 < n && i + 1 < cx.args.len() { all.push(to_string(&cx.arg(i + 1))?); } } Ok(crate::concat(&all)) })]);
    methods(&proto("String"), &[
        ("at", 1, |cx| { let s = this(cx, "at")?; let i = to_integer(&cx.arg(0))?; let i = if i < 0.0 { s.len() as f64 + i } else { i }; Ok(unit(&s, i).map_or(Value::Undefined, |c| crate::units(&[c]))) }),
        ("charAt", 1, |cx| { let s = this(cx, "charAt")?; Ok(unit(&s, to_integer(&cx.arg(0))?).map_or(Value::from(""), |c| crate::units(&[c]))) }),
        ("charCodeAt", 1, |cx| { let s = this(cx, "charCodeAt")?; Ok(Value::Number(unit(&s, to_integer(&cx.arg(0))?).map_or(f64::NAN, |c| c as f64))) }),
        ("codePointAt", 1, |cx| { let s = this(cx, "codePointAt")?; let i = to_integer(&cx.arg(0))?; Ok(if unit(&s, i).is_some() { Value::Number(point(&s, i as usize).0 as f64) } else { Value::Undefined }) }),
        ("concat", 1, |cx| { let mut all = vec![this(cx, "concat")?]; for v in &cx.args { all.push(to_string(v)?); } Ok(crate::concat(&all)) }),
        ("endsWith", 1, |cx| { let s = this(cx, "endsWith")?; let f = not_regexp(&cx.arg(0), "endsWith")?; let end = if cx.arg(1).is_undefined() { s.len() } else { place(&cx.arg(1), s.len())? }; Ok(Value::Bool(s.units()[..end].ends_with(f.units()))) }),
        ("startsWith", 1, |cx| { let s = this(cx, "startsWith")?; let f = not_regexp(&cx.arg(0), "startsWith")?; let at = place(&cx.arg(1), s.len())?; Ok(Value::Bool(s.units()[at..].starts_with(f.units()))) }),
        ("includes", 1, |cx| { let s = this(cx, "includes")?; let f = not_regexp(&cx.arg(0), "includes")?; let at = place(&cx.arg(1), s.len())?; Ok(Value::Bool(s.find(&f, at).is_some())) }),
        ("indexOf", 1, |cx| { let s = this(cx, "indexOf")?; let f = to_string(&cx.arg(0))?; let at = place(&cx.arg(1), s.len())?; Ok(Value::Number(s.find(&f, at).map_or(-1.0, |i| i as f64))) }),
        ("lastIndexOf", 1, last_index_of), ("padStart", 1, |cx| pad(cx, true)), ("padEnd", 1, |cx| pad(cx, false)), ("repeat", 1, repeat), ("replace", 2, replace), ("replaceAll", 2, replace_all), ("split", 2, split),
        ("match", 1, |cx| by_pattern(cx, WellKnown::Match, "match")), ("matchAll", 1, |cx| by_pattern(cx, WellKnown::MatchAll, "matchAll")), ("search", 1, |cx| by_pattern(cx, WellKnown::Search, "search")),
        ("slice", 2, |cx| { let s = this(cx, "slice")?; let n = s.len() as f64; let a = relative(&cx.arg(0), n, 0.0)?; cut(&s, a, relative(&cx.arg(1), n, n)?) }),
        ("substr", 2, |cx| { let s = this(cx, "substr")?; let n = s.len() as f64; let a = relative(&cx.arg(0), n, 0.0)?; let len = if cx.arg(1).is_undefined() { n - a } else { to_integer(&cx.arg(1))?.clamp(0.0, n - a) }; cut(&s, a, a + len) }),
        ("substring", 2, |cx| { let s = this(cx, "substring")?; let n = s.len() as f64; let a = to_integer(&cx.arg(0))?.clamp(0.0, n); let b = if cx.arg(1).is_undefined() { n } else { to_integer(&cx.arg(1))?.clamp(0.0, n) }; cut(&s, a.min(b), a.max(b)) }),
        ("trim", 0, |cx| trimmed(cx, "trim", true, true)), ("trimStart", 0, |cx| trimmed(cx, "trimStart", true, false)), ("trimEnd", 0, |cx| trimmed(cx, "trimEnd", false, true)),
        ("toLowerCase", 0, |cx| cased(&this(cx, "toLowerCase")?, str::to_lowercase)), ("toUpperCase", 0, |cx| cased(&this(cx, "toUpperCase")?, str::to_uppercase)),
        ("toString", 0, |cx| own(cx).map(Value::String)), ("valueOf", 0, |cx| own(cx).map(Value::String)),
        ("@@iterator", 0, |cx| { let s = this(cx, "[Symbol.iterator]")?; let at = std::cell::Cell::new(0); Ok(iterator("StringIterator", move || { let i = at.get(); if i >= s.len() { return Ok(None); } let (_, n) = point(&s, i); at.set(i + n); Ok(Some(Value::String(s.slice(i, i + n)))) })) })]);
    let p = proto("String");
    for (old, new) in [("trimLeft", "trimStart"), ("trimRight", "trimEnd")] { p.put_prop(key(old), crate::Prop::hidden(p.raw(&key(new)))); }
    const MARK: &str = "-_.!~*'()"; const RESERVED: &str = ";/?:@&=+$,#";
    methods(g, &[("encodeURIComponent", 1, |cx| encode(cx, MARK)), ("encodeURI", 1, |cx| encode(cx, &format!("{MARK}{RESERVED}"))), ("decodeURIComponent", 1, |cx| decode(cx, "")), ("decodeURI", 1, |cx| decode(cx, RESERVED)), ("escape", 1, escape), ("unescape", 1, unescape)]);
}

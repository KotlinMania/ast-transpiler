//! JSON (ECMA-262, section 25.5). The wording of a syntax error is this crate's own.
use crate::array::{create, item, length};
use crate::object::{Call, Kind, Object, Prop};
use crate::realm::{methods, tagged, throw};
use crate::value::*;
use crate::{array, call, get, get_key, object};

/// What a value was read from, for a reviver. It is told the text of a value that is still the one that was read.
struct Origin { v: Value, text: Option<JsString>, parts: Vec<(Key, Origin)> }
struct Reader<'a> { s: &'a [u16], i: usize, told: bool, last: Vec<Origin>, keys: Vec<Key> }
impl Reader<'_> {
    fn bad<T>(&self) -> Result<T, Value> {
        if self.i >= self.s.len() { return throw("SyntaxError", "Unexpected end of JSON input"); }
        throw("SyntaxError", &format!("Unexpected token '{}' in JSON at position {}", String::from_utf16_lossy(&self.s[self.i..self.i + 1]), self.i))
    }
    fn space(&mut self) { while matches!(self.s.get(self.i), Some(9 | 10 | 13 | 32)) { self.i += 1; } }
    fn word(&mut self, w: &str, v: Value) -> Completion {
        for c in w.encode_utf16() { if self.s.get(self.i) != Some(&c) { return self.bad(); } self.i += 1; }
        Ok(v)
    }
    fn expect(&mut self, c: u8) -> Result<(), Value> { self.space(); if self.s.get(self.i) == Some(&(c as u16)) { self.i += 1; Ok(()) } else { self.bad() } }
    fn value(&mut self) -> Completion {
        self.space();
        if !self.told { return self.one(); }
        let (at, held) = (self.i, self.last.len());
        let v = self.one()?;
        let parts: Vec<Origin> = self.last.drain(held..).collect();
        let keys: Vec<Key> = match &v { Value::Object(_) if v.is_array() => (0..parts.len()).map(Key::index).collect(), Value::Object(_) => self.keys.drain(self.keys.len() - parts.len()..).collect(), _ => vec![] };
        let text = v.as_object().is_none().then(|| JsString::new(&self.s[at..self.i]));
        self.last.push(Origin { v: v.clone(), text, parts: keys.into_iter().zip(parts).collect() });
        Ok(v)
    }
    fn one(&mut self) -> Completion {
        match self.s.get(self.i).map(|&c| c.min(255) as u8) {
            Some(b'{') => {
                self.i += 1; let o = object(); self.space();
                if self.s.get(self.i) == Some(&125) { self.i += 1; return Ok(Value::Object(o)); }
                loop {
                    self.space(); if self.s.get(self.i) != Some(&34) { return self.bad(); }
                    let k = Key::String(self.string()?); self.expect(b':')?; let v = self.value()?; create(&o, &k, v)?; if self.told { self.keys.push(k); }
                    self.space(); if self.s.get(self.i) == Some(&44) { self.i += 1; } else { self.expect(b'}')?; return Ok(Value::Object(o)); }
                }
            }
            Some(b'[') => {
                self.i += 1; let mut all = vec![]; self.space();
                if self.s.get(self.i) == Some(&93) { self.i += 1; return Ok(array(all)); }
                loop { all.push(self.value()?); self.space(); if self.s.get(self.i) == Some(&44) { self.i += 1; } else { self.expect(b']')?; return Ok(array(all)); } }
            }
            Some(b'"') => self.string().map(Value::String),
            Some(b't') => self.word("true", Value::Bool(true)), Some(b'f') => self.word("false", Value::Bool(false)), Some(b'n') => self.word("null", Value::Null),
            Some(b'-' | b'0'..=b'9') => self.number(),
            _ => self.bad(),
        }
    }
    fn digits(&mut self) -> Result<(), Value> { let at = self.i; while matches!(self.s.get(self.i), Some(48..=57)) { self.i += 1; } if self.i == at { self.bad() } else { Ok(()) } }
    fn number(&mut self) -> Completion {
        let at = self.i;
        if self.s[self.i] == 45 { self.i += 1; }
        if self.s.get(self.i) == Some(&48) { self.i += 1; } else { self.digits()?; }
        if self.s.get(self.i) == Some(&46) { self.i += 1; self.digits()?; }
        if matches!(self.s.get(self.i), Some(69 | 101)) { self.i += 1; if matches!(self.s.get(self.i), Some(43 | 45)) { self.i += 1; } self.digits()?; }
        Ok(Value::Number(decimal(&String::from_utf16_lossy(&self.s[at..self.i]))))
    }
    fn string(&mut self) -> Result<JsString, Value> {
        self.i += 1; let mut out = vec![];
        loop {
            match self.s.get(self.i) {
                Some(34) => { self.i += 1; return Ok(JsString::from(out)); }
                Some(92) => {
                    self.i += 1;
                    out.push(match self.s.get(self.i) {
                        Some(&c @ (34 | 92 | 47)) => c, Some(98) => 8, Some(102) => 12, Some(110) => 10, Some(114) => 13, Some(116) => 9,
                        Some(117) => match self.s.get(self.i + 1..self.i + 5).and_then(|d| digits_of(d, 16)) { Some(n) => { self.i += 4; n as u16 } None => return self.bad() },
                        _ => return self.bad(),
                    });
                    self.i += 1;
                }
                Some(&c) if c >= 32 => { out.push(c); self.i += 1; }
                _ => return self.bad(),
            }
        }
    }
}
pub fn parse(s: &JsString) -> Completion { Ok(read(s, false)?.0) }
fn read(s: &JsString, told: bool) -> Result<(Value, Option<Origin>), Value> {
    let mut r = Reader { s: s.units(), i: 0, told, last: vec![], keys: vec![] };
    let v = r.value()?; r.space();
    if r.i < r.s.len() { return r.bad(); }
    Ok((v, r.last.pop()))
}
/// The reviver, from the inside out.
fn revive(holder: &Object, k: &Key, f: &Value, from: Option<&Origin>) -> Completion {
    let v = holder.get(k, &Value::Object(holder.clone()))?;
    let from = from.filter(|r| same_value(&r.v, &v));
    let context = object();
    if let Some(t) = from.and_then(|r| r.text.clone()) { context.add(key("source"), Value::String(t)); }
    if let Value::Object(o) = &v {
        let keys: Vec<Key> = if v.is_array() { (0..length(o)? as usize).map(Key::index).collect() } else { o.own_keys().into_iter().filter(|k| matches!(k, Key::String(_)) && o.shows(k)).collect() };
        for k in keys { let new = revive(o, &k, f, from.and_then(|r| r.parts.iter().rev().find(|(n, _)| *n == k)).map(|(_, r)| r))?; if new.is_undefined() { o.delete(&k); } else { o.define(&k, crate::Desc::plain(new))?; } }
    }
    call(f, &Value::Object(holder.clone()), vec![k.value(), v, Value::Object(context)])
}

struct Writer { out: Vec<u16>, replacer: Value, only: Option<Vec<Key>>, gap: Vec<u16>, indent: Vec<u16>, within: Vec<Object> }
pub fn quote(s: &JsString, out: &mut Vec<u16>) {
    out.push(34);
    let u = s.units();
    for (i, &c) in u.iter().enumerate() {
        let alone = match c { 0xD800..=0xDBFF => !matches!(u.get(i + 1), Some(0xDC00..=0xDFFF)), 0xDC00..=0xDFFF => i == 0 || !matches!(u[i - 1], 0xD800..=0xDBFF), _ => false };
        match c {
            34 | 92 => out.extend([92, c]),
            8 | 9 | 10 | 12 | 13 => out.extend([92, match c { 8 => 98, 9 => 116, 10 => 110, 12 => 102, _ => 114 }]),
            _ if c < 32 || alone => out.extend(format!("\\u{c:04x}").encode_utf16()),
            _ => out.push(c),
        }
    }
    out.push(34);
}
impl Writer {
    fn word(&mut self, w: &str) { self.out.extend(w.encode_utf16()); }
    /// Whether there was anything to write.
    fn value(&mut self, holder: &Value, k: &Key) -> Result<bool, Value> {
        let mut v = get_key(holder, k)?;
        if v.as_object().is_some() { let f = get(&v, "toJSON")?; if f.is_callable() { v = call(&f, &v, vec![k.value()])?; } }
        if !self.replacer.is_undefined() { v = call(&self.replacer.clone(), holder, vec![k.value(), v])?; }
        if let Value::Object(o) = &v { v = match &o.0.kind { Kind::Number(_) => Value::Number(to_number(&v)?), Kind::String(_) => Value::String(to_string(&v)?), Kind::Bool(b) => Value::Bool(*b), _ => v }; }
        match &v {
            Value::Null => self.word("null"), Value::Bool(b) => self.word(if *b { "true" } else { "false" }), Value::String(s) => quote(s, &mut self.out),
            Value::Number(n) => { let t = if n.is_finite() { number_text(*n) } else { "null".into() }; self.word(&t) }
            Value::Object(o) if !v.is_callable() => self.object(&v, o)?,
            _ => return Ok(false),
        }
        Ok(true)
    }
    fn object(&mut self, v: &Value, o: &Object) -> Result<(), Value> {
        if self.within.iter().any(|x| x.same(o)) { return throw("TypeError", "Converting circular structure to JSON"); }
        self.within.push(o.clone());
        let was = self.indent.clone(); self.indent.extend(self.gap.clone());
        let list = v.is_array();
        let (n, keys) = if list { (length(o)? as usize, vec![]) } else { let k = match &self.only { Some(k) => k.clone(), None => o.own_keys().into_iter().filter(|k| matches!(k, Key::String(_)) && o.shows(k)).collect() }; (k.len(), k) };
        self.out.push(if list { 91 } else { 123 });
        let mut any = false;
        for i in 0..n {
            let back = self.out.len();
            if any { self.out.push(44); }
            if !self.gap.is_empty() { self.out.push(10); self.out.extend(self.indent.clone()); }
            if list { if !self.value(v, &Key::index(i))? { self.word("null"); } any = true; continue; }
            let Key::String(name) = &keys[i] else { continue };
            quote(name, &mut self.out); self.out.push(58); if !self.gap.is_empty() { self.out.push(32); }
            if self.value(v, &keys[i])? { any = true; } else { self.out.truncate(back); }
        }
        self.indent = was;
        if any && !self.gap.is_empty() { self.out.push(10); self.out.extend(self.indent.clone()); }
        self.out.push(if list { 93 } else { 125 });
        self.within.pop();
        Ok(())
    }
}
fn stringify(cx: &Call) -> Completion {
    let mut w = Writer { out: vec![], replacer: Value::Undefined, only: None, gap: vec![], indent: vec![], within: vec![] };
    let r = cx.arg(1);
    if r.is_callable() { w.replacer = r; } else if let (Value::Object(o), true) = (&r, r.is_array()) {
        let mut only = vec![];
        for i in 0..length(o)? as u64 {
            let v = item(o, i as f64)?;
            let named = matches!(v, Value::String(_) | Value::Number(_)) || matches!(v.as_object().map(|o| &o.0.kind), Some(Kind::String(_) | Kind::Number(_)));
            if named { let k = Key::String(to_string(&v)?); if !only.contains(&k) { only.push(k); } }
        }
        w.only = Some(only);
    }
    let mut space = cx.arg(2);
    if let Value::Object(o) = &space { space = match o.0.kind { Kind::Number(_) => Value::Number(to_number(&space)?), Kind::String(_) => Value::String(to_string(&space)?), _ => Value::Undefined }; }
    w.gap = match &space { Value::Number(_) => vec![32; to_integer(&space)?.clamp(0.0, 10.0) as usize], Value::String(s) => s.units()[..s.len().min(10)].to_vec(), _ => vec![] };
    let holder = object(); holder.add(Key::String(JsString::from("")), cx.arg(0));
    Ok(if w.value(&Value::Object(holder), &Key::String(JsString::from("")))? { Value::String(JsString::from(w.out)) } else { Value::Undefined })
}
pub fn install(g: &Object) {
    let j = object();
    g.put_prop(key("JSON"), Prop::hidden(Value::Object(j.clone())));
    tagged(&j, "JSON");
    methods(&j, &[("parse", 2, |cx| { let told = cx.arg(1).is_callable(); let (v, from) = read(&to_string(&cx.arg(0))?, told)?; if !told { return Ok(v); } let o = object(); let k = Key::String(JsString::from("")); o.add(k.clone(), v); revive(&o, &k, &cx.arg(1), from.as_ref()) }), ("stringify", 3, stringify)]);
}

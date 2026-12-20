//! A JavaScript value, and the conversions the language defines between its kinds (ECMA-262, section 7).
use crate::object::{Kind, Object};
use crate::realm::{throw, WellKnown};
use std::cell::RefCell;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::rc::Rc;

/// What an expression gives: its value, or the value it threw.
pub type Completion = Result<Value, Value>;

#[derive(Clone)]
pub enum Value {
    Undefined,
    Null,
    Bool(bool),
    Number(f64),
    String(JsString),
    Symbol(Symbol),
    Object(Object),
}

/// A string is a run of UTF-16 units, so half of a surrogate pair is a string too.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct JsString(Rc<[u16]>);

impl JsString {
    pub fn new(units: &[u16]) -> JsString { JsString(Rc::from(units)) }
    pub fn units(&self) -> &[u16] { &self.0 }
    pub fn len(&self) -> usize { self.0.len() }
    pub fn is_empty(&self) -> bool { self.0.is_empty() }
    /// The text, with U+FFFD for half of a pair. For messages and for text that is known to be whole.
    pub fn text(&self) -> String { String::from_utf16_lossy(&self.0) }
    pub fn is(&self, s: &str) -> bool { self.0.iter().copied().eq(s.encode_utf16()) }
    pub fn slice(&self, from: usize, to: usize) -> JsString { JsString::new(&self.0[from..to]) }
    /// The place of `find` at or after `from`.
    pub fn find(&self, find: &JsString, from: usize) -> Option<usize> {
        let (h, n) = (self.units(), find.units());
        if n.is_empty() { return if from <= h.len() { Some(from) } else { None }; }
        (from..(h.len() + 1).saturating_sub(n.len())).find(|&i| &h[i..i + n.len()] == n)
    }
}
/// For a person to read. Half of a character is shown as U+FFFD.
impl std::fmt::Display for JsString { fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { f.write_str(&String::from_utf16_lossy(&self.0)) } }
impl From<&str> for JsString { fn from(s: &str) -> JsString { JsString(s.encode_utf16().collect()) } }
impl From<String> for JsString { fn from(s: String) -> JsString { JsString::from(s.as_str()) } }
impl From<Vec<u16>> for JsString { fn from(s: Vec<u16>) -> JsString { JsString(Rc::from(s)) } }

#[derive(Clone)]
pub struct Symbol(pub Rc<SymbolData>);
pub struct SymbolData { pub description: Option<JsString>, pub registered: bool }
impl PartialEq for Symbol { fn eq(&self, o: &Symbol) -> bool { Rc::ptr_eq(&self.0, &o.0) } }
impl Eq for Symbol {}
impl Hash for Symbol { fn hash<H: Hasher>(&self, h: &mut H) { (Rc::as_ptr(&self.0) as usize).hash(h) } }

/// The name of a property.
#[derive(Clone, PartialEq, Eq, Hash)]
pub enum Key { String(JsString), Symbol(Symbol) }

thread_local! { static NAMES: RefCell<HashMap<&'static str, Key>> = RefCell::new(HashMap::new()); }
/// The key of a name written in the source. Each is made once.
pub fn key(name: &'static str) -> Key {
    NAMES.with(|m| m.borrow_mut().entry(name).or_insert_with(|| Key::String(JsString::from(name))).clone())
}
impl Key {
    pub fn index(i: usize) -> Key { Key::String(JsString::from(i.to_string())) }
    /// The array index this name spells: "0", "17", but not "017" or "-1".
    pub fn as_index(&self) -> Option<usize> {
        let Key::String(s) = self else { return None };
        let u = s.units();
        if u.is_empty() || u.len() > 10 || (u[0] == 48 && u.len() > 1) { return None; }
        let mut n = 0u64;
        for &c in u { if !(48..58).contains(&c) { return None; } n = n * 10 + (c - 48) as u64; }
        if n < 4294967295 { Some(n as usize) } else { None }
    }
    pub fn value(&self) -> Value { match self { Key::String(s) => Value::String(s.clone()), Key::Symbol(s) => Value::Symbol(s.clone()) } }
    pub fn text(&self) -> String {
        match self { Key::String(s) => s.text(), Key::Symbol(s) => format!("Symbol({})", s.0.description.as_ref().map(|d| d.text()).unwrap_or_default()) }
    }
}

impl From<&str> for Value { fn from(s: &str) -> Value { Value::String(JsString::from(s)) } }
impl From<String> for Value { fn from(s: String) -> Value { Value::String(JsString::from(s)) } }
impl From<JsString> for Value { fn from(s: JsString) -> Value { Value::String(s) } }
impl From<f64> for Value { fn from(n: f64) -> Value { Value::Number(n) } }
impl From<usize> for Value { fn from(n: usize) -> Value { Value::Number(n as f64) } }
impl From<bool> for Value { fn from(b: bool) -> Value { Value::Bool(b) } }
impl From<Object> for Value { fn from(o: Object) -> Value { Value::Object(o) } }
impl From<Option<Object>> for Value { fn from(o: Option<Object>) -> Value { o.map_or(Value::Null, Value::Object) } }

impl Value {
    pub fn is_undefined(&self) -> bool { matches!(self, Value::Undefined) }
    pub fn is_nullish(&self) -> bool { matches!(self, Value::Undefined | Value::Null) }
    pub fn as_object(&self) -> Option<&Object> { if let Value::Object(o) = self { Some(o) } else { None } }
    pub fn is_callable(&self) -> bool { self.as_object().is_some_and(|o| matches!(o.0.kind, Kind::Function(_))) }
    pub fn is_constructor(&self) -> bool { self.as_object().is_some_and(|o| matches!(&o.0.kind, Kind::Function(f) if f.constructs())) }
    pub fn is_array(&self) -> bool { self.as_object().is_some_and(|o| matches!(o.0.kind, Kind::Array(_))) }
}

pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Undefined | Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => !(*n == 0.0 || n.is_nan()),
        Value::String(s) => !s.is_empty(),
        Value::Symbol(_) | Value::Object(_) => true,
    }
}
pub fn type_of(v: &Value) -> &'static str {
    match v {
        Value::Undefined => "undefined",
        Value::Null => "object",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Symbol(_) => "symbol",
        Value::Object(_) => if v.is_callable() { "function" } else { "object" },
    }
}

#[derive(Clone, Copy, PartialEq)]
pub enum Hint { Default, Number, String }
pub fn to_primitive(v: &Value, hint: Hint) -> Completion {
    let Value::Object(o) = v else { return Ok(v.clone()) };
    let exotic = o.get(&WellKnown::ToPrimitive.key(), v)?;
    if !exotic.is_nullish() {
        let name = match hint { Hint::Default => "default", Hint::Number => "number", Hint::String => "string" };
        let r = crate::call(&exotic, v, vec![Value::from(name)])?;
        return if r.as_object().is_some() { throw("TypeError", "Cannot convert object to primitive value") } else { Ok(r) };
    }
    ordinary_to_primitive(v, hint)
}
pub fn ordinary_to_primitive(v: &Value, hint: Hint) -> Completion {
    for name in if hint == Hint::String { ["toString", "valueOf"] } else { ["valueOf", "toString"] } {
        let f = crate::get(v, name)?;
        if f.is_callable() {
            let r = crate::call(&f, v, vec![])?;
            if r.as_object().is_none() { return Ok(r); }
        }
    }
    throw("TypeError", "Cannot convert object to primitive value")
}

pub fn is_space(c: u16) -> bool {
    matches!(c, 9..=13 | 32 | 0xA0 | 0x1680 | 0x2000..=0x200A | 0x2028 | 0x2029 | 0x202F | 0x205F | 0x3000 | 0xFEFF)
}
pub fn trim(s: &[u16], start: bool, end: bool) -> &[u16] {
    let a = if start { s.iter().position(|&c| !is_space(c)).unwrap_or(s.len()) } else { 0 };
    let b = if end { s.iter().rposition(|&c| !is_space(c)).map_or(a, |i| i + 1) } else { s.len() };
    &s[a..b.max(a)]
}
/// How many characters at the start of `s` spell a decimal number, as StrDecimalLiteral has it.
pub fn decimal_prefix(s: &str) -> usize {
    let b = s.as_bytes();
    let digits = |mut i: usize| { while i < b.len() && b[i].is_ascii_digit() { i += 1; } i };
    let sign = usize::from(matches!(b.first(), Some(b'+' | b'-')));
    if s[sign..].starts_with("Infinity") { return sign + 8; }
    let whole = digits(sign);
    let mut end = whole;
    if b.get(whole) == Some(&b'.') {
        let frac = digits(whole + 1);
        if whole == sign && frac == whole + 1 { return 0; }
        end = frac;
    } else if whole == sign { return 0; }
    if matches!(b.get(end), Some(b'e' | b'E')) {
        let at = end + 1 + usize::from(matches!(b.get(end + 1), Some(b'+' | b'-')));
        let exp = digits(at);
        if exp > at { end = exp; }
    }
    end
}
pub fn decimal(s: &str) -> f64 {
    match s.trim_start_matches(['+', '-']) { "Infinity" => if s.starts_with('-') { f64::NEG_INFINITY } else { f64::INFINITY }, _ => s.parse().unwrap_or(f64::NAN) }
}
/// The digits `s` in base `radix`, or nothing when one of them is not a digit. Exact for a power of two past 2^53.
pub fn digits_of(s: &[u16], radix: u32) -> Option<f64> {
    if radix == 10 { let t = String::from_utf16_lossy(s); return if !t.is_empty() && t.bytes().all(|b| b.is_ascii_digit()) { Some(decimal(&t)) } else { None }; }
    let mut n = 0.0f64; let mut exact: Vec<u32> = vec![];
    for &c in s { let d = char::from_u32(c as u32)?.to_digit(radix)?; n = n * radix as f64 + d as f64; exact.push(d); }
    if exact.is_empty() { return None; }
    if n < 9007199254740992.0 || !radix.is_power_of_two() { return Some(n); }
    // round once, to even, from the bits themselves
    let w = radix.trailing_zeros();
    let bits: Vec<bool> = exact.iter().flat_map(|d| (0..w).rev().map(move |i| d >> i & 1 == 1)).skip_while(|b| !b).collect();
    let mut m = bits[..53].iter().fold(0u64, |a, &b| a * 2 + b as u64);
    if bits.get(53) == Some(&true) && (m & 1 == 1 || bits[54..].contains(&true)) { m += 1; }
    Some(m as f64 * 2f64.powi(bits.len() as i32 - 53))
}
pub fn string_to_number(s: &JsString) -> f64 {
    let t = trim(s.units(), true, true);
    if t.is_empty() { return 0.0; }
    if t.len() > 2 && t[0] == 48 {
        let radix = match t[1] as u8 as char { 'x' | 'X' => 16, 'o' | 'O' => 8, 'b' | 'B' => 2, _ => 0 };
        if radix != 0 && t[1] < 128 { return digits_of(&t[2..], radix).unwrap_or(f64::NAN); }
    }
    let text = String::from_utf16_lossy(t);
    if decimal_prefix(&text) == text.len() { decimal(&text) } else { f64::NAN }
}

pub fn to_number(v: &Value) -> Result<f64, Value> {
    Ok(match v {
        Value::Undefined => f64::NAN,
        Value::Null => 0.0,
        Value::Bool(b) => *b as u8 as f64,
        Value::Number(n) => *n,
        Value::String(s) => string_to_number(s),
        Value::Symbol(_) => return throw("TypeError", "Cannot convert a Symbol value to a number"),
        Value::Object(_) => return to_number(&to_primitive(v, Hint::Number)?),
    })
}
pub fn number_text(n: f64) -> String { ryu_js::Buffer::new().format(n).to_string() }
pub fn to_string(v: &Value) -> Result<JsString, Value> {
    Ok(match v {
        Value::Undefined => JsString::from("undefined"),
        Value::Null => JsString::from("null"),
        Value::Bool(b) => JsString::from(if *b { "true" } else { "false" }),
        Value::Number(n) => JsString::from(number_text(*n)),
        Value::String(s) => s.clone(),
        Value::Symbol(_) => return throw("TypeError", "Cannot convert a Symbol value to a string"),
        Value::Object(_) => return to_string(&to_primitive(v, Hint::String)?),
    })
}
pub fn to_key(v: &Value) -> Result<Key, Value> {
    Ok(match to_primitive(v, Hint::String)? { Value::Symbol(s) => Key::Symbol(s), p => Key::String(to_string(&p)?) })
}
pub fn to_object(v: &Value) -> Result<Object, Value> {
    let (kind, proto) = match v {
        Value::Object(o) => return Ok(o.clone()),
        Value::Undefined | Value::Null => return throw("TypeError", "Cannot convert undefined or null to object"),
        Value::Bool(b) => (Kind::Bool(*b), "Boolean"),
        Value::Number(n) => (Kind::Number(*n), "Number"),
        Value::String(s) => (Kind::String(s.clone()), "String"),
        Value::Symbol(s) => (Kind::Symbol(s.clone()), "Symbol"),
    };
    Ok(Object::new(kind, Some(crate::realm::proto(proto))))
}
/// ToIntegerOrInfinity.
pub fn to_integer(v: &Value) -> Result<f64, Value> { let n = to_number(v)?; Ok(if n.is_nan() { 0.0 } else { n.trunc() + 0.0 }) }
pub fn to_length(v: &Value) -> Result<f64, Value> { Ok(to_integer(v)?.clamp(0.0, 9007199254740991.0)) }
pub fn wrap32(n: f64) -> i32 { if n.is_finite() { ((n.trunc() % 4294967296.0) as i64) as i32 } else { 0 } }
pub fn to_int32(v: &Value) -> Result<i32, Value> { Ok(wrap32(to_number(v)?)) }
/// A place in a list of `len`: from the end when negative, and never outside.
pub fn relative(v: &Value, len: f64, missing: f64) -> Result<f64, Value> {
    if v.is_undefined() { return Ok(missing); }
    let n = to_integer(v)?;
    Ok(if n < 0.0 { (len + n).max(0.0) } else { n.min(len) })
}

pub fn strict_equals(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Undefined, Value::Undefined) | (Value::Null, Value::Null) => true,
        (Value::Bool(a), Value::Bool(b)) => a == b,
        (Value::Number(a), Value::Number(b)) => a == b,
        (Value::String(a), Value::String(b)) => a == b,
        (Value::Symbol(a), Value::Symbol(b)) => a == b,
        (Value::Object(a), Value::Object(b)) => a.same(b),
        _ => false,
    }
}
/// Object.is.
pub fn same_value(a: &Value, b: &Value) -> bool {
    if let (Value::Number(a), Value::Number(b)) = (a, b) { return (a.is_nan() && b.is_nan()) || (a == b && a.is_sign_negative() == b.is_sign_negative()); }
    strict_equals(a, b)
}
/// The equality of Map, Set and Array.prototype.includes.
pub fn same_value_zero(a: &Value, b: &Value) -> bool {
    if let (Value::Number(a), Value::Number(b)) = (a, b) { if a.is_nan() && b.is_nan() { return true; } }
    strict_equals(a, b)
}
/// `a == b`.
pub fn equals(a: &Value, b: &Value) -> Result<bool, Value> {
    use Value::*;
    Ok(match (a, b) {
        (Undefined | Null, Undefined | Null) => true,
        (Undefined | Null, _) | (_, Undefined | Null) => false,
        (Object(_), Object(_)) | (Number(_), Number(_)) | (String(_), String(_)) | (Bool(_), Bool(_)) | (Symbol(_), Symbol(_)) => strict_equals(a, b),
        (Object(_), _) => return equals(&to_primitive(a, Hint::Default)?, b),
        (_, Object(_)) => return equals(a, &to_primitive(b, Hint::Default)?),
        (Symbol(_), _) | (_, Symbol(_)) => false,
        _ => to_number(a)? == to_number(b)?,
    })
}

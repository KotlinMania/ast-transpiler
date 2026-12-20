//! What JavaScript's untyped values need in Rust: the values, the operators on them, and the objects of the language
//! that the translated packages reach. `run-js.ts` prints code that calls this crate and nothing else.
//!
//! It is not a JavaScript engine. It reads no source text, and it has no `eval`. What JavaScript has and this crate
//! does not stops the program and says its name (`realm::missing`); it never reads as `undefined`.
#![allow(clippy::mutable_key_type)]
mod array;
mod bytes;
mod collections;
mod error;
mod function;
mod json;
mod math;
mod names;
mod number;
pub mod object;
mod object_builtins;
pub mod date;
pub mod realm;
mod regexp;
mod string;
mod symbol;
pub mod value;

pub use object::{Call, Desc, Form, Object, Prop, Var};
pub use realm::{global, throw};
pub use value::*;

use object::{Elements, Kind};
use realm::{proto, WellKnown};
use std::cell::{Cell, RefCell};
use std::rc::Rc;

/// How a block inside a closure ends, when it is not by throwing.
pub enum Flow { Next, Return(Value), Break(usize), Continue(usize) }

// ---- making values ---------------------------------------------------------------------------------------------------

pub fn string(s: &str) -> Value { Value::from(s) }
/// A string that holds half of a surrogate pair.
pub fn units(u: &[u16]) -> Value { Value::String(JsString::new(u)) }
pub fn array(items: Vec<Value>) -> Value { holes(items.into_iter().map(Some).collect()) }
/// An array in which some places are empty.
pub fn holes(items: Vec<Option<Value>>) -> Value {
    Value::Object(Object::new(Kind::Array(RefCell::new(Elements { items, ..Elements::default() })), Some(proto("Array"))))
}
pub fn object() -> Object { Object::ordinary() }
pub fn function(form: Form, name: &str, length: usize, body: impl Fn(&Call) -> Completion + 'static) -> Value {
    Value::Object(Object::function(form, &JsString::from(name), length, Rc::new(body)))
}
/// The function with its source text.
pub fn with_text(f: Value, text: &'static str) -> Value { if let Some(Kind::Function(data)) = f.as_object().map(|o| &o.0.kind) { data.text.set(Some(text)); } f }
/// A function whose name is worked out while the program runs: `{ [key]: function () {} }`.
pub fn function_named(form: Form, name: &Key, length: usize, body: impl Fn(&Call) -> Completion + 'static) -> Value {
    Value::Object(Object::function(form, &name_of(name, ""), length, Rc::new(body)))
}
/// The name of `get [k]() {}`.
pub fn called(before: &str, k: &Key) -> Key { Key::String(name_of(k, before)) }
pub(crate) fn name_of(k: &Key, before: &str) -> JsString {
    let t = match k { Key::String(s) => s.clone(), Key::Symbol(s) => s.0.description.as_ref().map_or(JsString::from(""), |d| JsString::from(format!("[{}]", d.text()))) };
    if before.is_empty() { t } else { let mut u: Vec<u16> = format!("{before} ").encode_utf16().collect(); u.extend(t.units()); JsString::from(u) }
}
pub fn regexp(source: &str, flags: &str) -> Completion { regexp::literal_of(&JsString::from(source), &JsString::from(flags)) }

impl Object {
    /// A property of an object literal.
    pub fn with(self, name: &'static str, v: Value) -> Object { self.put_prop(value::key(name), Prop::plain(v)); self }
    pub fn add(&self, k: Key, v: Value) { self.put_prop(k, Prop::plain(v)); }
    /// `{ get name() {}, set name(v) {} }`, and the same in a class, where they are not enumerable.
    pub fn accessor(&self, k: Key, get: Option<Value>, set: Option<Value>, enumerable: bool) {
        let _ = self.define(&k, Desc { get, set, enumerable: Some(enumerable), configurable: Some(true), ..Desc::default() });
    }
    /// `{ ...from }`.
    pub fn spread(&self, from: &Value) -> Result<(), Value> { copy(self, from, &[]) }
}
fn copy(to: &Object, from: &Value, without: &[Key]) -> Result<(), Value> {
    if from.is_nullish() { return Ok(()); }
    let o = to_object(from)?;
    for k in o.own_keys() {
        if !without.contains(&k) && o.shows(&k) { let v = o.get(&k, from)?; to.add(k, v); }
    }
    Ok(())
}
/// `const { a, ...others } = from`.
pub fn others(from: &Value, without: &[Key]) -> Completion { let o = object(); copy(&o, from, without)?; Ok(Value::Object(o)) }

// ---- properties ------------------------------------------------------------------------------------------------------

fn nothing<T>(v: &Value, k: &Key, what: &str) -> Result<T, Value> {
    throw("TypeError", &format!("Cannot {what} properties of {} ({} '{}')", if matches!(v, Value::Null) { "null" } else { "undefined" }, if what == "read" { "reading" } else { "setting" }, k.text()))
}
/// A key for a message. An object is not asked for its text: there is nothing to look the key up in.
fn shown_key(k: &Value) -> Key { if matches!(k, Value::Object(_)) { key("[object Object]") } else { to_key(k).unwrap_or(key("")) } }
pub fn get_key(v: &Value, k: &Key) -> Completion {
    match v {
        Value::Object(o) => o.get(k, v),
        Value::Undefined | Value::Null => nothing(v, k, "read"),
        Value::String(s) => {
            if let Some(i) = k.as_index() { if i < s.len() { return Ok(Value::String(s.slice(i, i + 1))); } }
            if *k == key("length") { return Ok(Value::from(s.len())); }
            proto("String").get(k, v)
        }
        Value::Number(_) => proto("Number").get(k, v),
        Value::Bool(_) => proto("Boolean").get(k, v),
        Value::Symbol(_) => proto("Symbol").get(k, v),
    }
}
/// `v.name`.
pub fn get(v: &Value, name: &'static str) -> Completion { get_key(v, &key(name)) }
/// `v[k]`.
pub fn get_at(v: &Value, k: &Value) -> Completion {
    if let (Value::Object(o), Value::Number(n)) = (v, k) {
        if let (Kind::Array(e), true) = (&o.0.kind, *n >= 0.0 && n.fract() == 0.0) { if let Some(Some(v)) = e.borrow().items.get(*n as usize) { return Ok(v.clone()); } }
    }
    if v.is_nullish() { return nothing(v, &shown_key(k), "read"); }
    get_key(v, &to_key(k)?)
}
/// `v[k] = value` in code that is strict: a write that is not taken throws.
pub fn put_key(v: &Value, k: &Key, value: Value, strict: bool) -> Result<(), Value> {
    let taken = match v {
        Value::Object(o) => o.set(k, value, v)?,
        Value::Undefined | Value::Null => return nothing(v, k, "set"),
        _ => to_object(v)?.set(k, value, v)?,
    };
    if taken || !strict { return Ok(()); }
    if !matches!(v, Value::Object(_)) { return throw("TypeError", &format!("Cannot create property '{}' on {} '{}'", k.text(), type_of(v), to_string(v)?.text())); }
    let o = to_object(v)?;
    match o.own(k) {
        None if !o.has(k) => throw("TypeError", &format!("Cannot add property {}, object is not extensible", k.text())),
        Some(Prop::Accessor { .. }) | None if !matches!(o.own(k), Some(Prop::Data { .. })) => throw("TypeError", &format!("Cannot set property {} of {} which has only a getter", k.text(), shown(v))),
        _ => throw("TypeError", &format!("Cannot assign to read only property '{}' of {} '{}'", k.text(), type_of(v), shown(v))),
    }
}
pub fn put(v: &Value, name: &'static str, value: Value) -> Result<(), Value> { put_key(v, &key(name), value, true) }
pub fn put_sloppy(v: &Value, name: &'static str, value: Value) -> Result<(), Value> { put_key(v, &key(name), value, false) }
pub fn put_at(v: &Value, k: &Value, value: Value) -> Result<(), Value> { at_key(v, k)?; put_key(v, &to_key(k)?, value, true) }
pub fn put_at_sloppy(v: &Value, k: &Value, value: Value) -> Result<(), Value> { at_key(v, k)?; put_key(v, &to_key(k)?, value, false) }
fn at_key(v: &Value, k: &Value) -> Result<(), Value> { if v.is_nullish() { nothing(v, &shown_key(k), "set") } else { Ok(()) } }
/// `delete v[k]`, where `v` is looked at before `k` becomes a name.
pub fn delete_at(v: &Value, k: &Value, strict: bool) -> Completion { if v.is_nullish() { return throw("TypeError", "Cannot convert undefined or null to object"); } delete(v, &to_key(k)?, strict) }
/// `delete v[k]`.
pub fn delete(v: &Value, k: &Key, strict: bool) -> Completion {
    if v.is_nullish() { return throw("TypeError", "Cannot convert undefined or null to object"); }
    let gone = to_object(v)?.delete(k);
    if !gone && strict { return throw("TypeError", &format!("Cannot delete property '{}' of {}", k.text(), shown(v))); }
    Ok(Value::Bool(gone))
}
/// `k in v`.
pub fn has(k: &Value, v: &Value) -> Result<bool, Value> {
    match v { Value::Object(o) => Ok(o.has(&to_key(k)?)), _ => throw("TypeError", &format!("Cannot use 'in' operator to search for '{}' in {}", to_key(k)?.text(), shown(v))) }
}
/// An object as V8 shows it in a message, which calls none of the program's code: a function by its text, an object that
/// keeps `Object.prototype.toString` by its constructor, and any other by its kind.
fn shown_object(o: &Object) -> String {
    if let Kind::Function(f) = &o.0.kind { return f.text.get().map_or_else(|| if f.is_native() { format!("function {}() {{ [native code] }}", f.name().text()) } else { "function".into() }, String::from); }
    let held = |k: Key| { let mut at = Some(o.clone()); while let Some(x) = at { if x.has_raw(&k) { return x.raw(&k); } at = x.proto(); } Value::Undefined };
    if strict_equals(&held(key("toString")), &proto("Object").raw(&key("toString"))) {
        if let Some(Kind::Function(f)) = held(key("constructor")).as_object().map(|c| &c.0.kind) { if f.name().len() > 0 { return format!("#<{}>", f.name().text()); } }
    }
    let kind = match &o.0.kind { Kind::Array(_) => "Array", Kind::Arguments(_) => "Arguments", Kind::Error => "Error", Kind::Date(_) => "Date", Kind::Bool(_) => "Boolean", Kind::Number(_) => "Number", Kind::String(_) => "String", Kind::RegExp(_) => "RegExp", _ => "Object" };
    format!("[object {}]", if let Value::String(s) = held(WellKnown::ToStringTag.key()) { s.text() } else { kind.into() })
}
/// A value as an error message shows it.
pub fn shown(v: &Value) -> String {
    match v {
        Value::String(s) => format!("\"{}\"", s.text()),
        Value::Symbol(s) => Key::Symbol(s.clone()).text(),
        Value::Object(o) => shown_object(o),
        _ => to_string(v).map(|s| s.text()).unwrap_or_default(),
    }
}

// ---- calls -----------------------------------------------------------------------------------------------------------

thread_local! { static DEPTH: Cell<usize> = const { Cell::new(0) }; }
fn run(f: &Object, call: Call) -> Completion {
    let Kind::Function(data) = &f.0.kind else { unreachable!("only a function is run") };
    // JavaScript throws when the stack is full; Rust would end the program
    if DEPTH.with(|d| d.replace(d.get() + 1)) > 1500 { DEPTH.with(|d| d.set(d.get() - 1)); return throw("RangeError", "Maximum call stack size exceeded"); }
    let r = (data.body)(&call);
    DEPTH.with(|d| d.set(d.get() - 1));
    r
}
pub fn call(f: &Value, this: &Value, args: Vec<Value>) -> Completion {
    let Value::Object(o) = f else { return throw("TypeError", &format!("{} is not a function", shown(f))) };
    match &o.0.kind {
        Kind::Function(data) if data.is_class() => throw("TypeError", &format!("Class constructor {} cannot be invoked without 'new'", data.name().text())),
        Kind::Function(_) => run(o, Call { this: this.clone(), args, new_target: Value::Undefined, callee: o.clone() }),
        _ => throw("TypeError", &format!("{} is not a function", shown(f))),
    }
}
/// `f(args)`, where the program writes `said` for `f`.
pub fn call_it(said: &str, f: &Value, args: Vec<Value>) -> Completion { call_on(said, f, &Value::Undefined, args) }
pub fn call_on(said: &str, f: &Value, this: &Value, args: Vec<Value>) -> Completion {
    if !f.is_callable() { return throw("TypeError", &format!("{said} is not a function")); }
    call(f, this, args)
}
/// `v.name(args)`, where `said` is what the program writes, and the name is its last part.
pub fn method(v: &Value, said: &'static str, args: Vec<Value>) -> Completion { call_on(said, &get(v, said.rsplit('.').next().unwrap_or(said))?, v, args) }
/// `v[k](args)`.
pub fn method_at(v: &Value, k: &Value, said: &str, args: Vec<Value>) -> Completion { call_on(said, &get_at(v, k)?, v, args) }
/// `new f(args)`, where the program writes `said` for `f`.
pub fn make(said: &str, f: &Value, args: Vec<Value>) -> Completion {
    if !f.is_constructor() { return throw("TypeError", &format!("{said} is not a constructor")); }
    construct(f, args)
}
pub fn construct(f: &Value, args: Vec<Value>) -> Completion { construct_as(f, args, f) }
pub fn construct_as(f: &Value, args: Vec<Value>, new_target: &Value) -> Completion {
    if !f.is_constructor() { return throw("TypeError", &format!("{} is not a constructor", shown(f))); }
    let Value::Object(o) = f else { unreachable!("a constructor is an object") };
    let Kind::Function(data) = &o.0.kind else { unreachable!("a constructor is a function") };
    let new_target = if strict_equals(f, new_target) { data.bound.clone().map_or(new_target.clone(), Value::Object) } else { new_target.clone() };
    if data.is_native() { return run(o, Call { this: Value::Undefined, args, new_target, callee: o.clone() }); }
    let this = Value::Object(Object::new(Kind::Ordinary, Some(proto_from(&new_target, "Object")?)));
    let r = run(o, Call { this: this.clone(), args, new_target, callee: o.clone() })?;
    Ok(if r.as_object().is_some() { r } else { this })
}
/// The object that what `new_target` makes inherits from.
pub(crate) fn proto_from(new_target: &Value, otherwise: &'static str) -> Result<Object, Value> {
    if new_target.is_undefined() { return Ok(proto(otherwise)); }
    Ok(match get(new_target, "prototype")? { Value::Object(o) => o, _ => proto(otherwise) })
}
pub fn instance_of(v: &Value, f: &Value) -> Result<bool, Value> {
    if f.as_object().is_none() { return throw("TypeError", "Right-hand side of 'instanceof' is not an object"); }
    let own = get_key(f, &WellKnown::HasInstance.key())?;
    if !own.is_nullish() { return Ok(truthy(&call(&own, f, vec![v.clone()])?)); }
    if !f.is_callable() { return throw("TypeError", "Right-hand side of 'instanceof' is not callable"); }
    ordinary_instance(f, v)
}
pub(crate) fn ordinary_instance(f: &Value, v: &Value) -> Result<bool, Value> {
    let Value::Object(fo) = f else { return Ok(false) };
    let Kind::Function(data) = &fo.0.kind else { return Ok(false) };
    if let Some(target) = &data.bound { return instance_of(v, &Value::Object(target.clone())); }
    let Value::Object(o) = v else { return Ok(false) };
    let Value::Object(p) = get(f, "prototype")? else { return throw("TypeError", "Function has non-object prototype in instanceof check") };
    let mut at = o.proto();
    while let Some(x) = at { if x.same(&p) { return Ok(true); } at = x.proto(); }
    Ok(false)
}

// ---- operators -------------------------------------------------------------------------------------------------------

pub fn add(a: &Value, b: &Value) -> Completion {
    if let (Value::Number(a), Value::Number(b)) = (a, b) { return Ok(Value::Number(a + b)); }
    let (a, b) = (to_primitive(a, Hint::Default)?, to_primitive(b, Hint::Default)?);
    if matches!(a, Value::String(_)) || matches!(b, Value::String(_)) { let a = to_string(&a)?; return Ok(concat(&[a, to_string(&b)?])); }
    let a = to_number(&a)?;
    Ok(Value::Number(a + to_number(&b)?))
}
pub fn concat(parts: &[JsString]) -> Value { Value::String(JsString::from(parts.iter().flat_map(|p| p.units().iter().copied()).collect::<Vec<u16>>())) }
fn both(a: &Value, b: &Value) -> Result<(f64, f64), Value> { let a = to_number(a)?; Ok((a, to_number(b)?)) }
pub fn sub(a: &Value, b: &Value) -> Completion { let (a, b) = both(a, b)?; Ok(Value::Number(a - b)) }
pub fn mul(a: &Value, b: &Value) -> Completion { let (a, b) = both(a, b)?; Ok(Value::Number(a * b)) }
pub fn div(a: &Value, b: &Value) -> Completion { let (a, b) = both(a, b)?; Ok(Value::Number(a / b)) }
pub fn rem(a: &Value, b: &Value) -> Completion { let (a, b) = both(a, b)?; Ok(Value::Number(a % b)) }
pub fn pow(a: &Value, b: &Value) -> Completion { let (a, b) = both(a, b)?; Ok(Value::Number(math::pow(a, b))) }
fn ints(a: &Value, b: &Value) -> Result<(i32, i32), Value> { let a = to_int32(a)?; Ok((a, to_int32(b)?)) }
pub fn bit_and(a: &Value, b: &Value) -> Completion { let (a, b) = ints(a, b)?; Ok(Value::Number((a & b) as f64)) }
pub fn bit_or(a: &Value, b: &Value) -> Completion { let (a, b) = ints(a, b)?; Ok(Value::Number((a | b) as f64)) }
pub fn bit_xor(a: &Value, b: &Value) -> Completion { let (a, b) = ints(a, b)?; Ok(Value::Number((a ^ b) as f64)) }
pub fn shl(a: &Value, b: &Value) -> Completion { let (a, b) = ints(a, b)?; Ok(Value::Number(a.wrapping_shl(b as u32 & 31) as f64)) }
pub fn shr(a: &Value, b: &Value) -> Completion { let (a, b) = ints(a, b)?; Ok(Value::Number((a >> (b as u32 & 31)) as f64)) }
pub fn ushr(a: &Value, b: &Value) -> Completion { let (a, b) = ints(a, b)?; Ok(Value::Number((a as u32 >> (b as u32 & 31)) as f64)) }
pub fn neg(a: &Value) -> Completion { Ok(Value::Number(-to_number(a)?)) }
pub fn plus(a: &Value) -> Completion { Ok(Value::Number(to_number(a)?)) }
pub fn bit_not(a: &Value) -> Completion { Ok(Value::Number(!to_int32(a)? as f64)) }
/// `a < b`, or nothing when one of them is not a number. `a` is always worked out first.
fn compare(a: &Value, b: &Value) -> Result<Option<std::cmp::Ordering>, Value> {
    let (a, b) = (to_primitive(a, Hint::Number)?, to_primitive(b, Hint::Number)?);
    if let (Value::String(a), Value::String(b)) = (&a, &b) { return Ok(Some(a.cmp(b))); }
    let (a, b) = both(&a, &b)?;
    Ok(a.partial_cmp(&b))
}
pub fn less(a: &Value, b: &Value) -> Result<bool, Value> { Ok(compare(a, b)?.is_some_and(|o| o.is_lt())) }
pub fn less_equal(a: &Value, b: &Value) -> Result<bool, Value> { Ok(compare(a, b)?.is_some_and(|o| o.is_le())) }
pub fn greater(a: &Value, b: &Value) -> Result<bool, Value> { Ok(compare(a, b)?.is_some_and(|o| o.is_gt())) }
pub fn greater_equal(a: &Value, b: &Value) -> Result<bool, Value> { Ok(compare(a, b)?.is_some_and(|o| o.is_ge())) }

// ---- walking ---------------------------------------------------------------------------------------------------------

/// An iterator under way.
pub struct Steps { iterator: Value, next: Value, done: bool }
pub fn iterate(v: &Value) -> Result<Steps, Value> {
    let f = get_key(v, &WellKnown::Iterator.key())?;
    if !f.is_callable() { return throw("TypeError", &format!("{} is not iterable", shown(v))); }
    let iterator = call(&f, v, vec![])?;
    if iterator.as_object().is_none() { return throw("TypeError", "Result of the Symbol.iterator method is not an object"); }
    let next = get(&iterator, "next")?;
    Ok(Steps { iterator, next, done: false })
}
impl Steps {
    pub fn step(&mut self) -> Result<Option<Value>, Value> {
        if self.done { return Ok(None); }
        self.done = true;
        let r = call(&self.next, &self.iterator, vec![])?;
        if r.as_object().is_none() { return throw("TypeError", &format!("Iterator result {} is not an object", shown(&r))); }
        if truthy(&get(&r, "done")?) { return Ok(None); }
        let v = get(&r, "value")?;
        self.done = false;
        Ok(Some(v))
    }
    /// The next value of `const [a, b] = v`: `undefined` once there are no more.
    pub fn take(&mut self) -> Completion { Ok(self.step()?.unwrap_or(Value::Undefined)) }
    /// The rest of them, for `const [a, ...b] = v`.
    pub fn rest(&mut self) -> Completion { let mut all = vec![]; while let Some(v) = self.step()? { all.push(v); } Ok(array(all)) }
    pub fn close(&mut self) -> Result<(), Value> {
        if std::mem::replace(&mut self.done, true) { return Ok(()); }
        let f = get(&self.iterator, "return")?;
        if f.is_nullish() { return Ok(()); }
        if call(&f, &self.iterator, vec![])?.as_object().is_none() { return throw("TypeError", "iterator.return() did not return an object"); }
        Ok(())
    }
    /// Use the iterator and close it, as a destructuring pattern does, also when something in between throws.
    pub fn with<T>(mut self, f: impl FnOnce(&mut Steps) -> Result<T, Value>) -> Result<T, Value> {
        match f(&mut self) { Ok(v) => { self.close()?; Ok(v) } Err(e) => { let _ = self.close(); Err(e) } }
    }
}
/// `for (const x of v)`.
pub fn for_of(v: &Value, mut body: impl FnMut(Value) -> Result<Flow, Value>) -> Result<Flow, Value> {
    let mut steps = iterate(v)?;
    while let Some(x) = steps.step()? {
        match body(x) {
            Ok(Flow::Next) => {}
            Ok(flow) => { steps.close()?; return Ok(flow); }
            Err(e) => { let _ = steps.close(); return Err(e); }
        }
    }
    Ok(Flow::Next)
}
/// `...v` in a call or an array.
pub fn spread(v: &Value) -> Result<Vec<Value>, Value> { let mut steps = iterate(v)?; let mut all = vec![]; while let Some(x) = steps.step()? { all.push(x); } Ok(all) }

/// The names `for (const k in v)` goes through. One deleted on the way is passed over.
pub struct Names { left: std::vec::IntoIter<(Object, Key)> }
pub fn for_in(v: &Value) -> Result<Names, Value> {
    let (mut all, mut seen) = (vec![], std::collections::HashSet::new());
    let mut at = if v.is_nullish() { None } else { Some(to_object(v)?) };
    while let Some(o) = at {
        for k in o.own_keys() { if matches!(k, Key::String(_)) { let shown = o.shows(&k); if seen.insert(k.clone()) && shown { all.push((o.clone(), k)); } } }
        at = o.proto();
    }
    Ok(Names { left: all.into_iter() })
}
impl Iterator for Names {
    type Item = Value;
    fn next(&mut self) -> Option<Value> { self.left.by_ref().find(|(o, k)| o.own(k).is_some()).map(|(_, k)| k.value()) }
}

// ---- names that no code declares --------------------------------------------------------------------------------------

pub fn global_get(name: &'static str) -> Completion {
    let Value::Object(g) = global() else { unreachable!("the global object") };
    if !g.has(&key(name)) { if realm::gone(name) { realm::missing(name) } return throw("ReferenceError", &format!("{name} is not defined")); }
    g.at(name)
}
pub fn global_type(name: &'static str) -> Result<&'static str, Value> { Ok(type_of(&get(&global(), name)?)) }
/// `name = v` for a name that no code declares.
pub fn global_put(name: &'static str, v: Value, strict: bool) -> Result<(), Value> {
    let g = global();
    if strict && !g.as_object().is_some_and(|o| o.has(&key(name))) { return throw("ReferenceError", &format!("{name} is not defined")); }
    put_key(&g, &key(name), v, strict)
}

// ---- modules ---------------------------------------------------------------------------------------------------------

/// A CommonJS module: run once, when something first asks for it.
pub struct Module(RefCell<Option<Value>>);
impl Module {
    #[allow(clippy::new_without_default)]
    pub const fn new() -> Module { Module(RefCell::new(None)) }
    pub fn load(&self, id: &'static str, body: fn(&Value, &Value) -> Result<(), Value>) -> Completion {
        global(); // the language's own objects are there before any code runs
        let had = self.0.borrow().clone();
        if let Some(m) = had { return get(&m, "exports"); }
        let exports = Value::Object(object());
        let module = Value::Object(object().with("id", Value::from(id)).with("exports", exports.clone()));
        *self.0.borrow_mut() = Some(module.clone());
        if let Err(e) = body(&module, &exports) { *self.0.borrow_mut() = None; return Err(e); }
        get(&module, "exports")
    }
}
/// `require` of a JSON file.
pub fn json(text: &str) -> Completion { json::parse(&JsString::from(text)) }

// ---- what the printed code asks for -----------------------------------------------------------------------------------

pub fn num(n: f64) -> Value { Value::Number(n) }
/// `v + by` for `++` and `--`.
pub fn step(v: &Value, by: f64) -> Completion { Ok(Value::Number(to_number(v)? + by)) }
/// `const {} = v` throws when there is nothing to take apart.
pub fn object_needed(v: &Value) -> Result<(), Value> {
    if v.is_nullish() { return throw("TypeError", &format!("Cannot destructure '{}' as it is {}", shown(v), shown(v))); }
    Ok(())
}
/// A method of a class, which is not listed.
pub fn define_method(on: &Value, k: Key, f: Value) -> Result<(), Value> { free(on, &k)?; if let Value::Object(o) = on { o.put_prop(k, Prop::hidden(f)); } Ok(()) }
pub fn define_accessor(on: &Value, k: Key, get: Option<Value>, set: Option<Value>) -> Result<(), Value> { free(on, &k)?; if let Value::Object(o) = on { o.accessor(k, get, set, false); } Ok(()) }
/// A class keeps its own `prototype`.
fn free(on: &Value, k: &Key) -> Result<(), Value> {
    match on.as_object().and_then(|o| o.own(k)) { Some(Prop::Data { configurable: false, .. } | Prop::Accessor { configurable: false, .. }) => throw("TypeError", &format!("Cannot redefine property: {}", k.text())), _ => Ok(()) }
}
/// `v[k] += x` reads `v` before it makes a name of `k`.
pub fn object_of(v: &Value, k: &Value) -> Result<(), Value> { if v.is_nullish() { nothing(v, &shown_key(k), "read") } else { Ok(()) } }

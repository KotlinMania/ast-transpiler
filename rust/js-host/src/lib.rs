//! What a JavaScript package asks of the host it runs in: `require('crypto')`, `Buffer`, `URL`. None of it is Node's.
//! Each answer comes from a library that KotlinMania has a port of, and this crate only joins the name to the library:
//!
//! | asked for | answered by |
//! |---|---|
//! | `crypto` | `ring`; `aes-gcm` for AES in GCM mode; `pem` and `untrusted` read the keys, `constant_time_eq` compares |
//! | `Buffer` | the bytes of `js-value`, with `base64` |
//! | `URL` | `url` |
//! | `path`, `process` | `std` |
//!
//! `util.inherits`, `util.format` and the hexadecimal text of bytes have no library behind them and are written here.
//! Every other name that Node has stops the program and is named, as in `js-value`.
pub mod buffer;
mod cipher;
pub mod crypto;
mod key;
mod names;
pub mod path;
pub mod process;
pub mod stream;
pub mod url;
pub mod util;

use js_value as js;
use js::object::Kind;
use js::value::{key, number_text, Value};
use js::{realm, Call, Completion, Form, Object, Prop};
use std::cell::{Cell, RefCell};
use std::collections::HashMap;

thread_local! {
    static MODULES: RefCell<HashMap<&'static str, Value>> = RefCell::new(HashMap::new());
    static INSTALLED: Cell<bool> = const { Cell::new(false) };
}

/// The object of a module, made the first time it is asked for.
pub(crate) fn once(name: &'static str, make: fn() -> Object) -> Value {
    if let Some(v) = MODULES.with(|m| m.borrow().get(name).cloned()) { return v; }
    let v = Value::Object(make());
    MODULES.with(|m| m.borrow_mut().entry(name).or_insert(v).clone())
}
/// Put in the names of `path` that are not answered, each of which stops the program.
pub(crate) fn fill(on: &Object, path: &str) { if let Some((_, names)) = names::NAMES.iter().find(|(p, _)| *p == path) { realm::fill(on, names); } }

/// Put `Buffer`, `URL` and `process` into the global object, where nothing is in their place yet. A program that uses one
/// of them calls this before anything else.
pub fn install() {
    if INSTALLED.with(|i| i.replace(true)) { return; }
    let Value::Object(g) = js::global() else { return };
    for (name, get) in [("Buffer", buffer::class as fn() -> Value), ("URL", url::class), ("process", process::object)] {
        if g.lacks(&key(name)) { g.put_prop(key(name), Prop::hidden(get())); }
    }
}

pub(crate) fn native(name: &str, length: usize, f: fn(&Call) -> Completion) -> Value { realm::native(name, length, f) }
/// The functions of a module. They are listed by `Object.keys`, as a module's are.
pub(crate) fn functions(on: &Object, all: &[(&'static str, usize, fn(&Call) -> Completion)]) { for (name, length, f) in all { on.put_prop(key(name), Prop::plain(native(name, *length, *f))); } }
/// A function that is there to be found and that stops when it is called.
pub(crate) fn stops(name: &'static str) -> Value { js::function(Form::Native, name.rsplit('.').next().unwrap_or(name), 0, move |_| realm::missing(name)) }
/// A class of the host's: its prototype, under `parent`, and its constructor.
pub(crate) fn class(name: &'static str, parent: Option<&'static str>, length: usize, f: fn(&Call) -> Completion) -> Object {
    let p = realm::proto(name);
    if let Some(parent) = parent { p.set_proto(Some(realm::proto(parent))); }
    let Value::Object(c) = js::function(Form::NativeConstructor, name, length, f) else { unreachable!() };
    c.put_prop(key("prototype"), Prop::fixed(Value::Object(p.clone())));
    p.put_prop(key("constructor"), Prop::hidden(Value::Object(c.clone())));
    c
}
/// What a host object holds.
pub(crate) fn held<T: 'static>(v: &Value) -> Option<&T> { match v.as_object().map(|o| &o.0.kind) { Some(Kind::Host(h)) => h.downcast_ref(), _ => None } }
pub(crate) fn hold<T: 'static>(proto: &'static str, t: T) -> Value { Value::Object(Object::new(Kind::Host(Box::new(t)), Some(realm::proto(proto)))) }
/// The bytes of a Buffer or of a Uint8Array.
pub(crate) fn bytes(v: &Value) -> Option<Vec<u8>> { match v.as_object().map(|o| &o.0.kind) { Some(Kind::Bytes(b)) => Some(b.borrow().to_vec()), _ => None } }

/// An error as Node throws it, with a code.
pub(crate) fn fail<T>(kind: &'static str, code: &'static str, message: &str) -> Result<T, Value> {
    let Err(e) = js::throw::<T>(kind, message) else { unreachable!() };
    if let Value::Object(o) = &e {
        o.put_prop(key("code"), Prop::plain(js::string(code)));
        o.put_prop(key("stack"), Prop::hidden(js::string(&format!("{kind} [{code}]: {message}"))));
        o.put_prop(key("toString"), Prop::hidden(js::function(Form::Native, "toString", 0, move |cx| {
            Ok(js::string(&format!("{} [{code}]: {}", js::to_string(&js::get(&cx.this, "name")?)?.text(), js::to_string(&js::get(&cx.this, "message")?)?.text())))
        })));
    }
    Err(e)
}
/// `The "key" argument must be ... Received ...`
pub(crate) fn wrong<T>(name: &str, wanted: &str, v: &Value) -> Result<T, Value> { fail("TypeError", "ERR_INVALID_ARG_TYPE", &format!("The {name} must be {wanted}.{}", received(v)?)) }
/// How Node's messages show a value that is not what was wanted.
pub(crate) fn received(v: &Value) -> Result<String, Value> {
    Ok(match v {
        Value::Undefined => " Received undefined".into(),
        Value::Null => " Received null".into(),
        Value::Object(_) if v.is_callable() => format!(" Received function {}", js::to_string(&js::get(v, "name")?)?.text()),
        Value::Object(_) => {
            let c = js::get(v, "constructor")?;
            let name = if c.is_nullish() { Value::Undefined } else { js::get(&c, "name")? };
            if !js::truthy(&name) { realm::missing("the text of an object in an error of the host") }
            format!(" Received an instance of {}", js::to_string(&name)?.text())
        }
        Value::String(s) => { let t = s.text(); let t = if s.len() > 28 { format!("{}...", s.slice(0, 25).text()) } else { t }; format!(" Received type string ({})", if t.contains('\'') { format!("\"{t}\"") } else { format!("'{t}'") }) }
        Value::Number(n) => format!(" Received type number ({})", if *n == 0.0 && n.is_sign_negative() { "-0".into() } else { number_text(*n) }),
        Value::Bool(b) => format!(" Received type boolean ({b})"),
        Value::Symbol(_) => format!(" Received type symbol ({})", js::shown(v)),
    })
}

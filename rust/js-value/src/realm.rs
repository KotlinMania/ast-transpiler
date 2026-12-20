//! The objects every JavaScript program starts with. Each thread has its own.
use crate::object::{Call, Form, Kind, Object, Prop};
use crate::value::*;
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

/// The symbols the language itself looks for.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub enum WellKnown { AsyncIterator, HasInstance, IsConcatSpreadable, Iterator, Match, MatchAll, Replace, Search, Species, Split, ToPrimitive, ToStringTag, Unscopables }
pub const WELL_KNOWN: [(WellKnown, &str); 13] = [(WellKnown::AsyncIterator, "asyncIterator"), (WellKnown::HasInstance, "hasInstance"), (WellKnown::IsConcatSpreadable, "isConcatSpreadable"),
    (WellKnown::Iterator, "iterator"), (WellKnown::Match, "match"), (WellKnown::MatchAll, "matchAll"), (WellKnown::Replace, "replace"), (WellKnown::Search, "search"), (WellKnown::Species, "species"),
    (WellKnown::Split, "split"), (WellKnown::ToPrimitive, "toPrimitive"), (WellKnown::ToStringTag, "toStringTag"), (WellKnown::Unscopables, "unscopables")];
impl WellKnown {
    pub fn key(self) -> Key { SYMBOLS.with(|s| Key::Symbol(s[&self].clone())) }
}

thread_local! {
    static SYMBOLS: HashMap<WellKnown, Symbol> = WELL_KNOWN.iter().map(|(w, n)| (*w, Symbol(Rc::new(SymbolData { description: Some(JsString::from(format!("Symbol.{n}"))), registered: false })))).collect();
    static PROTOS: RefCell<HashMap<&'static str, Object>> = RefCell::new(HashMap::new());
    static GLOBAL: Object = build();
    static GONE: RefCell<Vec<&'static str>> = const { RefCell::new(vec![]) };
    static THROWER: RefCell<Option<Object>> = const { RefCell::new(None) };
}

/// What JavaScript has and this crate does not. The program stops here, so that no package takes the path it would
/// take in a host that has less.
pub fn missing(name: &str) -> ! { panic!("js-value has no {name}") }

/// The object that every value of a kind inherits from: `proto("Array")` is `Array.prototype`.
pub fn proto(name: &'static str) -> Object {
    if let Some(o) = PROTOS.with(|p| p.borrow().get(name).cloned()) { return o; }
    // bare at first: `build` fills them in
    let parent = match name { "Object" => None, "TypeError" | "RangeError" | "SyntaxError" | "ReferenceError" | "EvalError" | "URIError" => Some(proto("Error")), "ArrayIterator" | "StringIterator" | "MapIterator" | "SetIterator" | "RegExpStringIterator" => Some(proto("Iterator")), "Uint8Array" => Some(proto("TypedArray")), _ => Some(proto("Object")) };
    let kind = match name {
        "Array" => Kind::Array(RefCell::default()), "String" => Kind::String(JsString::from("")), "Number" => Kind::Number(0.0), "Boolean" => Kind::Bool(false),
        "Function" => { let f = Object::function_from(Form::Native, &JsString::from(""), 0, Rc::new(|_| Ok(Value::Undefined)), proto("Object")); PROTOS.with(|p| p.borrow_mut().insert(name, f.clone())); return f; }
        _ => Kind::Ordinary,
    };
    let o = Object::new(kind, parent);
    PROTOS.with(|p| p.borrow_mut().insert(name, o.clone()));
    o
}
/// %ThrowTypeError%: one function, which cannot be changed.
pub fn thrower() -> Value {
    Value::Object(THROWER.with(|t| t.borrow_mut().get_or_insert_with(|| {
        let f = Object::function(Form::Native, &JsString::from(""), 0, Rc::new(|_| throw("TypeError", "'caller', 'callee', and 'arguments' properties may not be accessed on strict mode functions or the arguments objects for calls to them")));
        for (k, v) in [("length", Value::Number(0.0)), ("name", Value::from(""))] { f.put_prop(key(k), Prop::fixed(v)); }
        f.close(true);
        f
    }).clone()))
}
pub fn global() -> Value { GLOBAL.with(|g| Value::Object(g.clone())) }

pub fn throw<T>(kind: &'static str, message: &str) -> Result<T, Value> { Err(crate::error::make(kind, Some(JsString::from(message)))) }

pub fn native(name: &str, length: usize, f: fn(&Call) -> Completion) -> Value { Value::Object(Object::function(Form::Native, &JsString::from(name), length, Rc::new(f))) }
/// The methods of one of the language's own objects.
pub fn methods(on: &Object, all: &[(&'static str, usize, fn(&Call) -> Completion)]) {
    for (name, length, f) in all {
        let k = match name.strip_prefix("@@") { Some(s) => symbol_key(s), None => key(name) };
        let shown = match name.strip_prefix("@@") { Some(s) => format!("[Symbol.{s}]"), None => name.to_string() };
        on.put_prop(k, Prop::hidden(native(&shown, *length, *f)));
    }
}
pub fn getter(on: &Object, name: &'static str, f: fn(&Call) -> Completion) {
    let (k, shown) = match name.strip_prefix("@@") { Some(s) => (symbol_key(s), format!("get [Symbol.{s}]")), None => (key(name), format!("get {name}")) };
    on.put_prop(k, Prop::Accessor { get: Some(native(&shown, 0, f)), set: None, enumerable: false, configurable: true });
}
fn symbol_key(name: &str) -> Key { WELL_KNOWN.iter().find(|(_, n)| *n == name).map(|(w, _)| w.key()).expect("a symbol of the language") }
/// A constructor of the language, tied to its prototype, as a global.
pub fn constructor(on: &Object, name: &'static str, length: usize, f: fn(&Call) -> Completion) -> Object {
    let c = Object::function(Form::NativeConstructor, &JsString::from(name), length, Rc::new(f));
    c.put_prop(key("prototype"), Prop::fixed(Value::Object(proto(name))));
    proto(name).put_prop(key("constructor"), Prop::hidden(Value::Object(c.clone())));
    on.put_prop(key(name), Prop::hidden(Value::Object(c.clone())));
    c
}
pub fn tagged(on: &Object, name: &str) { on.put_prop(WellKnown::ToStringTag.key(), Prop::read_only(Value::from(name))); }

fn build() -> Object {
    let g = Object::new(Kind::Ordinary, Some(proto("Object")));
    g.put_prop(key("globalThis"), Prop::hidden(Value::Object(g.clone())));
    g.put_prop(key("global"), Prop::hidden(Value::Object(g.clone())));
    for (name, v) in [("undefined", Value::Undefined), ("NaN", Value::Number(f64::NAN)), ("Infinity", Value::Number(f64::INFINITY))] { g.put_prop(key(name), Prop::fixed(v)); }
    crate::object_builtins::install(&g);
    crate::function::install(&g);
    crate::error::install(&g);
    crate::symbol::install(&g);
    crate::array::install(&g);
    crate::string::install(&g);
    crate::number::install(&g);
    crate::math::install(&g);
    crate::json::install(&g);
    crate::regexp::install(&g);
    crate::collections::install(&g);
    crate::date::install(&g);
    crate::bytes::install(&g);
    g.put_prop(key("eval"), Prop::hidden(native("eval", 1, |_| missing("eval, which compiles text"))));
    // every other name the language has
    for (path, names) in crate::names::NAMES {
        let Some(on) = find(&g, path) else { continue };
        fill(&on, names);
    }
    g
}
/// Put in the `names` that `on` does not have, as missing.
pub fn fill(on: &Object, names: &[&'static str]) {
    for full in names.iter() {
        let name = &full[full.len() - full.rsplit('.').next().unwrap_or("").len()..];
        let k = match name.strip_prefix("@@") { Some(s) => symbol_key(s), None => key(name) };
        if !on.has_raw(&k) && !(matches!(on.0.kind, Kind::Array(_) | Kind::String(_)) && name == "length") { on.put_prop(k, Prop::Missing(full)); }
    }
}
fn find(g: &Object, path: &str) -> Option<Object> {
    let mut at = g.clone();
    for part in path.split('.').filter(|p| !p.is_empty()) {
        if part == "%TypedArray%" { at = proto("TypedArray").raw(&key("constructor")).as_object()?.clone(); continue; }
        let k = Key::String(JsString::from(part));
        if !at.has_raw(&k) || at.lacks(&k) { return None; }
        match at.raw(&k) { Value::Object(o) => at = o, _ => return None }
    }
    Some(at)
}
/// Say that a package runs without `names`, as it does in a host that does not have them: for the whole program a look
/// for one finds nothing. Code that uses one without looking still stops on its name.
pub fn without(names: &[&'static str]) {
    GLOBAL.with(|g| for n in names { if g.lacks(&key(n)) { g.forget(&key(n)); GONE.with(|all| all.borrow_mut().push(n)); } });
}
pub(crate) fn gone(name: &str) -> bool { GONE.with(|all| all.borrow().contains(&name)) }

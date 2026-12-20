//! Map, Set, WeakMap and WeakSet (ECMA-262, section 24). A weak collection here keeps its keys alive: nothing in the
//! language can tell.
use crate::array::iterator;
use crate::object::{Call, Entries, Kind, Object, Prop};
use crate::realm::{constructor, getter, methods, proto, tagged, throw, WellKnown};
use crate::value::*;
use crate::{array, call, get, get_at, proto_from, shown};
use std::cell::{Cell, RefCell};

fn entries<'a>(cx: &'a Call, kind: &str) -> Result<&'a RefCell<Entries>, Value> {
    match (cx.this.as_object().map(|o| &o.0.kind), kind) {
        (Some(Kind::Map(e)), "Map") | (Some(Kind::Set(e)), "Set") | (Some(Kind::WeakMap(e)), "WeakMap") | (Some(Kind::WeakSet(e)), "WeakSet") => Ok(e),
        _ => throw("TypeError", &format!("Method {kind}.prototype.{} called on incompatible receiver {}", crate::get(&Value::Object(cx.callee.clone()), "name").map_or(String::new(), |n| shown(&n).replace('"', "")), shown(&cx.this))),
    }
}
fn new(cx: &Call, name: &'static str, kind: Kind, add: &'static str) -> Completion {
    if cx.new_target.is_undefined() { return throw("TypeError", &format!("Constructor {name} requires 'new'")); }
    let o = Value::Object(Object::new(kind, Some(proto_from(&cx.new_target, name)?)));
    if cx.arg(0).is_nullish() { return Ok(o); }
    let f = get(&o, add)?;
    if !f.is_callable() { return throw("TypeError", &format!("'{}' returned for property '{add}' of object '#<{name}>' is not a function", shown(&f))); }
    crate::for_of(&cx.arg(0), |e| {
        if add == "add" { call(&f, &o, vec![e])?; }
        else if e.as_object().is_none() { return throw("TypeError", &format!("Iterator value {} is not an entry object", shown(&e))); }
        else { call(&f, &o, vec![get_at(&e, &Value::Number(0.0))?, get_at(&e, &Value::Number(1.0))?])?; }
        Ok(crate::Flow::Next)
    })?;
    Ok(o)
}
fn weak_key(v: &Value, what: &str) -> Result<(), Value> { match v { Value::Object(_) => Ok(()), Value::Symbol(s) if !s.0.registered => Ok(()), _ => throw("TypeError", &format!("Invalid value used {what}")) } }
fn walk(cx: &Call, kind: &'static str, f: fn(&(Value, Value)) -> Value) -> Completion {
    entries(cx, kind)?;
    let (on, at, done) = (cx.this.clone(), Cell::new(0), Cell::new(false));
    Ok(iterator(if kind == "Map" { "MapIterator" } else { "SetIterator" }, move || {
        let (Value::Object(o), false) = (&on, done.get()) else { return Ok(None) };
        let (Kind::Map(e) | Kind::Set(e)) = &o.0.kind else { return Ok(None) };
        let e = e.borrow();
        while at.get() < e.list.len() { at.set(at.get() + 1); if let Some(x) = &e.list[at.get() - 1] { return Ok(Some(f(x))); } }
        done.set(true);
        Ok(None)
    }))
}
fn for_each(cx: &Call, kind: &'static str) -> Completion {
    let e = entries(cx, kind)?;
    if !cx.arg(0).is_callable() { return throw("TypeError", &format!("{} is not a function", shown(&cx.arg(0)))); }
    let mut i = 0;
    while i < e.borrow().list.len() { let x = e.borrow().list[i].clone(); i += 1; if let Some((k, v)) = x { call(&cx.arg(0), &cx.arg(1), vec![v, k, cx.this.clone()])?; } }
    Ok(Value::Undefined)
}
fn species(c: &Object) { getter(c, "@@species", |cx| Ok(cx.this.clone())); }

pub fn install(g: &Object) {
    species(&constructor(g, "Map", 0, |cx| new(cx, "Map", Kind::Map(RefCell::default()), "set")));
    let p = proto("Map");
    methods(&p, &[
        ("get", 1, |cx| Ok(entries(cx, "Map")?.borrow().get(&cx.arg(0)).unwrap_or(Value::Undefined))), ("set", 2, |cx| { entries(cx, "Map")?.borrow_mut().set(cx.arg(0), cx.arg(1)); Ok(cx.this.clone()) }),
        ("has", 1, |cx| Ok(Value::Bool(entries(cx, "Map")?.borrow().has(&cx.arg(0))))), ("delete", 1, |cx| Ok(Value::Bool(entries(cx, "Map")?.borrow_mut().delete(&cx.arg(0))))),
        ("clear", 0, |cx| { entries(cx, "Map")?.borrow_mut().clear(); Ok(Value::Undefined) }), ("entries", 0, |cx| walk(cx, "Map", |(k, v)| array(vec![k.clone(), v.clone()]))), ("forEach", 1, |cx| for_each(cx, "Map")),
        ("keys", 0, |cx| walk(cx, "Map", |(k, _)| k.clone())), ("values", 0, |cx| walk(cx, "Map", |(_, v)| v.clone()))]);
    getter(&p, "size", |cx| Ok(Value::from(entries(cx, "Map")?.borrow().len())));
    p.put_prop(WellKnown::Iterator.key(), Prop::hidden(p.raw(&key("entries"))));
    tagged(&p, "Map");

    species(&constructor(g, "Set", 0, |cx| new(cx, "Set", Kind::Set(RefCell::default()), "add")));
    let p = proto("Set");
    methods(&p, &[
        ("has", 1, |cx| Ok(Value::Bool(entries(cx, "Set")?.borrow().has(&cx.arg(0))))),
        ("add", 1, |cx| { let mut e = entries(cx, "Set")?.borrow_mut(); let v = cx.arg(0); if !e.has(&v) { let v = if let Value::Number(n) = v { Value::Number(n + 0.0) } else { v }; e.set(v.clone(), v); } drop(e); Ok(cx.this.clone()) }),
        ("delete", 1, |cx| Ok(Value::Bool(entries(cx, "Set")?.borrow_mut().delete(&cx.arg(0))))), ("clear", 0, |cx| { entries(cx, "Set")?.borrow_mut().clear(); Ok(Value::Undefined) }),
        ("entries", 0, |cx| walk(cx, "Set", |(k, v)| array(vec![k.clone(), v.clone()]))), ("forEach", 1, |cx| for_each(cx, "Set")), ("values", 0, |cx| walk(cx, "Set", |(k, _)| k.clone()))]);
    getter(&p, "size", |cx| Ok(Value::from(entries(cx, "Set")?.borrow().len())));
    for k in [key("keys"), WellKnown::Iterator.key()] { p.put_prop(k, Prop::hidden(p.raw(&key("values")))); }
    tagged(&p, "Set");

    constructor(g, "WeakMap", 0, |cx| new(cx, "WeakMap", Kind::WeakMap(RefCell::default()), "set"));
    let p = proto("WeakMap");
    methods(&p, &[
        ("delete", 1, |cx| Ok(Value::Bool(entries(cx, "WeakMap")?.borrow_mut().delete(&cx.arg(0))))), ("get", 1, |cx| Ok(entries(cx, "WeakMap")?.borrow().get(&cx.arg(0)).unwrap_or(Value::Undefined))),
        ("set", 2, |cx| { let e = entries(cx, "WeakMap")?; weak_key(&cx.arg(0), "as weak map key")?; e.borrow_mut().set(cx.arg(0), cx.arg(1)); Ok(cx.this.clone()) }), ("has", 1, |cx| Ok(Value::Bool(entries(cx, "WeakMap")?.borrow().has(&cx.arg(0)))))]);
    tagged(&p, "WeakMap");
    constructor(g, "WeakSet", 0, |cx| new(cx, "WeakSet", Kind::WeakSet(RefCell::default()), "add"));
    let p = proto("WeakSet");
    methods(&p, &[
        ("delete", 1, |cx| Ok(Value::Bool(entries(cx, "WeakSet")?.borrow_mut().delete(&cx.arg(0))))), ("has", 1, |cx| Ok(Value::Bool(entries(cx, "WeakSet")?.borrow().has(&cx.arg(0))))),
        ("add", 1, |cx| { let e = entries(cx, "WeakSet")?; weak_key(&cx.arg(0), "in weak set")?; e.borrow_mut().set(cx.arg(0), cx.arg(0)); Ok(cx.this.clone()) })]);
    tagged(&p, "WeakSet");
}

//! Object and Reflect (ECMA-262, sections 20.1 and 28.1).
use crate::array::create;
use crate::object::{Call, Desc, Kind, Object, Prop};
use crate::realm::{constructor, methods, native, proto, tagged, throw, WellKnown};
use crate::value::*;
use crate::{array, call, construct_as, object};

/// `Object.prototype.toString`.
pub fn to_string_tag(v: &Value) -> Completion {
    let o = match v { Value::Undefined => return Ok(Value::from("[object Undefined]")), Value::Null => return Ok(Value::from("[object Null]")), _ => to_object(v)? };
    let own = match &o.0.kind {
        Kind::Array(_) => "Array", Kind::Arguments(_) => "Arguments", Kind::Function(_) => "Function", Kind::Error => "Error", Kind::Date(_) => "Date", Kind::Bool(_) => "Boolean",
        Kind::Number(_) => "Number", Kind::String(_) => "String", Kind::RegExp(_) => "RegExp", _ => "Object",
    };
    Ok(match o.get(&WellKnown::ToStringTag.key(), v)? { Value::String(s) => Value::from(format!("[object {}]", s.text())), _ => Value::from(format!("[object {own}]")) })
}
pub fn descriptor(v: &Value) -> Result<Desc, Value> {
    let Value::Object(o) = v else { return throw("TypeError", &format!("Property description must be an object: {}", crate::shown(v))) };
    let field = |name: &'static str| -> Result<Option<Value>, Value> { if o.has(&key(name)) { o.at(name).map(Some) } else { Ok(None) } };
    let flag = |name| -> Result<Option<bool>, Value> { Ok(field(name)?.map(|v| truthy(&v))) };
    let d = Desc { enumerable: flag("enumerable")?, configurable: flag("configurable")?, value: field("value")?, writable: flag("writable")?, get: field("get")?, set: field("set")? };
    for (f, name) in [(&d.get, "Getter"), (&d.set, "Setter")] {
        if let Some(f) = f { if !f.is_undefined() && !f.is_callable() { return throw("TypeError", &format!("{name} must be a function: {}", crate::shown(f))); } }
    }
    if (d.get.is_some() || d.set.is_some()) && (d.value.is_some() || d.writable.is_some()) { return throw("TypeError", "Invalid property descriptor. Cannot both specify accessors and a value or writable attribute"); }
    Ok(d)
}
fn described(p: Option<Prop>) -> Value {
    let Some(p) = p else { return Value::Undefined };
    let (e, c) = (Value::Bool(p.enumerable()), Value::Bool(p.configurable()));
    let or = |v: Option<Value>| v.unwrap_or(Value::Undefined);
    Value::Object(match p {
        Prop::Data { value, writable, .. } => object().with("value", value).with("writable", Value::Bool(writable)),
        Prop::Accessor { get, set, .. } => object().with("get", or(get)).with("set", or(set)),
        Prop::Missing(name) => crate::realm::missing(name),
    }.with("enumerable", e).with("configurable", c))
}
fn define(o: &Object, k: &Key, d: Desc) -> Result<(), Value> {
    let had = o.own(k).is_some();
    if o.define(k, d)? { return Ok(()); }
    throw("TypeError", &if had { format!("Cannot redefine property: {}", k.text()) } else { format!("Cannot define property {}, object is not extensible", k.text()) })
}
fn define_all(o: &Object, from: &Value) -> Result<(), Value> {
    let props = to_object(from)?;
    let mut all = vec![];
    for k in props.own_keys() { if props.shows(&k) { let d = descriptor(&props.get(&k, from)?)?; all.push((k, d)); } }
    for (k, d) in all { define(o, &k, d)?; }
    Ok(())
}
fn object_or_null(v: &Value) -> Result<Option<Object>, Value> {
    match v { Value::Object(o) => Ok(Some(o.clone())), Value::Null => Ok(None), _ => throw("TypeError", &format!("Object prototype may only be an Object or null: {}", crate::shown(v))) }
}
fn needs_object(cx: &Call, name: &str) -> Result<Object, Value> { match cx.arg(0) { Value::Object(o) => Ok(o), _ => throw("TypeError", &format!("{name} called on non-object")) } }
fn new(cx: &Call) -> Completion {
    if !cx.new_target.is_undefined() && !strict_equals(&cx.new_target, &Value::Object(cx.callee.clone())) { return Ok(Value::Object(Object::new(Kind::Ordinary, Some(crate::proto_from(&cx.new_target, "Object")?)))); }
    if cx.arg(0).is_nullish() { Ok(Value::Object(object())) } else { to_object(&cx.arg(0)).map(Value::Object) }
}
/// The object's own enumerable names, each with `f`'s reading of it.
fn each(cx: &Call, f: fn(Value, Value) -> Value) -> Completion {
    let o = to_object(&cx.arg(0))?;
    let mut all = vec![];
    for k in o.own_keys() { if matches!(k, Key::String(_)) && o.shows(&k) { all.push(f(k.value(), o.get(&k, &Value::Object(o.clone()))?)); } }
    Ok(array(all))
}
fn keys(cx: &Call) -> Completion {
    let o = to_object(&cx.arg(0))?;
    Ok(array(o.own_keys().into_iter().filter(|k| matches!(k, Key::String(_)) && o.shows(k)).map(|k| k.value()).collect()))
}
fn own_names(cx: &Call) -> Completion { Ok(array(to_object(&cx.arg(0))?.own_keys().iter().filter(|k| matches!(k, Key::String(_))).map(|k| k.value()).collect())) }
fn own_symbols(cx: &Call) -> Completion { Ok(array(to_object(&cx.arg(0))?.own_keys().iter().filter(|k| matches!(k, Key::Symbol(_))).map(|k| k.value()).collect())) }
fn assign(cx: &Call) -> Completion {
    let to = Value::Object(to_object(&cx.arg(0))?);
    for from in cx.args.iter().skip(1).filter(|v| !v.is_nullish()) {
        let o = to_object(from)?;
        for k in o.own_keys() { if o.shows(&k) { let v = o.get(&k, from)?; crate::put_key(&to, &k, v, true)?; } }
    }
    Ok(to)
}
fn closed(cx: &Call, frozen: bool) -> Completion {
    let Value::Object(o) = cx.arg(0) else { return Ok(Value::Bool(true)) };
    Ok(Value::Bool(!o.is_extensible() && o.own_keys().iter().all(|k| o.own(k).is_none_or(|p| !p.configurable() && !(frozen && matches!(p, Prop::Data { writable: true, .. }))))))
}
fn set_proto(cx: &Call) -> Completion {
    if cx.arg(0).is_nullish() { return throw("TypeError", "Object.setPrototypeOf called on null or undefined"); }
    let p = object_or_null(&cx.arg(1))?;
    if let Value::Object(o) = cx.arg(0) { if !o.set_proto(p) { return throw("TypeError", if o.is_extensible() { "Cyclic __proto__ value" } else { "#<Object> is not extensible" }); } }
    Ok(cx.arg(0))
}
fn from_entries(cx: &Call) -> Completion {
    let o = object();
    let (list, to) = (cx.arg(0), o.clone());
    if list.is_nullish() { return throw("TypeError", &format!("{} is not iterable", crate::shown(&list))); }
    crate::for_of(&list, move |e| {
        if e.as_object().is_none() { return throw("TypeError", &format!("Iterator value {} is not an entry object", crate::shown(&e))); }
        let (k, v) = (crate::get_at(&e, &Value::Number(0.0))?, crate::get_at(&e, &Value::Number(1.0))?);
        create(&to, &to_key(&k)?, v)?; Ok(crate::Flow::Next)
    })?;
    Ok(Value::Object(o))
}

pub fn install(g: &Object) {
    let c = constructor(g, "Object", 1, new);
    methods(&c, &[
        ("assign", 2, assign), ("create", 2, |cx| { let o = Object::new(Kind::Ordinary, object_or_null(&cx.arg(0))?); if !cx.arg(1).is_undefined() { define_all(&o, &cx.arg(1))?; } Ok(Value::Object(o)) }),
        ("getOwnPropertyDescriptor", 2, |cx| { let o = to_object(&cx.arg(0))?; Ok(described(o.own(&to_key(&cx.arg(1))?))) }),
        ("getOwnPropertyDescriptors", 1, |cx| { let o = to_object(&cx.arg(0))?; let all = object(); for k in o.own_keys() { all.add(k.clone(), described(o.own(&k))); } Ok(Value::Object(all)) }),
        ("getOwnPropertyNames", 1, own_names), ("getOwnPropertySymbols", 1, own_symbols),
        ("hasOwn", 2, |cx| { let o = to_object(&cx.arg(0))?; Ok(Value::Bool(o.own(&to_key(&cx.arg(1))?).is_some())) }), ("is", 2, |cx| Ok(Value::Bool(same_value(&cx.arg(0), &cx.arg(1))))),
        ("preventExtensions", 1, |cx| { if let Value::Object(o) = cx.arg(0) { o.prevent_extensions(); } Ok(cx.arg(0)) }),
        ("seal", 1, |cx| { if let Value::Object(o) = cx.arg(0) { o.close(false); } Ok(cx.arg(0)) }), ("freeze", 1, |cx| { if let Value::Object(o) = cx.arg(0) { o.close(true); } Ok(cx.arg(0)) }),
        ("defineProperties", 2, |cx| { let o = needs_object(cx, "Object.defineProperties")?; define_all(&o, &cx.arg(1))?; Ok(cx.arg(0)) }),
        ("defineProperty", 3, |cx| { let o = needs_object(cx, "Object.defineProperty")?; let k = to_key(&cx.arg(1))?; define(&o, &k, descriptor(&cx.arg(2))?)?; Ok(cx.arg(0)) }),
        ("getPrototypeOf", 1, |cx| Ok(Value::from(to_object(&cx.arg(0))?.proto()))), ("setPrototypeOf", 2, set_proto),
        ("isExtensible", 1, |cx| Ok(Value::Bool(cx.arg(0).as_object().is_some_and(|o| o.is_extensible())))), ("isFrozen", 1, |cx| closed(cx, true)), ("isSealed", 1, |cx| closed(cx, false)),
        ("keys", 1, keys), ("entries", 1, |cx| each(cx, |k, v| array(vec![k, v]))), ("values", 1, |cx| each(cx, |_, v| v)), ("fromEntries", 1, from_entries)]);
    let p = proto("Object");
    methods(&p, &[
        ("hasOwnProperty", 1, |cx| { let k = to_key(&cx.arg(0))?; Ok(Value::Bool(to_object(&cx.this)?.own(&k).is_some())) }),
        ("isPrototypeOf", 1, |cx| { let Value::Object(v) = cx.arg(0) else { return Ok(Value::Bool(false)) }; let o = to_object(&cx.this)?; let mut at = v.proto(); while let Some(x) = at { if x.same(&o) { return Ok(Value::Bool(true)); } at = x.proto(); } Ok(Value::Bool(false)) }),
        ("propertyIsEnumerable", 1, |cx| { let k = to_key(&cx.arg(0))?; Ok(Value::Bool(to_object(&cx.this)?.own(&k).is_some_and(|p| p.enumerable()))) }),
        ("toString", 0, |cx| to_string_tag(&cx.this)), ("valueOf", 0, |cx| to_object(&cx.this).map(Value::Object)), ("toLocaleString", 0, |cx| crate::method(&cx.this, "toString", vec![]))]);
    let get = native("get __proto__", 0, |cx| Ok(Value::from(to_object(&cx.this)?.proto())));
    let set = native("set __proto__", 1, |cx| {
        if cx.this.is_nullish() { return throw("TypeError", "set Object.prototype.__proto__ called on null or undefined"); }
        let p = match cx.arg(0) { Value::Object(o) => Some(o), Value::Null => None, _ => return Ok(Value::Undefined) };
        if let Value::Object(o) = &cx.this { if !o.set_proto(p) { return throw("TypeError", "Cyclic __proto__ value"); } }
        Ok(Value::Undefined)
    });
    p.put_prop(key("__proto__"), Prop::Accessor { get: Some(get), set: Some(set), enumerable: false, configurable: true });

    let r = object();
    g.put_prop(key("Reflect"), Prop::hidden(Value::Object(r.clone())));
    tagged(&r, "Reflect");
    methods(&r, &[
        ("apply", 3, |cx| { let f = cx.arg(0); if !f.is_callable() { return throw("TypeError", &crate::function::not_applied(&f)); } call(&f, &cx.arg(1), crate::function::list(&cx.arg(2))?) }),
        ("construct", 2, |cx| {
            let target = if cx.args.len() > 2 { cx.arg(2) } else { cx.arg(0) };
            for f in [&cx.arg(0), &target] { if !f.is_constructor() { return throw("TypeError", &format!("{} is not a constructor", crate::shown(f))); } }
            construct_as(&cx.arg(0), crate::function::list(&cx.arg(1))?, &target)
        }),
        ("defineProperty", 3, |cx| { let o = needs_object(cx, "Reflect.defineProperty")?; let k = to_key(&cx.arg(1))?; Ok(Value::Bool(o.define(&k, descriptor(&cx.arg(2))?)?)) }),
        ("deleteProperty", 2, |cx| { let o = needs_object(cx, "Reflect.deleteProperty")?; Ok(Value::Bool(o.delete(&to_key(&cx.arg(1))?))) }),
        ("get", 2, |cx| { let o = needs_object(cx, "Reflect.get")?; o.get(&to_key(&cx.arg(1))?, &if cx.args.len() > 2 { cx.arg(2) } else { cx.arg(0) }) }),
        ("set", 3, |cx| { let o = needs_object(cx, "Reflect.set")?; Ok(Value::Bool(o.set(&to_key(&cx.arg(1))?, cx.arg(2), &if cx.args.len() > 3 { cx.arg(3) } else { cx.arg(0) })?)) }),
        ("getOwnPropertyDescriptor", 2, |cx| { let o = needs_object(cx, "Reflect.getOwnPropertyDescriptor")?; Ok(described(o.own(&to_key(&cx.arg(1))?))) }),
        ("getPrototypeOf", 1, |cx| Ok(Value::from(needs_object(cx, "Reflect.getPrototypeOf")?.proto()))),
        ("setPrototypeOf", 2, |cx| { let o = needs_object(cx, "Reflect.setPrototypeOf")?; Ok(Value::Bool(o.set_proto(object_or_null(&cx.arg(1))?))) }),
        ("has", 2, |cx| { let o = needs_object(cx, "Reflect.has")?; Ok(Value::Bool(o.has(&to_key(&cx.arg(1))?))) }),
        ("isExtensible", 1, |cx| Ok(Value::Bool(needs_object(cx, "Reflect.isExtensible")?.is_extensible()))),
        ("preventExtensions", 1, |cx| { needs_object(cx, "Reflect.preventExtensions")?.prevent_extensions(); Ok(Value::Bool(true)) }),
        ("ownKeys", 1, |cx| Ok(array(needs_object(cx, "Reflect.ownKeys")?.own_keys().iter().map(|k| k.value()).collect())))]);
}

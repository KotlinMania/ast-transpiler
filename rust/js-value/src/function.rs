//! Function (ECMA-262, section 20.2).
use crate::array::{item, length};
use crate::object::{Call, Kind, Object};
use crate::realm::{constructor, methods, missing, native, proto, throw, WellKnown};
use crate::value::*;
use crate::{call, construct_as, Prop};
use std::rc::Rc;

/// The elements of an array-like, for `apply`.
pub fn list(v: &Value) -> Result<Vec<Value>, Value> {
    let Value::Object(o) = v else { return throw("TypeError", "CreateListFromArrayLike called on non-object") };
    let n = length(o)?;
    (0..n as u64).map(|i| item(o, i as f64)).collect()
}
fn bind(cx: &Call) -> Completion {
    let Value::Object(target) = &cx.this else { return throw("TypeError", "Bind must be called on a function") };
    if !cx.this.is_callable() { return throw("TypeError", "Bind must be called on a function"); }
    let mut n = 0.0;
    if target.own(&key("length")).is_some() { if let Value::Number(len) = target.at("length")? { n = if len.is_nan() { 0.0 } else { (len.trunc() - cx.args.len().saturating_sub(1) as f64).max(0.0) }; } }
    let name = match target.at("name")? { Value::String(s) => s, _ => JsString::from("") };
    let (f, this, first) = (cx.this.clone(), cx.arg(0), cx.args.iter().skip(1).cloned().collect::<Vec<_>>());
    let body = move |cx: &Call| {
        let args = first.iter().chain(&cx.args).cloned().collect();
        if cx.new_target.is_undefined() { call(&f, &this, args) } else { construct_as(&f, args, &cx.new_target) }
    };
    let o = Object::bound(&crate::name_of(&Key::String(name), "bound"), 0, target.clone(), Rc::new(body));
    o.put_prop(key("length"), Prop::read_only(Value::Number(n)));
    Ok(Value::Object(o))
}
/// A function's source text. A translated function has one where the translation was told to keep it.
fn text(cx: &Call) -> Completion {
    match cx.this.as_object().map(|o| &o.0.kind) {
        Some(Kind::Function(f)) if f.bound.is_some() => Ok(Value::from("function () { [native code] }")),
        Some(Kind::Function(f)) if f.text.get().is_some() => Ok(Value::from(f.text.get().unwrap_or_default())),
        Some(Kind::Function(f)) if f.is_native() => Ok(Value::from(format!("function {}() {{ [native code] }}", f.name().text()))),
        Some(Kind::Function(_)) => missing("the source text of a translated function"),
        _ => throw("TypeError", "Function.prototype.toString requires that 'this' be a Function"),
    }
}
/// What `apply` says of a value that is no function.
pub(crate) fn not_applied(v: &Value) -> String {
    let kind = match (v, type_of(v)) { (Value::Null, _) => "null".into(), (_, "object") => "an object".into(), (_, t) => format!("a {t}") };
    format!("Function.prototype.apply was called on {}, which is {kind} and not a function", if let Value::String(s) = v { s.text() } else { crate::shown(v) })
}
pub fn install(g: &Object) {
    constructor(g, "Function", 1, |_| missing("the Function constructor, which compiles text"));
    let p = proto("Function");
    methods(&p, &[
        ("apply", 2, |cx| call(&cx.this, &cx.arg(0), if cx.arg(1).is_nullish() { vec![] } else { if !cx.this.is_callable() { return throw("TypeError", &not_applied(&cx.this)); } list(&cx.arg(1))? })),
        ("bind", 1, bind), ("call", 1, |cx| call(&cx.this, &cx.arg(0), cx.args.iter().skip(1).cloned().collect())), ("toString", 0, text)]);
    p.put_prop(WellKnown::HasInstance.key(), Prop::fixed(native("[Symbol.hasInstance]", 1, |cx| Ok(Value::Bool(crate::ordinary_instance(&cx.this, &cx.arg(0))?)))));
}

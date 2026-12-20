//! Error and its family (ECMA-262, section 20.5).
use crate::object::{Call, Kind, Object, Prop};
use crate::realm::{constructor, methods, proto, throw};
use crate::value::*;
use crate::{get, proto_from};

const KINDS: [&str; 6] = ["EvalError", "RangeError", "ReferenceError", "SyntaxError", "TypeError", "URIError"];

pub fn make(kind: &'static str, message: Option<JsString>) -> Value {
    let o = Object::new(Kind::Error, Some(proto(kind)));
    trace(&o);
    if let Some(m) = message { o.put_prop(key("message"), Prop::hidden(Value::String(m))); }
    trace(&o);
    Value::Object(o)
}
/// `stack` is not in the standard. Here it is the heading every engine starts it with, and no lines below it.
fn trace(o: &Object) {
    let this = Value::Object(o.clone());
    let text = heading(&this).unwrap_or_else(|_| JsString::from("Error"));
    o.put_prop(key("stack"), Prop::hidden(Value::String(text)));
}
fn heading(v: &Value) -> Result<JsString, Value> {
    let (name, message) = (get(v, "name")?, get(v, "message")?);
    let name = if name.is_undefined() { JsString::from("Error") } else { to_string(&name)? };
    let message = if message.is_undefined() { JsString::from("") } else { to_string(&message)? };
    if name.is_empty() { return Ok(message); }
    if message.is_empty() { return Ok(name); }
    let mut all = name.units().to_vec(); all.extend([58, 32]); all.extend(message.units());
    Ok(JsString::from(all))
}
fn new(cx: &Call, kind: &'static str) -> Completion {
    let o = Object::new(Kind::Error, Some(proto_from(&cx.new_target, kind)?));
    trace(&o);
    if !cx.arg(0).is_undefined() { o.put_prop(key("message"), Prop::hidden(Value::String(to_string(&cx.arg(0))?))); trace(&o); }
    if let Value::Object(options) = cx.arg(1) { if options.has(&key("cause")) { o.put_prop(key("cause"), Prop::hidden(options.at("cause")?)); } }
    Ok(Value::Object(o))
}
pub fn install(g: &Object) {
    let c = constructor(g, "Error", 1, |cx| new(cx, "Error"));
    methods(&c, &[("captureStackTrace", 2, |cx| match cx.arg(0) { Value::Object(o) => { trace(&o); Ok(Value::Undefined) } v => throw("TypeError", &format!("Invalid object passed to captureStackTrace: {}", crate::shown(&v))) })]);
    let fs: [fn(&Call) -> Completion; 6] = [|cx| new(cx, "EvalError"), |cx| new(cx, "RangeError"), |cx| new(cx, "ReferenceError"), |cx| new(cx, "SyntaxError"), |cx| new(cx, "TypeError"), |cx| new(cx, "URIError")];
    for (kind, f) in KINDS.into_iter().zip(fs) { constructor(g, kind, 1, f).set_proto(Some(c.clone())); }
    for kind in KINDS.into_iter().chain(["Error"]) {
        proto(kind).put_prop(key("name"), Prop::hidden(Value::from(kind)));
        proto(kind).put_prop(key("message"), Prop::hidden(Value::from("")));
    }
    methods(&proto("Error"), &[("toString", 0, |cx| if cx.this.as_object().is_some() { heading(&cx.this).map(Value::String) } else { throw("TypeError", "Error.prototype.toString requires that 'this' be a JSReceiver") })]);
}

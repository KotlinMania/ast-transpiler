//! Uint8Array (ECMA-262, section 23.2) over bytes of its own: it can be made, read, written and walked. There is no
//! ArrayBuffer to share, so whatever needs one stops.
use crate::object::{Call, Form, Kind, Object};
use crate::realm::{constructor, getter, methods, proto, throw, WellKnown};
use crate::value::*;
use crate::{get_key, proto_from, shown, Prop};
use std::cell::RefCell;
use std::rc::Rc;

/// What a name is to a byte array: nothing when it is an ordinary name, else the place it stands for, if there can be
/// one (`"-1"` and `"1.5"` are numbers and never a place).
pub(crate) fn place(k: &Key) -> Option<Option<usize>> {
    if let Some(i) = k.as_index() { return Some(Some(i)); }
    let Key::String(s) = k else { return None };
    let t = s.text();
    (t == "-0" || t.starts_with(|c: char| c.is_ascii_digit() || "-IN".contains(c)) && to_number(&k.value()).is_ok_and(|n| number_text(n) == t)).then_some(None)
}
pub(crate) fn byte(v: &Value) -> Result<u8, Value> { Ok(to_int32(v)? as u8) }
fn held(cx: &Call) -> Result<&RefCell<Box<[u8]>>, Value> {
    match cx.this.as_object().map(|o| &o.0.kind) { Some(Kind::Bytes(b)) => Ok(b), _ => throw("TypeError", "this is not a typed array.") }
}
fn new(cx: &Call) -> Completion {
    if cx.new_target.is_undefined() { return throw("TypeError", "Constructor Uint8Array requires 'new'"); }
    let p = proto_from(&cx.new_target, "Uint8Array")?;
    let bytes = match cx.arg(0) {
        Value::Object(from) => {
            let v = Value::Object(from.clone());
            if let Kind::Bytes(b) = &from.0.kind { b.borrow().clone() } else {
                let f = get_key(&v, &WellKnown::Iterator.key())?;
                let all = if !f.is_nullish() {
                    if !f.is_callable() { return throw("TypeError", &format!("{} is not a function", shown(&f))); }
                    crate::spread(&v)?
                } else { (0..size(crate::array::length(&from)?)?).map(|i| crate::array::item(&from, i as f64)).collect::<Result<_, _>>()? };
                all.iter().map(byte).collect::<Result<_, _>>()?
            }
        }
        v => { let n = to_integer(&v)?; vec![0; size(n)?].into() }
    };
    Ok(Value::Object(Object::new(Kind::Bytes(RefCell::new(bytes)), Some(p))))
}
fn size(n: f64) -> Result<usize, Value> { if (0.0..=4294967296.0).contains(&n) { Ok(n as usize) } else { throw("RangeError", &format!("Invalid typed array length: {}", number_text(n))) } }

pub fn install(g: &Object) {
    // %TypedArray%, which no global names
    let parent = Object::function(Form::NativeConstructor, &JsString::from("TypedArray"), 0, Rc::new(|_| throw("TypeError", "Abstract class TypedArray not directly constructable")));
    let p = proto("TypedArray");
    parent.put_prop(key("prototype"), Prop::fixed(Value::Object(p.clone())));
    p.put_prop(key("constructor"), Prop::hidden(Value::Object(parent.clone())));
    getter(&parent, "@@species", |cx| Ok(cx.this.clone()));
    for n in ["length", "byteLength"] { getter(&p, n, |cx| Ok(Value::from(held(cx)?.borrow().len()))); }
    getter(&p, "@@toStringTag", |cx| Ok(if matches!(cx.this.as_object().map(|o| &o.0.kind), Some(Kind::Bytes(_))) { Value::from("Uint8Array") } else { Value::Undefined }));
    methods(&p, &[("entries", 0, |cx| { held(cx)?; crate::array::entries(cx) }), ("join", 1, |cx| { held(cx)?; crate::array::join(cx) }), ("keys", 0, |cx| { held(cx)?; crate::array::keys(cx) }), ("values", 0, |cx| { held(cx)?; crate::array::values(cx) })]);
    p.put_prop(WellKnown::Iterator.key(), Prop::hidden(p.raw(&key("values"))));
    p.put_prop(key("toString"), Prop::hidden(proto("Array").raw(&key("toString"))));
    let c = constructor(g, "Uint8Array", 3, new);
    c.set_proto(Some(parent));
    for o in [&c, &proto("Uint8Array")] { o.put_prop(key("BYTES_PER_ELEMENT"), Prop::fixed(Value::Number(1.0))); }
}

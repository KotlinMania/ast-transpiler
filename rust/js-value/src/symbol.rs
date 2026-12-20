//! Symbol (ECMA-262, section 20.4).
use crate::object::{Call, Kind, Object, Prop};
use crate::realm::{constructor, getter, methods, native, proto, tagged, throw, WellKnown, WELL_KNOWN};
use crate::value::*;
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

thread_local! { static REGISTRY: RefCell<HashMap<JsString, Symbol>> = RefCell::new(HashMap::new()); }
fn this(cx: &Call) -> Result<Symbol, Value> {
    match &cx.this { Value::Symbol(s) => return Ok(s.clone()), Value::Object(o) => if let Kind::Symbol(s) = &o.0.kind { return Ok(s.clone()); }, _ => {} }
    throw("TypeError", &format!("{} is not a symbol", crate::shown(&cx.this)))
}
pub fn install(g: &Object) {
    let c = constructor(g, "Symbol", 0, |cx| {
        if !cx.new_target.is_undefined() { return throw("TypeError", "Symbol is not a constructor"); }
        let description = if cx.arg(0).is_undefined() { None } else { Some(to_string(&cx.arg(0))?) };
        Ok(Value::Symbol(Symbol(Rc::new(SymbolData { description, registered: false }))))
    });
    for (w, name) in WELL_KNOWN { c.put_prop(key(name), Prop::fixed(w.key().value())); }
    methods(&c, &[
        ("for", 1, |cx| { let k = to_string(&cx.arg(0))?; Ok(Value::Symbol(REGISTRY.with(|r| r.borrow_mut().entry(k.clone()).or_insert_with(|| Symbol(Rc::new(SymbolData { description: Some(k), registered: true }))).clone()))) }),
        ("keyFor", 1, |cx| match cx.arg(0) { Value::Symbol(s) => Ok(if s.0.registered { s.0.description.clone().map_or(Value::Undefined, Value::String) } else { Value::Undefined }), v => throw("TypeError", &format!("{} is not a symbol", crate::shown(&v))) })]);
    let p = proto("Symbol");
    methods(&p, &[("toString", 0, |cx| Ok(Value::from(Key::Symbol(this(cx)?).text()))), ("valueOf", 0, |cx| Ok(Value::Symbol(this(cx)?)))]);
    getter(&p, "description", |cx| Ok(this(cx)?.0.description.clone().map_or(Value::Undefined, Value::String)));
    p.put_prop(WellKnown::ToPrimitive.key(), Prop::read_only(native("[Symbol.toPrimitive]", 1, |cx| Ok(Value::Symbol(this(cx)?)))));
    tagged(&p, "Symbol");
}

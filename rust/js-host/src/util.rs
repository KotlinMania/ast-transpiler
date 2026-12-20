//! `util`: the two functions the translated packages use. They only touch JavaScript's own objects and text.
use crate::{fail, fill, functions, once, received, wrong};
use js_value as js;
use js::realm::missing;
use js::value::{key, number_text, Value};
use js::{Call, Completion, Prop};

fn inherits(cx: &Call) -> Completion {
    let (c, parent) = (cx.arg(0), cx.arg(1));
    for (name, v) in [("ctor", &c), ("superCtor", &parent)] { if v.is_nullish() { return wrong(&format!("\"{name}\" argument"), "of type function", v); } }
    let above = js::get(&parent, "prototype")?;
    if above.is_undefined() { return fail("TypeError", "ERR_INVALID_ARG_TYPE", &format!("The \"superCtor.prototype\" property must be of type object.{}", received(&above)?)); }
    let (Value::Object(to), Value::Object(p)) = (&c, js::get(&c, "prototype")?) else { return js::throw("TypeError", "Object.setPrototypeOf called on null or undefined") };
    to.put_prop(key("super_"), Prop::Data { value: parent, writable: true, enumerable: false, configurable: true });
    p.set_proto(above.as_object().cloned());
    Ok(Value::Undefined)
}
/// A value as `%s` writes it. What needs `util.inspect` stops.
fn shown(v: &Value) -> Result<Vec<u16>, Value> {
    Ok(match v {
        Value::String(s) => s.units().to_vec(),
        Value::Number(n) if *n == 0.0 && n.is_sign_negative() => "-0".encode_utf16().collect(),
        Value::Object(_) => missing("util.format of an object"),
        v => js::shown(v).encode_utf16().collect(),
    })
}
fn format(cx: &Call) -> Completion {
    let mut rest = cx.args.iter();
    let mut out: Vec<u16> = vec![];
    if let Some(Value::String(f)) = cx.args.first() {
        rest.next();
        if cx.args.len() == 1 { return Ok(cx.arg(0)); }
        let mut units = f.units().iter().copied().peekable();
        while let Some(u) = units.next() {
            if u != b'%' as u16 { out.push(u); continue; }
            match units.peek().and_then(|u| u8::try_from(*u).ok()) {
                Some(b'%') => { units.next(); out.push(u); }
                Some(c) if b"sdifjoOc".contains(&c) && rest.len() > 0 => {
                    units.next();
                    let v = rest.next().expect("one is left");
                    out.extend(match (c, v) {
                        (b's', v) => shown(v)?,
                        (b'd', Value::Number(n)) => if *n == 0.0 && n.is_sign_negative() { "-0".into() } else { number_text(*n) }.encode_utf16().collect(),
                        _ => missing(&format!("util.format with %{} of this value", c as char)),
                    });
                }
                _ => out.push(u),
            }
        }
    }
    for (i, v) in rest.enumerate() { if i > 0 || !out.is_empty() || matches!(cx.args.first(), Some(Value::String(_))) { out.push(b' ' as u16); } out.extend(shown(v)?); }
    Ok(js::units(&out))
}
pub fn exports() -> Completion {
    Ok(once("util", || { let o = js::object(); functions(&o, &[("inherits", 2, inherits), ("format", 0, format)]); fill(&o, "util"); o }))
}

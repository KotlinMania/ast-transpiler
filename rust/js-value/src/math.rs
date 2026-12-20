//! Math (ECMA-262, section 21.3), without the functions whose last digit the standard leaves to the engine.
use crate::object::{Call, Object, Prop};
use crate::realm::{methods, tagged};
use crate::value::*;

/// `a ** b`, where JavaScript and C differ: 1 to an infinite power is NaN. The standard leaves the last digit to the
/// engine; this one is the same on every platform.
pub fn pow(a: f64, b: f64) -> f64 { if b.is_nan() || (a.abs() == 1.0 && b.is_infinite()) { f64::NAN } else { libm::pow(a, b) } }
fn one(cx: &Call, f: fn(f64) -> f64) -> Completion { Ok(Value::Number(f(to_number(&cx.arg(0))?))) }
fn round(n: f64) -> f64 { if !n.is_finite() || n.fract() == 0.0 { return n; } let f = n.floor(); (if n - f >= 0.5 { f + 1.0 } else { f }).copysign(n) }
fn pick(cx: &Call, first: f64, better: fn(f64, f64) -> bool) -> Completion {
    let mut best = first;
    let all = cx.args.iter().map(to_number).collect::<Result<Vec<_>, _>>()?;
    for n in all { if n.is_nan() { return Ok(Value::Number(f64::NAN)); } if better(n, best) { best = n; } }
    Ok(Value::Number(best))
}
fn random(_: &Call) -> Completion {
    let mut b = [0u8; 8];
    getrandom::fill(&mut b).expect("the system gives random bytes");
    Ok(Value::Number((u64::from_le_bytes(b) >> 11) as f64 / 9007199254740992.0))
}
pub fn install(g: &Object) {
    let m = crate::object();
    g.put_prop(key("Math"), Prop::hidden(Value::Object(m.clone())));
    tagged(&m, "Math");
    use std::f64::consts::*;
    for (n, v) in [("E", E), ("LN10", LN_10), ("LN2", LN_2), ("LOG10E", LOG10_E), ("LOG2E", LOG2_E), ("PI", PI), ("SQRT1_2", FRAC_1_SQRT_2), ("SQRT2", SQRT_2)] { m.put_prop(key(n), Prop::fixed(Value::Number(v))); }
    methods(&m, &[
        ("abs", 1, |cx| one(cx, f64::abs)), ("ceil", 1, |cx| one(cx, f64::ceil)), ("floor", 1, |cx| one(cx, f64::floor)), ("trunc", 1, |cx| one(cx, f64::trunc)), ("round", 1, |cx| one(cx, round)), ("sqrt", 1, |cx| one(cx, f64::sqrt)),
        ("sign", 1, |cx| one(cx, |n| if n.is_nan() || n == 0.0 { n } else { n.signum() })), ("fround", 1, |cx| one(cx, |n| n as f32 as f64)), ("clz32", 1, |cx| one(cx, |n| wrap32(n).leading_zeros() as f64)),
        ("imul", 2, |cx| { let a = to_int32(&cx.arg(0))?; Ok(Value::Number(a.wrapping_mul(to_int32(&cx.arg(1))?) as f64)) }), ("pow", 2, |cx| crate::pow(&cx.arg(0), &cx.arg(1))), ("random", 0, random),
        ("max", 2, |cx| pick(cx, f64::NEG_INFINITY, |n, b| n > b || (n == 0.0 && b == 0.0 && b.is_sign_negative()))), ("min", 2, |cx| pick(cx, f64::INFINITY, |n, b| n < b || (n == 0.0 && b == 0.0 && n.is_sign_negative())))]);
}

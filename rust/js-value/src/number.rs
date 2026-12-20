//! Number, Boolean, and the functions on numbers that are global (ECMA-262, sections 19.2, 20.3 and 21.1).
use crate::object::{Call, Kind, Object, Prop};
use crate::realm::{constructor, methods, native, proto, throw};
use crate::value::*;
use crate::proto_from;

fn this(cx: &Call) -> Result<f64, Value> {
    match &cx.this { Value::Number(n) => return Ok(*n), Value::Object(o) => if let Kind::Number(n) = &o.0.kind { return Ok(*n); }, _ => {} }
    throw("TypeError", "Number.prototype.valueOf requires that 'this' be a Number")
}
fn this_bool(cx: &Call) -> Result<bool, Value> {
    match &cx.this { Value::Bool(b) => return Ok(*b), Value::Object(o) => if let Kind::Bool(b) = &o.0.kind { return Ok(*b); }, _ => {} }
    throw("TypeError", "Boolean.prototype.valueOf requires that 'this' be a Boolean")
}
fn parse_int(cx: &Call) -> Completion {
    let s = to_string(&cx.arg(0))?;
    let mut t = trim(s.units(), true, false);
    let minus = t.first() == Some(&45);
    if matches!(t.first(), Some(43 | 45)) { t = &t[1..]; }
    let mut radix = to_int32(&cx.arg(1))?;
    if radix != 0 && !(2..=36).contains(&radix) { return Ok(Value::Number(f64::NAN)); }
    if (radix == 0 || radix == 16) && t.len() > 1 && t[0] == 48 && matches!(t[1], 88 | 120) { t = &t[2..]; radix = 16; }
    if radix == 0 { radix = 10; }
    let end = t.iter().position(|&c| char::from_u32(c as u32).and_then(|c| c.to_digit(radix as u32)).is_none()).unwrap_or(t.len());
    Ok(Value::Number(match digits_of(&t[..end], radix as u32) { Some(n) => if minus { -n } else { n }, None => f64::NAN }))
}
fn parse_float(cx: &Call) -> Completion {
    let s = to_string(&cx.arg(0))?;
    // everything past the first character that is not ASCII cannot be part of a number
    let t = trim(s.units(), true, false);
    let t: String = t.iter().take_while(|&&c| c < 128).map(|&c| c as u8 as char).collect();
    let n = decimal_prefix(&t);
    Ok(Value::Number(if n == 0 { f64::NAN } else { decimal(&t[..n]) }))
}
/// `n` to `places` after the point, a half going away from zero. `{:.1100}` prints a number exactly.
fn fixed(n: f64, places: usize) -> String {
    let exact = format!("{:.1100}", n.abs());
    let (whole, frac) = exact.split_once('.').expect("a point");
    let mut d: Vec<u8> = whole.bytes().chain(frac.bytes().take(places)).map(|b| b - 48).collect();
    if frac.as_bytes()[places] >= b'5' {
        let mut i = d.len();
        loop { if i == 0 { d.insert(0, 1); break; } i -= 1; if d[i] == 9 { d[i] = 0; } else { d[i] += 1; break; } }
    }
    let mut s: String = d.iter().map(|b| (b + 48) as char).collect();
    if places > 0 { s.insert(s.len() - places, '.'); }
    if n < 0.0 { s.insert(0, '-'); }
    s
}
fn to_fixed(cx: &Call) -> Completion {
    let n = this(cx)?; let f = to_integer(&cx.arg(0))?;
    if !(0.0..=100.0).contains(&f) { return throw("RangeError", "toFixed() digits argument must be between 0 and 100"); }
    Ok(Value::from(if !n.is_finite() || n.abs() >= 1e21 { number_text(n) } else { fixed(n, f as usize) }))
}
/// The first `p` digits of `n` and its power of ten, a half going away from zero.
fn digits(n: f64, p: usize) -> (String, i32) {
    if n == 0.0 { return ("0".repeat(p), 0); }
    let exact = format!("{:.1100e}", n.abs());
    let (m, e) = exact.split_once('e').expect("an exponent");
    let all: Vec<u8> = m.bytes().filter(|b| *b != b'.').map(|b| b - 48).collect();
    let (mut d, mut e) = (all[..p].to_vec(), e.parse::<i32>().expect("an exponent"));
    if all[p] >= 5 {
        let mut i = p;
        loop { if i == 0 { d.insert(0, 1); d.pop(); e += 1; break; } i -= 1; if d[i] == 9 { d[i] = 0; } else { d[i] += 1; break; } }
    }
    (d.iter().map(|b| (b + 48) as char).collect(), e)
}
fn scientific(sign: &str, d: &str, e: i32) -> String { format!("{sign}{}{}{}e{}{}", &d[..1], if d.len() > 1 { "." } else { "" }, &d[1..], if e < 0 { '-' } else { '+' }, e.abs()) }
fn to_precision(cx: &Call) -> Completion {
    let n = this(cx)?;
    if cx.arg(0).is_undefined() { return Ok(Value::from(number_text(n))); }
    let p = to_integer(&cx.arg(0))?;
    if !n.is_finite() { return Ok(Value::from(number_text(n))); }
    if !(1.0..=100.0).contains(&p) { return throw("RangeError", "toPrecision() argument must be between 1 and 100"); }
    let (d, e) = digits(n, p as usize); let sign = if n < 0.0 { "-" } else { "" }; let p = p as i32;
    Ok(Value::from(if e < -6 || e >= p { scientific(sign, &d, e) } else if e == p - 1 { format!("{sign}{d}") } else if e >= 0 { format!("{sign}{}.{}", &d[..e as usize + 1], &d[e as usize + 1..]) } else { format!("{sign}0.{}{d}", "0".repeat((-e - 1) as usize)) }))
}
fn to_exponential(cx: &Call) -> Completion {
    let n = this(cx)?; let f = to_integer(&cx.arg(0))?;
    if !n.is_finite() { return Ok(Value::from(number_text(n))); }
    if !(0.0..=100.0).contains(&f) { return throw("RangeError", "toExponential() argument must be between 0 and 100"); }
    let sign = if n < 0.0 { "-" } else { "" };
    if cx.arg(0).is_undefined() {
        // as many digits as tell the number apart
        let s = format!("{:e}", n.abs()); let (m, e) = s.split_once('e').expect("an exponent");
        return Ok(Value::from(scientific(sign, &m.replace('.', ""), e.parse().expect("an exponent"))));
    }
    let (d, e) = digits(n, f as usize + 1);
    Ok(Value::from(scientific(sign, &d, e)))
}
/// V8's own way (`DoubleToRadixCString`): digits until the number is told from its neighbours.
fn radix_text(v: f64, radix: u32) -> String {
    let digit = |d: u32| char::from_digit(d, radix).expect("a digit");
    let n = v.abs(); let (mut whole, mut frac) = (n.floor(), n - n.floor());
    let mut after: Vec<u32> = vec![];
    let next = f64::from_bits(n.to_bits() + 1);
    let mut delta = (0.5 * (next - n)).max(f64::from_bits(1));
    if frac >= delta {
        loop {
            frac *= radix as f64; delta *= radix as f64;
            let d = frac as u32; after.push(d); frac -= d as f64;
            if (frac > 0.5 || (frac == 0.5 && d & 1 == 1)) && frac + delta > 1.0 {
                loop {
                    match after.pop() { None => { whole += 1.0; break; } Some(d) if d + 1 < radix => { after.push(d + 1); break; } Some(_) => {} }
                }
                break;
            }
            if frac < delta { break; }
        }
    }
    let mut before: Vec<char> = vec![];
    while whole.to_bits() >> 52 & 0x7ff > 1075 { whole /= radix as f64; before.push('0'); }
    loop { let r = whole % radix as f64; before.push(digit(r as u32)); whole = (whole - r) / radix as f64; if whole <= 0.0 { break; } }
    let mut s = String::from(if v < 0.0 { "-" } else { "" });
    s.extend(before.iter().rev());
    if !after.is_empty() { s.push('.'); s.extend(after.iter().map(|&d| digit(d))); }
    s
}
fn text(cx: &Call) -> Completion {
    let n = this(cx)?; let radix = if cx.arg(0).is_undefined() { 10.0 } else { to_integer(&cx.arg(0))? };
    if !(2.0..=36.0).contains(&radix) { return throw("RangeError", "toString() radix must be between 2 and 36"); }
    Ok(Value::from(if radix == 10.0 || !n.is_finite() { number_text(n) } else { radix_text(n, radix as u32) }))
}
fn whole(v: &Value) -> bool { matches!(v, Value::Number(n) if n.is_finite() && n.fract() == 0.0) }

pub fn install(g: &Object) {
    let c = constructor(g, "Number", 1, |cx| {
        let n = if cx.args.is_empty() { 0.0 } else { to_number(&cx.arg(0))? };
        if cx.new_target.is_undefined() { Ok(Value::Number(n)) } else { Ok(Value::Object(Object::new(Kind::Number(n), Some(proto_from(&cx.new_target, "Number")?)))) }
    });
    for (name, f) in [("parseInt", native("parseInt", 2, parse_int)), ("parseFloat", native("parseFloat", 1, parse_float))] { g.put_prop(key(name), Prop::hidden(f.clone())); c.put_prop(key(name), Prop::hidden(f)); }
    methods(g, &[("isNaN", 1, |cx| Ok(Value::Bool(to_number(&cx.arg(0))?.is_nan()))), ("isFinite", 1, |cx| Ok(Value::Bool(to_number(&cx.arg(0))?.is_finite())))]);
    methods(&c, &[("isFinite", 1, |cx| Ok(Value::Bool(matches!(cx.arg(0), Value::Number(n) if n.is_finite())))), ("isInteger", 1, |cx| Ok(Value::Bool(whole(&cx.arg(0))))),
        ("isNaN", 1, |cx| Ok(Value::Bool(matches!(cx.arg(0), Value::Number(n) if n.is_nan())))), ("isSafeInteger", 1, |cx| Ok(Value::Bool(whole(&cx.arg(0)) && matches!(cx.arg(0), Value::Number(n) if n.abs() <= 9007199254740991.0))))]);
    for (name, v) in [("MAX_VALUE", f64::MAX), ("MIN_VALUE", f64::from_bits(1)), ("NaN", f64::NAN), ("NEGATIVE_INFINITY", f64::NEG_INFINITY), ("POSITIVE_INFINITY", f64::INFINITY), ("MAX_SAFE_INTEGER", 9007199254740991.0), ("MIN_SAFE_INTEGER", -9007199254740991.0), ("EPSILON", f64::EPSILON)] { c.put_prop(key(name), Prop::fixed(Value::Number(v))); }
    methods(&proto("Number"), &[("toExponential", 1, to_exponential), ("toFixed", 1, to_fixed), ("toPrecision", 1, to_precision), ("toString", 1, text), ("valueOf", 0, |cx| Ok(Value::Number(this(cx)?)))]);
    constructor(g, "Boolean", 1, |cx| {
        let b = truthy(&cx.arg(0));
        if cx.new_target.is_undefined() { Ok(Value::Bool(b)) } else { Ok(Value::Object(Object::new(Kind::Bool(b), Some(proto_from(&cx.new_target, "Boolean")?)))) }
    });
    methods(&proto("Boolean"), &[("toString", 0, |cx| Ok(Value::from(if this_bool(cx)? { "true" } else { "false" }))), ("valueOf", 0, |cx| Ok(Value::Bool(this_bool(cx)?)))]);
}

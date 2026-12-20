//! Date (ECMA-262, section 21.4). Local time is there only when the program runs in UTC (`TZ=UTC`): the layer has no
//! table of time zones and stops on any other. `Date.parse` reads the standard's own formats, and stops on one that only
//! some engines read.
use crate::object::{Call, Kind, Object, Prop};
use crate::realm::{constructor, methods, missing, proto, throw, WellKnown};
use crate::value::*;
use crate::{call, get, proto_from, shown};
use std::cell::Cell;

const DAY: f64 = 86_400_000.0;
const DAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/// Days since 1970 of the first of a month, which may be past the end of the year.
fn days(year: f64, month: f64) -> f64 {
    let (y, m) = (year + (month / 12.0).floor(), month.rem_euclid(12.0));
    // years begin in March, so that a leap day is the last
    let (y, m) = if m < 2.0 { (y - 1.0, m + 10.0) } else { (y, m - 2.0) };
    let era = (y / 400.0).floor(); let of = y - era * 400.0;
    era * 146_097.0 + of * 365.0 + (of / 4.0).floor() - (of / 100.0).floor() + ((153.0 * m + 2.0) / 5.0).floor() - 719_468.0
}
/// Year, month (from 0), day of the month.
fn civil(t: f64) -> (f64, f64, f64) {
    let z = (t / DAY).floor() + 719_468.0; let era = (z / 146_097.0).floor(); let of = z - era * 146_097.0;
    let y = ((of - (of / 1460.0).floor() + (of / 36_524.0).floor() - (of / 146_096.0).floor()) / 365.0).floor();
    let d = of - (365.0 * y + (y / 4.0).floor() - (y / 100.0).floor()); let m = ((5.0 * d + 2.0) / 153.0).floor();
    let day = d - ((153.0 * m + 2.0) / 5.0).floor() + 1.0;
    let (year, month) = (y + era * 400.0, if m < 10.0 { m + 2.0 } else { m - 10.0 });
    (if month < 2.0 { year + 1.0 } else { year }, month, day)
}
fn whole(v: f64) -> f64 { if v.is_finite() { v.trunc() + 0.0 } else { f64::NAN } }
fn make_day(y: f64, m: f64, d: f64) -> f64 { let (y, m, d) = (whole(y), whole(m), whole(d)); if y.abs() > 400_000.0 || m.abs() > 5_000_000.0 || (y + m + d).is_nan() { f64::NAN } else { days(y, m) + d - 1.0 } }
fn make_time(h: f64, m: f64, s: f64, ms: f64) -> f64 { whole(h) * 3_600_000.0 + whole(m) * 60_000.0 + whole(s) * 1000.0 + whole(ms) }
fn clip(t: f64) -> f64 { if t.abs() <= 8.64e15 { t.trunc() + 0.0 } else { f64::NAN } }
/// What local time is, which has to be UTC.
fn local() { if !matches!(std::env::var("TZ").as_deref(), Ok("UTC" | "UTC0" | "Etc/UTC")) { missing("a time zone other than UTC (set TZ=UTC)"); } }
fn now() -> f64 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64) }
fn year_text(y: f64) -> String { if (0.0..=9999.0).contains(&y) { format!("{y:04}") } else { format!("{}{:06}", if y < 0.0 { '-' } else { '+' }, y.abs()) } }
fn clock(t: f64) -> (f64, f64, f64, f64) { let ms = t.rem_euclid(DAY) + 0.0; ((ms / 3_600_000.0).floor(), (ms / 60_000.0).floor() % 60.0, (ms / 1000.0).floor() % 60.0, ms % 1000.0) }
fn weekday(t: f64) -> usize { ((t / DAY).floor() + 4.0).rem_euclid(7.0) as usize }
fn date_text(t: f64) -> String { let (y, m, d) = civil(t); format!("{} {} {d:02} {}{:04}", DAYS[weekday(t)], MONTHS[m as usize], if y < 0.0 { "-" } else { "" }, y.abs()) }
fn time_text(t: f64) -> String { let (h, m, s, _) = clock(t); format!("{h:02}:{m:02}:{s:02} GMT+0000 (Coordinated Universal Time)") }
fn full(t: f64) -> String { if t.is_nan() { return "Invalid Date".into(); } local(); format!("{} {}", date_text(t), time_text(t)) }
fn utc(t: f64) -> String { let ((y, m, d), (h, n, s, _)) = (civil(t), clock(t)); format!("{}, {d:02} {} {}{:04} {h:02}:{n:02}:{s:02} GMT", DAYS[weekday(t)], MONTHS[m as usize], if y < 0.0 { "-" } else { "" }, y.abs()) }
fn iso(t: f64) -> String { let ((y, m, d), (h, n, s, ms)) = (civil(t), clock(t)); format!("{}-{:02}-{d:02}T{h:02}:{n:02}:{s:02}.{ms:03}Z", year_text(y), m + 1.0) }

/// Reads digits off the front.
struct Text<'a>(&'a [u8]);
impl Text<'_> {
    fn digits(&mut self, n: usize) -> Option<f64> { let d = self.0.get(..n)?; if !d.iter().all(u8::is_ascii_digit) { return None; } self.0 = &self.0[n..]; std::str::from_utf8(d).ok()?.parse().ok() }
    fn is(&mut self, c: &str) -> bool { if self.0.starts_with(c.as_bytes()) { self.0 = &self.0[c.len()..]; true } else { false } }
}
/// The standard's own format. V8 takes any day up to the 31st, and one the month does not have runs on into the next.
fn parse_iso(s: &str) -> Option<f64> {
    let mut t = Text(s.as_bytes());
    let y = if t.is("+") { t.digits(6)? } else if t.is("-") { let y = t.digits(6)?; if y == 0.0 { return None; } -y } else { t.digits(4)? };
    let (mut m, mut d) = (1.0, 1.0);
    if t.is("-") { m = t.digits(2)?; if t.is("-") { d = t.digits(2)?; } }
    let (mut h, mut n, mut sec, mut ms, mut offset, mut timed) = (0.0, 0.0, 0.0, 0.0, None, false);
    if t.is("T") {
        timed = true;
        h = t.digits(2)?; if !t.is(":") { return None; } n = t.digits(2)?;
        if t.is(":") { sec = t.digits(2)?; if t.is(".") { let c = t.0.iter().take_while(|c| c.is_ascii_digit()).count(); if c == 0 { return None; } let f = t.digits(c.min(3))?; ms = f * [1.0, 100.0, 10.0, 1.0][c.min(3)]; if c > 3 { t.digits(c - 3)?; } } }
        if t.is("Z") { offset = Some(0.0); } else if let Some(sign) = t.is("+").then_some(1.0).or_else(|| t.is("-").then_some(-1.0)) { let a = t.digits(2)?; if !t.is(":") { return None; } let b = t.digits(2)?; if a > 23.0 || b > 59.0 { return None; } offset = Some(sign * (a * 60.0 + b)); }
    }
    if !t.0.is_empty() || !(1.0..=12.0).contains(&m) || !(1.0..=31.0).contains(&d) || h > 24.0 || n > 59.0 || sec > 59.0 || h == 24.0 && n + sec + ms > 0.0 { return None; }
    if timed && offset.is_none() { local(); }
    Some(clip(make_day(y, m - 1.0, d) * DAY + make_time(h, n, sec, ms) - offset.unwrap_or(0.0) * 60_000.0))
}
/// What `toString` and `toUTCString` print.
fn parse_printed(s: &str) -> Option<f64> {
    let p: Vec<&str> = s.split(' ').collect();
    let month = |m: &str| MONTHS.iter().position(|x| *x == m).map(|i| i as f64);
    let time = |t: &str| { let x: Vec<f64> = t.split(':').map(|x| if x.len() == 2 { x.parse().ok() } else { None }).collect::<Option<_>>()?; (x.len() == 3).then(|| make_time(x[0], x[1], x[2], 0.0)) };
    let year = |y: &str| y.strip_prefix('-').unwrap_or(y).bytes().all(|c| c.is_ascii_digit()).then(|| y.parse::<f64>().ok()).flatten();
    if p.len() == 6 && p[0].ends_with(',') && p[5] == "GMT" { return Some(clip(make_day(year(p[3])?, month(p[2])?, p[1].parse().ok()?) * DAY + time(p[4])?)); }
    if p.len() >= 6 && DAYS.contains(&p[0]) && p[5].starts_with("GMT") && p[5].len() == 8 { let o: f64 = p[5][4..].parse().ok()?; let o = ((o / 100.0).trunc() * 60.0 + o % 100.0) * if p[5].as_bytes()[3] == b'-' { -1.0 } else { 1.0 }; return Some(clip(make_day(year(p[3])?, month(p[1])?, p[2].parse().ok()?) * DAY + time(p[4])? - o * 60_000.0)); }
    if p.len() == 4 && DAYS.contains(&p[0]) { local(); return Some(clip(make_day(year(p[3])?, month(p[1])?, p[2].parse().ok()?) * DAY)); }
    None
}
fn parse(s: &JsString) -> f64 {
    let s = s.text();
    if let Some(t) = parse_iso(&s).or_else(|| parse_printed(&s)) { return t; }
    // an engine may read more than the standard asks for, but never a date with no digits
    if !s.bytes().any(|c| c.is_ascii_digit()) { return f64::NAN; }
    missing(&format!("Date.parse of a text in no format of the standard ({s:?})"))
}
fn parts(args: &[Value]) -> Result<f64, Value> {
    let mut n = [f64::NAN, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0];
    for (i, v) in args.iter().take(7).enumerate() { n[i] = to_number(v)?; }
    if (0.0..=99.0).contains(&n[0].trunc()) { n[0] = 1900.0 + n[0].trunc(); }
    Ok(clip(make_day(n[0], n[1], n[2]) * DAY + make_time(n[3], n[4], n[5], n[6])))
}
fn new(cx: &Call) -> Completion {
    if cx.new_target.is_undefined() { return Ok(Value::from(full(now()))); }
    let t = match cx.args.len() {
        0 => now(),
        1 => match cx.arg(0).as_object().map(|o| &o.0.kind) { Some(Kind::Date(t)) => t.get(), _ => match to_primitive(&cx.arg(0), Hint::Default)? { Value::String(s) => parse(&s), v => clip(to_number(&v)?) } },
        _ => { let t = parts(&cx.args)?; if !t.is_nan() { local(); } t }
    };
    Ok(Value::Object(Object::new(Kind::Date(Cell::new(t)), Some(proto_from(&cx.new_target, "Date")?))))
}
fn held(cx: &Call) -> Result<&Cell<f64>, Value> { match &cx.this { Value::Object(o) => if let Kind::Date(t) = &o.0.kind { return Ok(t); }, _ => {} } throw("TypeError", "this is not a Date object.") }
/// One part of a date: year, month, day, weekday, hours, minutes, seconds, milliseconds.
fn part(cx: &Call, utc: bool, i: usize) -> Completion {
    let t = held(cx)?.get(); if t.is_nan() { return Ok(Value::Number(t)); }
    if !utc { local(); }
    let ((y, m, d), (h, n, s, ms)) = (civil(t), clock(t));
    Ok(Value::Number([y, m, d, weekday(t) as f64, h, n, s, ms][i]))
}
/// Set the parts from `from` on to the arguments there are, at most `most`.
fn set(cx: &Call, utc: bool, from: usize, most: usize) -> Completion {
    let cell = held(cx)?; let was = cell.get();
    if !utc { local(); }
    let given: Vec<f64> = cx.args.iter().take(most).map(to_number).collect::<Result<_, _>>()?;
    let t = if was.is_nan() && from == 0 { 0.0 } else { was };
    if t.is_nan() { return Ok(Value::Number(t)); }
    let ((y, m, d), (h, n, s, ms)) = (civil(t), clock(t)); let mut p = [y, m, d, h, n, s, ms];
    if given.is_empty() { p[from] = f64::NAN; }
    for (i, v) in given.into_iter().enumerate() { p[from + i] = v; }
    let t = clip(make_day(p[0], p[1], p[2]) * DAY + make_time(p[3], p[4], p[5], p[6]));
    cell.set(t); Ok(Value::Number(t))
}
fn text(cx: &Call, f: fn(f64) -> String, here: bool) -> Completion { let t = held(cx)?.get(); if t.is_nan() { return Ok(Value::from("Invalid Date")); } if here { local(); } Ok(Value::from(f(t))) }

pub fn install(g: &Object) {
    let c = constructor(g, "Date", 7, new);
    methods(&c, &[("now", 0, |_| Ok(Value::Number(now()))), ("parse", 1, |cx| Ok(Value::Number(parse(&to_string(&cx.arg(0))?)))), ("UTC", 7, |cx| Ok(Value::Number(parts(&cx.args)?)))]);
    let p = proto("Date");
    macro_rules! parts { ($($i:literal $here:literal $utc:literal),*) => { methods(&p, &[$(($here, 0, |cx| part(cx, false, $i)), ($utc, 0, |cx| part(cx, true, $i))),*]) } }
    parts!(0 "getFullYear" "getUTCFullYear", 1 "getMonth" "getUTCMonth", 2 "getDate" "getUTCDate", 3 "getDay" "getUTCDay", 4 "getHours" "getUTCHours", 5 "getMinutes" "getUTCMinutes", 6 "getSeconds" "getUTCSeconds", 7 "getMilliseconds" "getUTCMilliseconds");
    macro_rules! sets { ($($i:literal $n:literal $here:literal $utc:literal),*) => { methods(&p, &[$(($here, $n, |cx| set(cx, false, $i, $n)), ($utc, $n, |cx| set(cx, true, $i, $n))),*]) } }
    sets!(0 3 "setFullYear" "setUTCFullYear", 1 2 "setMonth" "setUTCMonth", 2 1 "setDate" "setUTCDate", 3 4 "setHours" "setUTCHours", 4 3 "setMinutes" "setUTCMinutes", 5 2 "setSeconds" "setUTCSeconds", 6 1 "setMilliseconds" "setUTCMilliseconds");
    methods(&p, &[("getTime", 0, |cx| Ok(Value::Number(held(cx)?.get()))), ("valueOf", 0, |cx| Ok(Value::Number(held(cx)?.get()))),
        ("getTimezoneOffset", 0, |cx| { let t = held(cx)?.get(); if t.is_nan() { return Ok(Value::Number(t)); } local(); Ok(Value::Number(0.0)) }),
        ("setTime", 1, |cx| { held(cx)?; let t = clip(to_number(&cx.arg(0))?); held(cx)?.set(t); Ok(Value::Number(t)) }),
        ("toString", 0, |cx| text(cx, full, true)), ("toDateString", 0, |cx| text(cx, date_text, true)), ("toTimeString", 0, |cx| text(cx, time_text, true)), ("toUTCString", 0, |cx| text(cx, utc, false)),
        ("toISOString", 0, |cx| { let t = held(cx)?.get(); if t.is_nan() { return throw("RangeError", "Invalid time value"); } Ok(Value::from(iso(t))) }),
        ("toJSON", 1, |cx| {
            let o = Value::Object(to_object(&cx.this)?);
            if matches!(to_primitive(&o, Hint::Number)?, Value::Number(n) if !n.is_finite()) { return Ok(Value::Null); }
            let f = get(&o, "toISOString")?; if !f.is_callable() { return throw("TypeError", "toISOString is not a function"); }
            call(&f, &o, vec![])
        })]);
    let to = crate::realm::native("[Symbol.toPrimitive]", 1, |cx| {
        if cx.this.as_object().is_none() { return throw("TypeError", &format!("Date.prototype[Symbol.toPrimitive] called on non-object {}", shown(&cx.this))); }
        let hint = match cx.arg(0) { Value::String(s) if matches!(s.text().as_str(), "string" | "default") => Hint::String, Value::String(s) if s.text() == "number" => Hint::Number, v => return throw("TypeError", &format!("Invalid hint: {}", shown(&v))) };
        ordinary_to_primitive(&cx.this, hint)
    });
    p.put_prop(WellKnown::ToPrimitive.key(), Prop::read_only(to));
}

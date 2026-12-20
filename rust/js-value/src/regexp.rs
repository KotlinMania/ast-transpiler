//! RegExp (ECMA-262, section 22.2). The matching is the `regress` crate's. An object that answers for a regular
//! expression with an `exec` of its own is not for this layer, which stops on it.
use crate::array::{create, iterator};
use crate::object::{Call, Kind, Object, Prop};
use crate::realm::{constructor, getter, methods, missing, proto, throw};
use crate::value::*;
use crate::{array, call, get, get_key, proto_from, put, shown};
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

#[derive(Clone)]
pub struct Pattern { regex: Rc<regress::Regex>, source: JsString, flags: JsString }
/// What RegExp starts with, whatever a program puts in its place.
fn own(name: &str) -> Value { OWN.with(|o| o.borrow().iter().find(|(n, _)| *n == name).map(|(_, v)| v.clone())).expect("one of RegExp's own") }
thread_local! { static OWN: RefCell<Vec<(&'static str, Value)>> = const { RefCell::new(vec![]) }; }
thread_local! { static COMPILED: RefCell<HashMap<(JsString, JsString), Rc<regress::Regex>>> = RefCell::new(HashMap::new()); }

fn compile(source: &JsString, flags: &JsString) -> Result<Pattern, Value> {
    let f = flags.text();
    if f.chars().enumerate().any(|(i, c)| !"dgimsuvy".contains(c) || f[..i].contains(c)) || (f.contains('u') && f.contains('v')) { return throw("SyntaxError", &format!("Invalid flags supplied to RegExp constructor '{f}'")); }
    let k = (source.clone(), flags.clone());
    if let Some(regex) = COMPILED.with(|c| c.borrow().get(&k).cloned()) { return Ok(Pattern { regex, source: k.0, flags: k.1 }); }
    let unicode = f.contains(['u', 'v']);
    let known: String = f.chars().filter(|c| "imsuv".contains(*c)).collect();
    // without `u` a pattern is a run of units, as the text is
    if unicode { known_escapes(source)?; }
    let points: Vec<u32> = if unicode { char::decode_utf16(source.units().iter().copied()).map(|r| r.map_or_else(|e| e.unpaired_surrogate() as u32, |c| c as u32)).collect() } else { by_units(source) };
    match regress::Regex::from_unicode(points.into_iter(), known.as_str()) {
        Ok(r) => { let regex = Rc::new(r); COMPILED.with(|c| c.borrow_mut().insert(k.clone(), regex.clone())); Ok(Pattern { regex, source: k.0, flags: k.1 }) }
        Err(e) => throw("SyntaxError", &format!("Invalid regular expression: /{}/{f}: {e}", source.text())),
    }
}
/// With `u` or `v`, a backslash before a letter that means nothing is an error. `regress` takes `\A` and others.
fn known_escapes(source: &JsString) -> Result<(), Value> {
    let mut u = source.units().iter();
    while let Some(c) = u.next() {
        if *c != 92 { continue; }
        if let Some(c) = u.next().and_then(|&c| char::from_u32(c as u32)) { if c.is_ascii_alphabetic() && !"bBcdDfknpPqrsStuvwWx".contains(c) { return throw("SyntaxError", &format!("Invalid regular expression: /{}/: Invalid escape", source.text())); } }
    }
    Ok(())
}
/// The pattern unit by unit, but for a group's name, which is made of whole characters.
fn by_units(source: &JsString) -> Vec<u32> {
    let (u, mut out, mut i, mut name) = (source.units(), vec![], 0, false);
    while i < u.len() {
        if name && (0xD800..0xDC00).contains(&u[i]) && u.get(i + 1).is_some_and(|c| (0xDC00..0xE000).contains(c)) { out.push(0x10000 + ((u[i] as u32 - 0xD800) << 10) + (u[i + 1] as u32 - 0xDC00)); i += 2; continue; }
        if u[i] == 62 { name = false; }
        if u[i] == 60 && (i >= 2 && u[i - 2..i] == [40, 63] && !matches!(u.get(i + 1), Some(33 | 61)) || i >= 2 && u[i - 2..i] == [92, 107]) { name = true; }
        out.push(u[i] as u32); i += 1;
    }
    out
}
pub fn create_in(source: &JsString, flags: &JsString, on: Object) -> Completion {
    let o = Object::new(Kind::RegExp(RefCell::new(compile(source, flags)?)), Some(on));
    o.put_prop(key("lastIndex"), Prop::Data { value: Value::Number(0.0), writable: true, enumerable: false, configurable: false });
    Ok(Value::Object(o))
}
/// A regular expression literal.
pub fn literal_of(source: &JsString, flags: &JsString) -> Completion { create_in(source, flags, proto("RegExp")) }
fn pattern(v: &Value) -> Option<Pattern> { match v.as_object().map(|o| &o.0.kind) { Some(Kind::RegExp(p)) => Some(p.borrow().clone()), _ => None } }
pub fn is_regexp(v: &Value) -> Result<bool, Value> {
    if v.as_object().is_none() { return Ok(false); }
    let m = get_key(v, &crate::realm::WellKnown::Match.key())?;
    Ok(if m.is_undefined() { pattern(v).is_some() } else { truthy(&m) })
}
fn new(cx: &Call) -> Completion {
    let (p, f) = (cx.arg(0), cx.arg(1));
    let like = is_regexp(&p)?;
    let mut target = cx.new_target.clone();
    if target.is_undefined() {
        target = Value::Object(cx.callee.clone());
        if like && f.is_undefined() && strict_equals(&get(&p, "constructor")?, &target) { return Ok(p); }
    }
    let (source, flags) = if let Some(old) = pattern(&p) { (Value::String(old.source), if f.is_undefined() { Value::String(old.flags) } else { f }) }
        else if like { (get(&p, "source")?, if f.is_undefined() { get(&p, "flags")? } else { f }) } else { (p, f) };
    let on = proto_from(&target, "RegExp")?;
    let text = |v: Value| if v.is_undefined() { Ok(JsString::from("")) } else { to_string(&v) };
    let source = text(source)?;
    create_in(&source, &text(flags)?, on)
}
/// The source as a literal would spell it: a bare `/` or line end is escaped, and nothing is `(?:)`.
fn literal(s: &JsString) -> JsString {
    if s.is_empty() { return JsString::from("(?:)"); }
    let (mut out, mut class, mut escaped) = (Vec::with_capacity(s.len()), false, false);
    for &c in s.units() {
        match c {
            47 if !escaped && !class => out.extend([92, 47]),
            10 | 13 | 0x2028 | 0x2029 => { if !escaped { out.push(92); } out.extend(match c { 10 => "n", 13 => "r", 0x2028 => "u2028", _ => "u2029" }.encode_utf16()); }
            _ => out.push(c),
        }
        if !escaped { if c == 91 { class = true; } else if c == 93 { class = false; } }
        escaped = c == 92 && !escaped;
    }
    JsString::from(out)
}

struct Found { at: usize, end: usize, groups: Vec<Option<(usize, usize)>>, names: Vec<(String, Option<(usize, usize)>)> }
/// Inside a pair, a search with `u` starts at the pair.
fn begin(p: &Pattern, s: &JsString, from: usize) -> usize {
    let u = s.units();
    if from > 0 && from < u.len() && (0xDC00..0xE000).contains(&u[from]) && (0xD800..0xDC00).contains(&u[from - 1]) && p.flags.units().iter().any(|c| matches!(c, 117 | 118)) { from - 1 } else { from }
}
fn search(p: &Pattern, s: &JsString, from: usize) -> Option<Found> {
    let unicode = p.flags.units().iter().any(|c| matches!(c, 117 | 118));
    let from = begin(p, s, from);
    let m = if unicode { p.regex.find_from_utf16(s.units(), from).next() } else { p.regex.find_from_ucs2(s.units(), from).next() }?;
    let pair = |r: std::ops::Range<usize>| (r.start, r.end);
    let mut names: Vec<(String, Option<(usize, usize)>)> = vec![];
    for (n, r) in m.named_groups() { match names.iter_mut().find(|(x, _)| x == n) { Some((_, old)) => if old.is_none() { *old = r.map(pair); }, None => names.push((n.to_string(), r.map(pair))) } }
    Some(Found { at: m.start(), end: m.end(), groups: m.groups().skip(1).map(|g| g.map(pair)).collect(), names })
}
/// RegExpBuiltinExec: the match, with `lastIndex` read and moved as the standard says.
fn run(r: &Value, s: &JsString) -> Result<Option<Found>, Value> {
    let Some(p) = pattern(r) else { return throw("TypeError", &format!("Receiver is not a RegExp: {}", shown(r))) };
    let last = to_length(&get(r, "lastIndex")?)?;
    let has = |c: u16| p.flags.units().contains(&c);
    let (global, sticky) = (has(103), has(121));
    let from = if global || sticky { last } else { 0.0 };
    let found = if from > s.len() as f64 { None } else { search(&p, s, from as usize).filter(|f| !sticky || f.at == begin(&p, s, from as usize)) };
    if global || sticky { put(r, "lastIndex", Value::from(found.as_ref().map_or(0, |f| f.end)))?; }
    Ok(found)
}
fn part(s: &JsString, r: Option<(usize, usize)>) -> Value { r.map_or(Value::Undefined, |(a, b)| Value::String(s.slice(a, b))) }
fn named(f: &Found, s: &JsString) -> Value {
    if f.names.is_empty() { return Value::Undefined; }
    let o = Object::new(Kind::Ordinary, None);
    for (n, r) in &f.names { o.add(Key::String(JsString::from(n.as_str())), part(s, *r)); }
    Value::Object(o)
}
fn result(f: &Found, s: &JsString) -> Completion {
    let a = array(std::iter::once(Some((f.at, f.end))).chain(f.groups.iter().copied()).map(|r| part(s, r)).collect());
    let o = to_object(&a)?;
    create(&o, &key("index"), Value::from(f.at))?; create(&o, &key("input"), Value::String(s.clone()))?; create(&o, &key("groups"), named(f, s))?;
    Ok(a)
}
fn exec(cx: &Call) -> Completion {
    if let Some(p) = pattern(&cx.this) { if p.flags.units().contains(&100) { missing("the `d` flag of a regular expression"); } }
    else { return throw("TypeError", &format!("Method RegExp.prototype.exec called on incompatible receiver {}", shown(&cx.this))); }
    let s = to_string(&cx.arg(0))?;
    match run(&cx.this, &s)? { Some(f) => result(&f, &s), None => Ok(Value::Null) }
}
/// RegExpExec, for a regular expression that has the language's own `exec`.
fn step(r: &Value, s: &JsString) -> Result<Option<Found>, Value> {
    if r.as_object().is_none() { return throw("TypeError", &format!("Receiver is not an object: {}", shown(r))); }
    let f = get(r, "exec")?;
    if f.is_callable() && !strict_equals(&f, &own("exec")) { missing("a regular expression with an `exec` of its own"); }
    run(r, s)
}
/// Past an empty match: one place on, or a whole pair with `u`.
fn after(s: &JsString, i: usize, unicode: bool) -> usize {
    let u = s.units();
    if unicode && i + 1 < u.len() && (0xD800..0xDC00).contains(&u[i]) && (0xDC00..0xE000).contains(&u[i + 1]) { i + 2 } else { i + 1 }
}
/// Every match of one with `g`, or the one match of one without.
fn all(r: &Value, s: &JsString, each: &mut dyn FnMut(Found) -> Result<(), Value>) -> Result<bool, Value> {
    let flags = to_string(&get(r, "flags")?)?;
    let has = |c: u16| flags.units().contains(&c);
    if !has(103) { if let Some(f) = step(r, s)? { each(f)?; } return Ok(false); }
    put(r, "lastIndex", Value::Number(0.0))?;
    while let Some(f) = step(r, s)? {
        if f.at == f.end { let i = to_length(&get(r, "lastIndex")?)? as usize; put(r, "lastIndex", Value::from(after(s, i, has(117) || has(118))))?; }
        each(f)?;
    }
    Ok(true)
}
fn match_(cx: &Call) -> Completion {
    let s = to_string(&cx.arg(0))?;
    let (mut found, mut one) = (vec![], Value::Null);
    let global = all(&cx.this, &s, &mut |f| { one = result(&f, &s)?; found.push(part(&s, Some((f.at, f.end)))); Ok(()) })?;
    Ok(if !global { one } else if found.is_empty() { Value::Null } else { array(found) })
}
fn match_all(cx: &Call) -> Completion {
    if cx.this.as_object().is_none() { return throw("TypeError", &format!("Receiver is not an object: {}", shown(&cx.this))); }
    let s = to_string(&cx.arg(0))?;
    let by = own_constructor(&cx.this)?;
    let flags = Value::String(to_string(&get(&cx.this, "flags")?)?);
    let r = crate::construct(&by, vec![cx.this.clone(), flags.clone()])?;
    put(&r, "lastIndex", Value::Number(to_length(&get(&cx.this, "lastIndex")?)?))?;
    let flags = to_string(&flags)?; let has = move |c: u16| flags.units().contains(&c);
    let done = std::cell::Cell::new(false);
    Ok(iterator("RegExpStringIterator", move || {
        if done.get() { return Ok(None); }
        let Some(f) = step(&r, &s)? else { done.set(true); return Ok(None) };
        if !has(103) { done.set(true); }
        else if f.at == f.end { let i = to_length(&get(&r, "lastIndex")?)? as usize; put(&r, "lastIndex", Value::from(after(&s, i, has(117) || has(118))))?; }
        result(&f, &s).map(Some)
    }))
}
fn own_constructor(r: &Value) -> Completion {
    let c = get(r, "constructor")?; let plain = own("constructor");
    if c.is_undefined() { return Ok(plain); }
    if c.as_object().is_none() { return throw("TypeError", "The .constructor property is not an object"); }
    let s = get_key(&c, &crate::realm::WellKnown::Species.key())?;
    Ok(if s.is_nullish() { plain } else { s })
}
/// GetSubstitution: `$1`, `$&` and the rest in the replacement text.
pub fn substitute(to: &JsString, s: &JsString, at: usize, end: usize, groups: &[Option<(usize, usize)>], names: &Value) -> Result<JsString, Value> {
    let (u, mut out, mut i) = (to.units(), Vec::new(), 0);
    let digit = |i: usize| u.get(i).filter(|c| (48..58).contains(*c)).map(|c| (*c - 48) as usize);
    while i < u.len() {
        if u[i] != 36 || i + 1 == u.len() { out.push(u[i]); i += 1; continue; }
        match u[i + 1] {
            36 => { out.push(36); i += 2; }
            38 => { out.extend(&s.units()[at..end]); i += 2; }
            96 => { out.extend(&s.units()[..at]); i += 2; }
            39 => { out.extend(&s.units()[end.min(s.len())..]); i += 2; }
            60 if !names.is_undefined() => match u[i..].iter().position(|&c| c == 62) {
                None => { out.push(36); i += 1; }
                Some(n) => { let v = get_key(names, &Key::String(JsString::new(&u[i + 2..i + n])))?; if !v.is_undefined() { out.extend(to_string(&v)?.units()); } i += n + 1; }
            },
            _ => {
                let one = digit(i + 1); let two = one.and_then(|a| digit(i + 2).map(|b| a * 10 + b));
                let pick = two.filter(|n| (1..=groups.len()).contains(n)).map(|n| (n, 3)).or(one.filter(|n| (1..=groups.len()).contains(n)).map(|n| (n, 2)));
                match pick { Some((n, w)) => { if let Some((a, b)) = groups[n - 1] { out.extend(&s.units()[a..b]); } i += w; } None => { out.push(36); i += 1; } }
            }
        }
    }
    Ok(JsString::from(out))
}
fn replace(cx: &Call) -> Completion {
    let s = to_string(&cx.arg(0))?;
    let with = cx.arg(1);
    let text = if with.is_callable() { None } else { Some(to_string(&with)?) };
    let mut found = vec![];
    all(&cx.this, &s, &mut |f| { found.push(f); Ok(()) })?;
    let (mut out, mut next) = (Vec::<u16>::new(), 0);
    for f in found {
        let names = named(&f, &s);
        let new = match &text {
            Some(t) => substitute(t, &s, f.at, f.end, &f.groups, &names)?,
            None => {
                let mut args: Vec<Value> = std::iter::once(Some((f.at, f.end))).chain(f.groups.iter().copied()).map(|r| part(&s, r)).collect();
                args.push(Value::from(f.at)); args.push(Value::String(s.clone()));
                if !names.is_undefined() { args.push(names); }
                to_string(&call(&with, &Value::Undefined, args)?)?
            }
        };
        if f.at >= next { out.extend(&s.units()[next..f.at]); out.extend(new.units()); next = f.end; }
    }
    out.extend(&s.units()[next..]);
    Ok(Value::String(JsString::from(out)))
}
fn search_(cx: &Call) -> Completion {
    let s = to_string(&cx.arg(0))?;
    let was = get(&cx.this, "lastIndex")?;
    if !same_value(&was, &Value::Number(0.0)) { put(&cx.this, "lastIndex", Value::Number(0.0))?; }
    let f = step(&cx.this, &s)?;
    if !same_value(&get(&cx.this, "lastIndex")?, &was) { put(&cx.this, "lastIndex", was)?; }
    Ok(Value::Number(f.map_or(-1.0, |f| f.at as f64)))
}
fn split(cx: &Call) -> Completion {
    let s = to_string(&cx.arg(0))?;
    if cx.this.as_object().is_none() { return throw("TypeError", &format!("Receiver is not an object: {}", shown(&cx.this))); }
    if !strict_equals(&get(&cx.this, "exec")?, &own("exec")) { missing("a regular expression with an `exec` of its own"); }
    let Some(p) = pattern(&cx.this) else { missing("split by something that is not a regular expression") };
    if !strict_equals(&own_constructor(&cx.this)?, &own("constructor")) { missing("a regular expression with a constructor of its own"); }
    let limit = if cx.arg(1).is_undefined() { u32::MAX } else { to_int32(&cx.arg(1))? as u32 } as usize;
    if limit == 0 { return Ok(array(vec![])); }
    if s.is_empty() { return Ok(array(if search(&p, &s, 0).is_some() { vec![] } else { vec![Value::String(s)] })); }
    let unicode = p.flags.units().iter().any(|c| matches!(c, 117 | 118));
    let (mut out, mut last, mut q) = (vec![], 0, 0);
    while q < s.len() {
        let Some(f) = search(&p, &s, q) else { break };
        if f.at >= s.len() { break; }
        if f.end == last || f.end == f.at && f.at == last { q = after(&s, f.at.max(q), unicode); continue; }
        out.push(Value::String(s.slice(last, f.at)));
        if out.len() == limit { return Ok(array(out)); }
        last = f.end;
        for g in &f.groups { out.push(part(&s, *g)); if out.len() == limit { return Ok(array(out)); } }
        q = if f.end == f.at { after(&s, f.end, unicode) } else { f.end };
    }
    out.push(Value::String(s.slice(last, s.len())));
    Ok(array(out))
}
fn flags(cx: &Call) -> Completion {
    if cx.this.as_object().is_none() { return throw("TypeError", &format!("RegExp.prototype.flags getter called on non-object {}", shown(&cx.this))); }
    let mut out = String::new();
    for (name, c) in [("hasIndices", 'd'), ("global", 'g'), ("ignoreCase", 'i'), ("multiline", 'm'), ("dotAll", 's'), ("unicode", 'u'), ("unicodeSets", 'v'), ("sticky", 'y')] { if truthy(&get(&cx.this, name)?) { out.push(c); } }
    Ok(Value::from(out))
}
fn flag(cx: &Call, c: u16) -> Completion {
    if let Some(p) = pattern(&cx.this) { return Ok(Value::Bool(p.flags.units().contains(&c))); }
    if cx.this.as_object().is_some_and(|o| o.same(&proto("RegExp"))) { Ok(Value::Undefined) } else { throw("TypeError", &format!("RegExp flag getter called on non-RegExp object: {}", shown(&cx.this))) }
}
pub fn install(g: &Object) {
    let c = constructor(g, "RegExp", 2, new);
    getter(&c, "@@species", |cx| Ok(cx.this.clone()));
    let p = proto("RegExp");
    methods(&p, &[("exec", 1, exec), ("test", 1, |cx| { let s = to_string(&cx.arg(0))?; Ok(Value::Bool(step(&cx.this, &s)?.is_some())) }),
        ("toString", 0, |cx| { if cx.this.as_object().is_none() { return throw("TypeError", "RegExp.prototype.toString requires that 'this' be a JSReceiver"); } let s = to_string(&get(&cx.this, "source")?)?; Ok(crate::concat(&[JsString::from("/"), s, JsString::from("/"), to_string(&get(&cx.this, "flags")?)?])) }),
        ("@@match", 1, match_), ("@@matchAll", 1, match_all), ("@@replace", 2, replace), ("@@search", 1, search_), ("@@split", 2, split)]);
    OWN.with(|o| *o.borrow_mut() = vec![("exec", p.raw(&key("exec"))), ("constructor", Value::Object(c.clone()))]);
    getter(&p, "flags", flags);
    getter(&p, "source", |cx| if let Some(p) = pattern(&cx.this) { Ok(Value::String(literal(&p.source))) } else if cx.this.as_object().is_some_and(|o| o.same(&proto("RegExp"))) { Ok(Value::from("(?:)")) } else { throw("TypeError", &format!("RegExp.prototype.source getter called on non-RegExp object {}", shown(&cx.this))) });
    for (name, f) in [("hasIndices", (|cx| flag(cx, 100)) as fn(&Call) -> Completion), ("global", |cx| flag(cx, 103)), ("ignoreCase", |cx| flag(cx, 105)), ("multiline", |cx| flag(cx, 109)), ("dotAll", |cx| flag(cx, 115)), ("unicode", |cx| flag(cx, 117)), ("unicodeSets", |cx| flag(cx, 118)), ("sticky", |cx| flag(cx, 121))] { getter(&p, name, f); }
}

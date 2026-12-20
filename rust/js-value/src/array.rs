//! Array (ECMA-262, section 23.1).
use crate::object::{Call, Desc, Kind, Object, Prop};
use crate::realm::{constructor, getter, methods, missing, proto, tagged, throw, WellKnown};
use crate::value::*;
use crate::{array, call, construct, get_key};
use std::cell::{Cell, RefCell};

pub fn length(o: &Object) -> Result<f64, Value> {
    if let Kind::Array(e) = &o.0.kind { return Ok(e.borrow().items.len() as f64); }
    to_length(&o.at("length")?)
}
fn index(i: f64) -> Key { if i < 4294967295.0 { Key::index(i as usize) } else { Key::String(JsString::from(number_text(i))) } }
pub fn item(o: &Object, i: f64) -> Completion {
    if let Kind::Array(e) = &o.0.kind { if let Some(Some(v)) = e.borrow().items.get(i as usize) { return Ok(v.clone()); } }
    o.get(&index(i), &Value::Object(o.clone()))
}
fn has(o: &Object, i: f64) -> bool {
    if let Kind::Array(e) = &o.0.kind { if let Some(Some(_)) = e.borrow().items.get(i as usize) { return true; } }
    o.has(&index(i))
}
fn put_key(o: &Object, k: &Key, v: Value) -> Result<(), Value> { crate::put_key(&Value::Object(o.clone()), k, v, true) }
fn put(o: &Object, i: f64, v: Value) -> Result<(), Value> { put_key(o, &index(i), v) }
fn set_length(o: &Object, n: f64) -> Result<(), Value> { put_key(o, &key("length"), Value::Number(n)) }
/// CreateDataPropertyOrThrow.
pub fn create(o: &Object, k: &Key, v: Value) -> Result<(), Value> {
    if o.define(k, Desc::plain(v))? { Ok(()) } else { throw("TypeError", &format!("Cannot add property {}, object is not extensible", k.text())) }
}
fn remove(o: &Object, i: f64) -> Result<(), Value> {
    if o.delete(&index(i)) { Ok(()) } else { throw("TypeError", &format!("Cannot delete property '{}' of {}", number_text(i), crate::shown(&Value::Object(o.clone())))) }
}
fn function(v: Value) -> Completion { if v.is_callable() { Ok(v) } else { throw("TypeError", &format!("{} is not a function", crate::shown(&v))) } }
/// ArraySpeciesCreate.
fn like(o: &Object, len: f64) -> Result<Object, Value> {
    if let Kind::Array(_) = o.0.kind {
        let mut c = o.at("constructor")?;
        if c.as_object().is_some() { c = get_key(&c, &WellKnown::Species.key())?; if matches!(c, Value::Null) { c = Value::Undefined; } }
        let plain = proto("Array").raw(&key("constructor"));
        if !c.is_undefined() && !strict_equals(&c, &plain) { return to_object(&construct(&c, vec![Value::Number(len)])?); }
    }
    with_length(len)
}
fn with_length(len: f64) -> Result<Object, Value> {
    if len > 4294967295.0 { return throw("RangeError", "Invalid array length"); }
    let a = to_object(&array(vec![]))?;
    set_length(&a, len)?;
    Ok(a)
}

fn new(cx: &Call) -> Completion {
    let a = to_object(&array(vec![]))?;
    a.set_proto(Some(crate::proto_from(&cx.new_target, "Array")?));
    match &cx.args[..] {
        [Value::Number(n)] => { if *n != (*n as u32) as f64 { return throw("RangeError", "Invalid array length"); } set_length(&a, *n)?; }
        all => for (i, v) in all.iter().enumerate() { create(&a, &Key::index(i), v.clone())?; },
    }
    Ok(Value::Object(a))
}
fn is_array(cx: &Call) -> Completion { Ok(Value::Bool(cx.arg(0).is_array())) }
fn made(this: &Value, args: Vec<Value>) -> Result<Object, Value> { if this.is_constructor() { to_object(&construct(this, args)?) } else { with_length(args.first().map_or(Ok(0.0), to_number)?) } }
fn of(cx: &Call) -> Completion {
    let a = made(&cx.this, vec![Value::from(cx.args.len())])?;
    for (i, v) in cx.args.iter().enumerate() { create(&a, &Key::index(i), v.clone())?; }
    set_length(&a, cx.args.len() as f64)?;
    Ok(Value::Object(a))
}
fn from(cx: &Call) -> Completion {
    let (items, map, this) = (cx.arg(0), cx.arg(1), cx.arg(2));
    if !map.is_undefined() { function(map.clone())?; }
    let each = |v: Value, i: f64| if map.is_undefined() { Ok(v) } else { call(&map, &this, vec![v, Value::Number(i)]) };
    let mut n = 0.0;
    if !get_key(&items, &WellKnown::Iterator.key())?.is_nullish() {
        let a = made(&cx.this, vec![])?;
        let mut steps = crate::iterate(&items)?;
        while let Some(v) = steps.step()? {
            if let Err(e) = each(v, n).and_then(|v| create(&a, &index(n), v)) { let _ = steps.close(); return Err(e); }
            n += 1.0;
        }
        set_length(&a, n)?;
        return Ok(Value::Object(a));
    }
    let o = to_object(&items)?;
    let len = length(&o)?;
    let a = made(&cx.this, vec![Value::Number(len)])?;
    while n < len { create(&a, &index(n), each(item(&o, n)?, n)?)?; n += 1.0; }
    set_length(&a, len)?;
    Ok(Value::Object(a))
}

/// `this` as the array methods take it, and its length.
fn this(cx: &Call) -> Result<(Object, f64), Value> { let o = to_object(&cx.this)?; let n = length(&o)?; Ok((o, n)) }
fn at(cx: &Call) -> Completion { let (o, len) = this(cx)?; let i = to_integer(&cx.arg(0))?; let i = if i < 0.0 { len + i } else { i }; if i < 0.0 || i >= len { Ok(Value::Undefined) } else { item(&o, i) } }
fn too_long(n: f64) -> Result<(), Value> { if n > 9007199254740991.0 { throw("TypeError", "Array length exceeds 2^53 - 1") } else { Ok(()) } }
fn concat(cx: &Call) -> Completion {
    let o = to_object(&cx.this)?;
    let a = like(&o, 0.0)?;
    let mut n = 0.0;
    for v in std::iter::once(Value::Object(o)).chain(cx.args.iter().cloned()) {
        let spread = match &v { Value::Object(_) => match get_key(&v, &WellKnown::IsConcatSpreadable.key())? { Value::Undefined => v.is_array(), s => truthy(&s) }, _ => false };
        if let (true, Value::Object(o)) = (spread, &v) {
            let len = length(o)?;
            too_long(n + len)?;
            let mut i = 0.0;
            while i < len { if has(o, i) { create(&a, &index(n + i), item(o, i)?)?; } i += 1.0; }
            n += len;
        } else { too_long(n + 1.0)?; create(&a, &index(n), v)?; n += 1.0; }
    }
    set_length(&a, n)?;
    Ok(Value::Object(a))
}
fn fill(cx: &Call) -> Completion {
    let (o, len) = this(cx)?;
    let (mut i, end) = (relative(&cx.arg(1), len, 0.0)?, relative(&cx.arg(2), len, len)?);
    while i < end { put(&o, i, cx.arg(0))?; i += 1.0; }
    Ok(Value::Object(o))
}
/// Go through the array, forward or back, until `f` gives something.
fn walk<T>(cx: &Call, back: bool, holes: bool, f: impl FnMut(&Object, Value, f64, Value) -> Result<Option<T>, Value>) -> Result<Option<T>, Value> { let (o, len) = this(cx)?; walk_in(cx, o, len, back, holes, f) }
fn walk_in<T>(cx: &Call, o: Object, len: f64, back: bool, holes: bool, mut f: impl FnMut(&Object, Value, f64, Value) -> Result<Option<T>, Value>) -> Result<Option<T>, Value> {
    let g = function(cx.arg(0))?;
    for n in 0..len as u64 {
        let i = if back { len - 1.0 - n as f64 } else { n as f64 };
        if !holes && !has(&o, i) { continue; }
        let v = item(&o, i)?;
        let r = call(&g, &cx.arg(1), vec![v.clone(), Value::Number(i), Value::Object(o.clone())])?;
        if let Some(r) = f(&o, v, i, r)? { return Ok(Some(r)); }
    }
    Ok(None)
}
fn find(cx: &Call) -> Completion { Ok(walk(cx, false, true, |_, v, _, r| Ok(truthy(&r).then_some(v)))?.unwrap_or(Value::Undefined)) }
fn find_index(cx: &Call) -> Completion { Ok(Value::Number(walk(cx, false, true, |_, _, i, r| Ok(truthy(&r).then_some(i)))?.unwrap_or(-1.0))) }
fn find_last(cx: &Call) -> Completion { Ok(walk(cx, true, true, |_, v, _, r| Ok(truthy(&r).then_some(v)))?.unwrap_or(Value::Undefined)) }
fn find_last_index(cx: &Call) -> Completion { Ok(Value::Number(walk(cx, true, true, |_, _, i, r| Ok(truthy(&r).then_some(i)))?.unwrap_or(-1.0))) }
fn for_each(cx: &Call) -> Completion { walk(cx, false, false, |_, _, _, _| Ok(None::<()>))?; Ok(Value::Undefined) }
fn every(cx: &Call) -> Completion { Ok(Value::Bool(walk(cx, false, false, |_, _, _, r| Ok((!truthy(&r)).then_some(())))?.is_none())) }
fn some(cx: &Call) -> Completion { Ok(Value::Bool(walk(cx, false, false, |_, _, _, r| Ok(truthy(&r).then_some(())))?.is_some())) }
fn filter(cx: &Call) -> Completion {
    let (o, len) = this(cx)?;
    function(cx.arg(0))?;
    let a = like(&o, 0.0)?; let mut n = 0.0;
    walk_in(cx, o, len, false, false, |_, v, _, r| { if truthy(&r) { create(&a, &index(n), v)?; n += 1.0; } Ok(None::<()>) })?;
    Ok(Value::Object(a))
}
fn map(cx: &Call) -> Completion {
    let (o, len) = this(cx)?;
    function(cx.arg(0))?;
    let a = like(&o, len)?;
    walk_in(cx, o, len, false, false, |_, _, i, r| { create(&a, &index(i), r)?; Ok(None::<()>) })?;
    Ok(Value::Object(a))
}
fn fold(cx: &Call, back: bool) -> Completion {
    let (o, len) = this(cx)?;
    let f = function(cx.arg(0))?;
    let mut left = (0..len as u64).map(|n| if back { len - 1.0 - n as f64 } else { n as f64 });
    let mut so_far = if cx.args.len() > 1 { cx.arg(1) } else {
        match left.by_ref().find(|&i| has(&o, i)) { Some(i) => item(&o, i)?, None => return throw("TypeError", "Reduce of empty array with no initial value") }
    };
    for i in left { if has(&o, i) { so_far = call(&f, &Value::Undefined, vec![so_far, item(&o, i)?, Value::Number(i), Value::Object(o.clone())])?; } }
    Ok(so_far)
}
fn reduce(cx: &Call) -> Completion { fold(cx, false) }
fn reduce_right(cx: &Call) -> Completion { fold(cx, true) }
fn includes(cx: &Call) -> Completion {
    let (o, len) = this(cx)?;
    if len == 0.0 { return Ok(Value::Bool(false)); }
    let mut i = relative(&cx.arg(1), len, 0.0)?;
    while i < len { if same_value_zero(&item(&o, i)?, &cx.arg(0)) { return Ok(Value::Bool(true)); } i += 1.0; }
    Ok(Value::Bool(false))
}
fn index_of(cx: &Call) -> Completion {
    let (o, len) = this(cx)?;
    if len == 0.0 { return Ok(Value::Number(-1.0)); }
    let mut i = relative(&cx.arg(1), len, 0.0)?;
    while i < len { if has(&o, i) && strict_equals(&item(&o, i)?, &cx.arg(0)) { return Ok(Value::Number(i)); } i += 1.0; }
    Ok(Value::Number(-1.0))
}
fn last_index_of(cx: &Call) -> Completion {
    let (o, len) = this(cx)?;
    if len == 0.0 { return Ok(Value::Number(-1.0)); }
    let n = if cx.args.len() > 1 { to_integer(&cx.arg(1))? } else { len - 1.0 };
    let mut i = if n < 0.0 { len + n } else { n.min(len - 1.0) };
    while i >= 0.0 { if has(&o, i) && strict_equals(&item(&o, i)?, &cx.arg(0)) { return Ok(Value::Number(i)); } i -= 1.0; }
    Ok(Value::Number(-1.0))
}
thread_local! { static JOINING: RefCell<Vec<Object>> = const { RefCell::new(vec![]) }; }
pub fn join(cx: &Call) -> Completion {
    let (o, len) = this(cx)?;
    let sep = if cx.arg(0).is_undefined() { JsString::from(",") } else { to_string(&cx.arg(0))? };
    // an array inside itself is written as nothing
    if JOINING.with(|j| j.borrow().iter().any(|x| x.same(&o))) { return Ok(Value::from("")); }
    JOINING.with(|j| j.borrow_mut().push(o.clone()));
    let r = (|| {
        let (mut all, mut i) = (Vec::<u16>::new(), 0.0);
        while i < len {
            if i > 0.0 { all.extend(sep.units()); }
            let v = item(&o, i)?;
            if !v.is_nullish() { all.extend(to_string(&v)?.units()); }
            i += 1.0;
        }
        Ok(Value::String(JsString::from(all)))
    })();
    JOINING.with(|j| j.borrow_mut().pop());
    r
}
fn text(cx: &Call) -> Completion {
    let v = Value::Object(to_object(&cx.this)?);
    let f = crate::get(&v, "join")?;
    if f.is_callable() { call(&f, &v, vec![]) } else { crate::object_builtins::to_string_tag(&v) }
}
fn pop(cx: &Call) -> Completion {
    let (o, len) = this(cx)?;
    if len == 0.0 { set_length(&o, 0.0)?; return Ok(Value::Undefined); }
    let v = item(&o, len - 1.0)?;
    remove(&o, len - 1.0)?; set_length(&o, len - 1.0)?;
    Ok(v)
}
fn push(cx: &Call) -> Completion {
    let (o, mut len) = this(cx)?;
    if len + cx.args.len() as f64 > 9007199254740991.0 { return throw("TypeError", "Pushing elements past 2^53-1 is not allowed"); }
    for v in &cx.args { put(&o, len, v.clone())?; len += 1.0; }
    set_length(&o, len)?;
    Ok(Value::Number(len))
}
/// Move what is at `from` to `to`, an empty place as an empty place.
fn shift_one(o: &Object, from: f64, to: f64) -> Result<(), Value> { if has(o, from) { put(o, to, item(o, from)?) } else { remove(o, to) } }
fn shift(cx: &Call) -> Completion {
    let (o, len) = this(cx)?;
    if len == 0.0 { set_length(&o, 0.0)?; return Ok(Value::Undefined); }
    let first = item(&o, 0.0)?;
    if !quick(&o, |items| { items.remove(0); }) {
        let mut i = 1.0;
        while i < len { shift_one(&o, i, i - 1.0)?; i += 1.0; }
        remove(&o, len - 1.0)?; set_length(&o, len - 1.0)?;
    }
    Ok(first)
}
/// Change the elements in one go where nothing could tell: no empty place, nothing sealed.
fn quick(o: &Object, f: impl FnOnce(&mut Vec<Option<Value>>)) -> bool {
    let Kind::Array(e) = &o.0.kind else { return false };
    let mut e = e.borrow_mut();
    if e.sealed || e.fixed_length || !o.is_extensible() || e.items.iter().any(|v| v.is_none()) { return false; }
    f(&mut e.items);
    true
}
fn unshift(cx: &Call) -> Completion {
    let (o, len) = this(cx)?;
    let n = cx.args.len() as f64;
    if !quick(&o, |items| { items.splice(0..0, cx.args.iter().cloned().map(Some)); }) {
        if n > 0.0 {
            if len + n > 9007199254740991.0 { return throw("TypeError", "Invalid array length"); }
            let mut i = len;
            while i > 0.0 { shift_one(&o, i - 1.0, i - 1.0 + n)?; i -= 1.0; }
            for (i, v) in cx.args.iter().enumerate() { put(&o, i as f64, v.clone())?; }
        }
        set_length(&o, len + n)?;
    }
    Ok(Value::Number(len + n))
}
fn reverse(cx: &Call) -> Completion {
    let (o, len) = this(cx)?;
    let mut lo = 0.0;
    while lo < (len / 2.0).floor() {
        let hi = len - 1.0 - lo;
        let a = if has(&o, lo) { Some(item(&o, lo)?) } else { None };
        let b = if has(&o, hi) { Some(item(&o, hi)?) } else { None };
        match (a, b) {
            (Some(a), Some(b)) => { put(&o, lo, b)?; put(&o, hi, a)?; }
            (None, Some(b)) => { put(&o, lo, b)?; remove(&o, hi)?; }
            (Some(a), None) => { remove(&o, lo)?; put(&o, hi, a)?; }
            (None, None) => {}
        }
        lo += 1.0;
    }
    Ok(Value::Object(o))
}
fn slice(cx: &Call) -> Completion {
    let (o, len) = this(cx)?;
    let (mut i, end) = (relative(&cx.arg(0), len, 0.0)?, relative(&cx.arg(1), len, len)?);
    let a = like(&o, (end - i).max(0.0))?;
    let mut n = 0.0;
    while i < end { if has(&o, i) { create(&a, &index(n), item(&o, i)?)?; } i += 1.0; n += 1.0; }
    set_length(&a, n)?;
    Ok(Value::Object(a))
}
fn splice(cx: &Call) -> Completion {
    let (o, len) = this(cx)?;
    let start = relative(&cx.arg(0), len, 0.0)?;
    let new = cx.args.get(2..).unwrap_or(&[]);
    let gone = match cx.args.len() { 0 => 0.0, 1 => len - start, _ => to_integer(&cx.arg(1))?.clamp(0.0, len - start) };
    let n = new.len() as f64;
    if len + n - gone > 9007199254740991.0 { return throw("TypeError", "Invalid array length"); }
    let a = like(&o, gone)?;
    let mut i = 0.0;
    while i < gone { if has(&o, start + i) { create(&a, &index(i), item(&o, start + i)?)?; } i += 1.0; }
    set_length(&a, gone)?;
    if !quick(&o, |items| { items.splice(start as usize..(start + gone) as usize, new.iter().cloned().map(Some)); }) {
        if n < gone {
            let mut i = start;
            while i < len - gone { shift_one(&o, i + gone, i + n)?; i += 1.0; }
            let mut i = len;
            while i > len - gone + n { remove(&o, i - 1.0)?; i -= 1.0; }
        } else if n > gone {
            let mut i = len - gone;
            while i > start { shift_one(&o, i + gone - 1.0, i + n - 1.0)?; i -= 1.0; }
        }
        for (i, v) in new.iter().enumerate() { put(&o, start + i as f64, v.clone())?; }
        set_length(&o, len - gone + n)?;
    }
    Ok(Value::Object(a))
}
/// A stable sort whose comparison may throw.
fn sorted(mut v: Vec<Value>, less: &mut dyn FnMut(&Value, &Value) -> Result<bool, Value>) -> Result<Vec<Value>, Value> {
    if v.len() < 2 { return Ok(v); }
    let b = sorted(v.split_off(v.len() / 2), less)?;
    let a = sorted(v, less)?;
    let mut all = Vec::with_capacity(a.len() + b.len());
    let (mut a, mut b) = (a.into_iter().peekable(), b.into_iter().peekable());
    while let (Some(x), Some(y)) = (a.peek(), b.peek()) { let second = less(y, x)?; all.extend(if second { b.next() } else { a.next() }); }
    all.extend(a); all.extend(b);
    Ok(all)
}
fn sort(cx: &Call) -> Completion {
    let f = cx.arg(0);
    if !f.is_undefined() && !f.is_callable() { return throw("TypeError", "The comparison function must be either a function or undefined"); }
    let (o, len) = this(cx)?;
    if len < 2.0 { return Ok(Value::Object(o)); }
    let (mut all, mut i) = (vec![], 0.0);
    while i < len { if has(&o, i) { all.push(item(&o, i)?); } i += 1.0; }
    let held = all.len() as f64;
    // undefined goes last, and is not compared
    let count = all.len(); all.retain(|v| !v.is_undefined()); let undefined = count - all.len();
    let mut all = sorted(all, &mut |a, b| if f.is_undefined() { Ok(to_string(a)? < to_string(b)?) } else { Ok(to_number(&call(&f, &Value::Undefined, vec![a.clone(), b.clone()])?)? < 0.0) })?;
    all.extend(std::iter::repeat_n(Value::Undefined, undefined));
    for (i, v) in all.into_iter().enumerate() { put(&o, i as f64, v)?; }
    let mut i = held;
    while i < len { if has(&o, i) { remove(&o, i)?; } i += 1.0; }
    Ok(Value::Object(o))
}
fn flatten(to: &Object, n: &Cell<f64>, o: &Object, depth: f64, f: Option<(&Value, &Value)>) -> Result<(), Value> {
    let (len, mut i) = (length(o)?, 0.0);
    while i < len {
        if has(o, i) {
            let mut v = item(o, i)?;
            if let Some((f, this)) = f { v = call(f, this, vec![v, Value::Number(i), Value::Object(o.clone())])?; }
            match &v {
                Value::Object(inner) if depth > 0.0 && v.is_array() => flatten(to, n, inner, depth - 1.0, None)?,
                _ => { create(to, &index(n.get()), v)?; n.set(n.get() + 1.0); }
            }
        }
        i += 1.0;
    }
    Ok(())
}
fn flat(cx: &Call) -> Completion {
    let o = to_object(&cx.this)?; let depth = if cx.arg(0).is_undefined() { 1.0 } else { to_integer(&cx.arg(0))? };
    let a = like(&o, 0.0)?; flatten(&a, &Cell::new(0.0), &o, depth, None)?; Ok(Value::Object(a))
}
fn flat_map(cx: &Call) -> Completion {
    let o = to_object(&cx.this)?; let f = function(cx.arg(0))?;
    let a = like(&o, 0.0)?; flatten(&a, &Cell::new(0.0), &o, 1.0, Some((&f, &cx.arg(1))))?; Ok(Value::Object(a))
}

/// An iterator object of the language: its steps, and the prototype that names it.
/// A step may run code that asks for the next one, so nothing is held while it runs.
pub fn iterator(kind: &'static str, next: impl Fn() -> Result<Option<Value>, Value> + 'static) -> Value {
    Value::Object(Object::new(Kind::Iterator(Box::new(next)), Some(proto(kind))))
}
pub fn result(v: Option<Value>) -> Value {
    let done = v.is_none();
    Value::Object(crate::object().with("value", v.unwrap_or(Value::Undefined)).with("done", Value::Bool(done)))
}
fn next(cx: &Call) -> Completion {
    match cx.this.as_object().map(|o| &o.0.kind) {
        Some(Kind::Iterator(f)) => Ok(result(f()?)),
        _ => throw("TypeError", &format!("next method called on incompatible receiver {}", crate::shown(&cx.this))),
    }
}
fn walker(cx: &Call, f: fn(&Object, f64) -> Completion) -> Completion {
    let (o, at, done) = (to_object(&cx.this)?, Cell::new(0.0), Cell::new(false));
    Ok(iterator("ArrayIterator", move || {
        if done.get() { return Ok(None); }
        let i = at.get();
        if i >= length(&o)? { done.set(true); return Ok(None); }
        at.set(i + 1.0);
        f(&o, i).map(Some)
    }))
}
pub fn values(cx: &Call) -> Completion { walker(cx, item) }
pub fn keys(cx: &Call) -> Completion { walker(cx, |_, i| Ok(Value::Number(i))) }
pub fn entries(cx: &Call) -> Completion { walker(cx, |o, i| Ok(array(vec![Value::Number(i), item(o, i)?]))) }

pub fn install(g: &Object) {
    let c = constructor(g, "Array", 1, new);
    methods(&c, &[("isArray", 1, is_array), ("of", 0, of), ("from", 1, from)]);
    getter(&c, "@@species", |cx| Ok(cx.this.clone()));
    let p = proto("Array");
    methods(&p, &[("at", 1, at), ("concat", 1, concat), ("fill", 1, fill), ("find", 1, find), ("findIndex", 1, find_index), ("findLast", 1, find_last), ("findLastIndex", 1, find_last_index),
        ("lastIndexOf", 1, last_index_of), ("pop", 0, pop), ("push", 1, push), ("reverse", 0, reverse), ("shift", 0, shift), ("unshift", 1, unshift), ("slice", 2, slice), ("sort", 1, sort),
        ("splice", 2, splice), ("includes", 1, includes), ("indexOf", 1, index_of), ("join", 1, join), ("keys", 0, keys), ("entries", 0, entries), ("values", 0, values), ("forEach", 1, for_each),
        ("filter", 1, filter), ("flat", 0, flat), ("flatMap", 1, flat_map), ("map", 1, map), ("every", 1, every), ("some", 1, some), ("reduce", 1, reduce), ("reduceRight", 1, reduce_right), ("toString", 0, text)]);
    p.put_prop(WellKnown::Iterator.key(), Prop::hidden(p.raw(&key("values"))));
    methods(&proto("Iterator"), &[("@@iterator", 0, |cx| Ok(cx.this.clone()))]);
    let setter = Some(crate::realm::native("set [Symbol.toStringTag]", 1, |_| missing("an iterator's `Symbol.toStringTag` that is set")));
    proto("Iterator").put_prop(WellKnown::ToStringTag.key(), Prop::Accessor { get: Some(crate::realm::native("get [Symbol.toStringTag]", 0, |_| Ok(Value::from("Iterator")))), set: setter, enumerable: false, configurable: true });
    for (kind, name) in [("ArrayIterator", "Array Iterator"), ("StringIterator", "String Iterator"), ("MapIterator", "Map Iterator"), ("SetIterator", "Set Iterator"), ("RegExpStringIterator", "RegExp String Iterator")] {
        methods(&proto(kind), &[("next", 0, next)]);
        tagged(&proto(kind), name);
    }
}

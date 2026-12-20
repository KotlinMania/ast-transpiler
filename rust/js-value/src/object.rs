//! A JavaScript object: its properties, the chain it inherits from, and the operations the language defines on it
//! (ECMA-262, sections 6.1.7 and 10).
use crate::bytes::place;
use crate::realm::{missing, proto, throw};
use crate::value::*;
use indexmap::IndexMap;
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;

#[derive(Clone)]
pub struct Object(pub Rc<ObjectData>);

pub struct ObjectData {
    pub kind: Kind,
    proto: RefCell<Option<Object>>,
    props: RefCell<IndexMap<Key, Prop>>,
    extensible: Cell<bool>,
}

/// What an object is beside its properties.
pub enum Kind {
    Ordinary,
    Array(RefCell<Elements>),
    /// A Uint8Array.
    Bytes(RefCell<Box<[u8]>>),
    Function(Function),
    Arguments(Vec<RefCell<Option<Var>>>),
    Error,
    Date(Cell<f64>),
    Bool(bool),
    Number(f64),
    String(JsString),
    Symbol(Symbol),
    RegExp(RefCell<crate::regexp::Pattern>),
    Map(RefCell<Entries>),
    Set(RefCell<Entries>),
    WeakMap(RefCell<Entries>),
    WeakSet(RefCell<Entries>),
    Iterator(Box<dyn Fn() -> Result<Option<Value>, Value>>),
    /// Something of the host's, which only `js-host` looks into.
    Host(Box<dyn std::any::Any>),
}

/// An array's elements. One with attributes of its own has no place here: the layer stops on it.
#[derive(Default)]
pub struct Elements { pub items: Vec<Option<Value>>, pub fixed_length: bool, pub sealed: bool, pub frozen: bool }

/// The entries of a Map or a Set in the order they came. A deleted entry leaves its place empty, so that a walk
/// already under way keeps its count.
#[derive(Default)]
pub struct Entries { pub list: Vec<Option<(Value, Value)>>, at: HashMap<EntryKey, usize> }
#[derive(PartialEq, Eq, Hash)]
enum EntryKey { Word(u8), Number(u64), String(JsString), Symbol(Symbol), Object(usize) }
impl EntryKey {
    fn of(v: &Value) -> EntryKey {
        match v {
            Value::Undefined => EntryKey::Word(0),
            Value::Null => EntryKey::Word(1),
            Value::Bool(b) => EntryKey::Word(2 + *b as u8),
            Value::Number(n) => EntryKey::Number(if n.is_nan() { f64::NAN.to_bits() } else { (n + 0.0).to_bits() }),
            Value::String(s) => EntryKey::String(s.clone()),
            Value::Symbol(s) => EntryKey::Symbol(s.clone()),
            Value::Object(o) => EntryKey::Object(Rc::as_ptr(&o.0) as usize),
        }
    }
}
impl Entries {
    pub fn get(&self, k: &Value) -> Option<Value> { self.at.get(&EntryKey::of(k)).and_then(|&i| self.list[i].as_ref().map(|e| e.1.clone())) }
    pub fn has(&self, k: &Value) -> bool { self.at.contains_key(&EntryKey::of(k)) }
    pub fn len(&self) -> usize { self.at.len() }
    pub fn set(&mut self, k: Value, v: Value) {
        // a key of -0 is kept as +0
        let k = if let Value::Number(n) = k { Value::Number(n + 0.0) } else { k };
        match self.at.get(&EntryKey::of(&k)) {
            Some(&i) => self.list[i] = Some((k, v)),
            None => { self.at.insert(EntryKey::of(&k), self.list.len()); self.list.push(Some((k, v))); }
        }
    }
    pub fn delete(&mut self, k: &Value) -> bool { self.at.remove(&EntryKey::of(k)).map(|i| self.list[i] = None).is_some() }
    pub fn clear(&mut self) { self.at.clear(); self.list.iter_mut().for_each(|e| *e = None); }
}

/// A variable that a function shares with the code around it.
#[derive(Clone)]
pub struct Var(Rc<RefCell<Option<Value>>>);
impl Var {
    /// A `let`, `const` or `class` before its declaration has run.
    pub fn unset() -> Var { Var(Rc::new(RefCell::new(None))) }
    pub fn new(v: Value) -> Var { Var(Rc::new(RefCell::new(Some(v)))) }
    pub fn get(&self) -> Value { self.0.borrow().clone().unwrap_or(Value::Undefined) }
    pub fn set(&self, v: Value) { *self.0.borrow_mut() = Some(v); }
    /// Read where the declaration may not have run yet.
    pub fn read(&self, name: &str) -> Completion {
        match &*self.0.borrow() { Some(v) => Ok(v.clone()), None => throw("ReferenceError", &format!("Cannot access '{name}' before initialization")) }
    }
    pub fn write(&self, name: &str, v: Value) -> Result<(), Value> { self.read(name)?; self.set(v); Ok(()) }
}

/// How a function may be used.
#[derive(Clone, Copy, PartialEq)]
pub enum Form { Function, Method, Class, Native, NativeConstructor }
pub type Body = Rc<dyn Fn(&Call) -> Completion>;
pub struct Function { pub body: Body, form: Form, name: JsString, length: usize, settled: Cell<bool>, pub text: Cell<Option<&'static str>>, pub bound: Option<Object> }
impl Function {
    pub fn constructs(&self) -> bool { self.bound.as_ref().map_or(matches!(self.form, Form::Function | Form::Class | Form::NativeConstructor), |b| Value::Object(b.clone()).is_constructor()) }
    pub fn is_class(&self) -> bool { self.form == Form::Class }
    pub fn is_native(&self) -> bool { matches!(self.form, Form::Native | Form::NativeConstructor) }
    pub fn name(&self) -> &JsString { &self.name }
}

/// One call: what `this`, `arguments` and `new.target` stand for in it.
pub struct Call { pub this: Value, pub args: Vec<Value>, pub new_target: Value, pub callee: Object }
impl Call {
    pub fn arg(&self, i: usize) -> Value { self.args.get(i).cloned().unwrap_or(Value::Undefined) }
    /// The parameter `...rest` that starts at `i`.
    pub fn rest(&self, i: usize) -> Value { crate::array(self.args.iter().skip(i).cloned().collect()) }
    /// `this` of a function that is not strict: the global object for a missing one, and never a bare primitive.
    pub fn sloppy_this(&self) -> Value {
        match &self.this { Value::Undefined | Value::Null => crate::realm::global(), Value::Object(_) => self.this.clone(), v => to_object(v).map(Value::Object).unwrap_or(Value::Undefined) }
    }
    /// `arguments`. `shared` are the parameters of a function that is not strict, which are the same variables.
    pub fn arguments(&self, strict: bool, shared: Vec<Var>) -> Value {
        let o = Object::new(Kind::Arguments((0..self.args.len()).map(|i| RefCell::new(shared.get(i).cloned())).collect()), Some(proto("Object")));
        for (i, v) in self.args.iter().enumerate() { o.put_prop(Key::index(i), Prop::plain(v.clone())); }
        o.put_prop(key("length"), Prop::hidden(Value::from(self.args.len())));
        o.put_prop(crate::realm::WellKnown::Iterator.key(), Prop::hidden(proto("Array").raw(&key("values"))));
        // a strict function's `callee` throws
        let thrower = || Some(crate::realm::thrower());
        o.put_prop(key("callee"), if strict { Prop::Accessor { get: thrower(), set: thrower(), enumerable: false, configurable: false } } else { Prop::hidden(Value::Object(self.callee.clone())) });
        Value::Object(o)
    }
}

#[derive(Clone)]
pub enum Prop {
    Data { value: Value, writable: bool, enumerable: bool, configurable: bool },
    Accessor { get: Option<Value>, set: Option<Value>, enumerable: bool, configurable: bool },
    /// JavaScript has this one and the layer does not: the program stops when it is touched.
    Missing(&'static str),
}
impl Prop {
    pub fn plain(value: Value) -> Prop { Prop::Data { value, writable: true, enumerable: true, configurable: true } }
    pub fn hidden(value: Value) -> Prop { Prop::Data { value, writable: true, enumerable: false, configurable: true } }
    pub fn fixed(value: Value) -> Prop { Prop::Data { value, writable: false, enumerable: false, configurable: false } }
    pub fn read_only(value: Value) -> Prop { Prop::Data { value, writable: false, enumerable: false, configurable: true } }
    pub fn enumerable(&self) -> bool { match self { Prop::Data { enumerable, .. } | Prop::Accessor { enumerable, .. } => *enumerable, Prop::Missing(_) => false } }
    pub fn configurable(&self) -> bool { match self { Prop::Data { configurable, .. } | Prop::Accessor { configurable, .. } => *configurable, Prop::Missing(_) => true } }
    fn known(self) -> Prop { if let Prop::Missing(name) = self { missing(name) } else { self } }
}
/// A property descriptor as `Object.defineProperty` takes it: what is not said stays as it was.
#[derive(Default, Clone)]
pub struct Desc { pub value: Option<Value>, pub writable: Option<bool>, pub get: Option<Value>, pub set: Option<Value>, pub enumerable: Option<bool>, pub configurable: Option<bool> }
impl Desc {
    pub fn value(v: Value) -> Desc { Desc { value: Some(v), ..Desc::default() } }
    pub fn plain(v: Value) -> Desc { Desc { value: Some(v), writable: Some(true), enumerable: Some(true), configurable: Some(true), get: None, set: None } }
    fn is_accessor(&self) -> bool { self.get.is_some() || self.set.is_some() }
    fn is_data(&self) -> bool { self.value.is_some() || self.writable.is_some() }
}

impl Object {
    pub fn new(kind: Kind, proto: Option<Object>) -> Object {
        Object(Rc::new(ObjectData { kind, proto: RefCell::new(proto), props: RefCell::new(IndexMap::new()), extensible: Cell::new(true) }))
    }
    pub fn ordinary() -> Object { Object::new(Kind::Ordinary, Some(proto("Object"))) }
    pub fn function(form: Form, name: &JsString, length: usize, body: Body) -> Object { Object::function_from(form, name, length, body, proto("Function")) }
    pub fn function_from(form: Form, name: &JsString, length: usize, body: Body, parent: Object) -> Object {
        Object::new(Kind::Function(Function { body, form, name: name.clone(), length, settled: Cell::new(false), text: Cell::new(None), bound: None }), Some(parent))
    }
    pub fn bound(name: &JsString, length: usize, target: Object, body: Body) -> Object {
        let p = target.proto();
        Object::new(Kind::Function(Function { body, form: Form::Native, name: name.clone(), length, settled: Cell::new(false), text: Cell::new(None), bound: Some(target) }), p)
    }
    pub fn same(&self, o: &Object) -> bool { Rc::ptr_eq(&self.0, &o.0) }
    pub fn proto(&self) -> Option<Object> { self.0.proto.borrow().clone() }
    pub fn set_proto(&self, p: Option<Object>) -> bool {
        if match (&p, &self.proto()) { (Some(a), Some(b)) => a.same(b), (None, None) => true, _ => false } { return true; }
        if !self.0.extensible.get() || self.same(&proto("Object")) { return false; }
        let mut at = p.clone();
        while let Some(o) = at { if o.same(self) { return false; } at = o.proto(); }
        *self.0.proto.borrow_mut() = p;
        true
    }
    pub fn is_extensible(&self) -> bool { self.0.extensible.get() }
    pub fn prevent_extensions(&self) { self.settle(); self.0.extensible.set(false); }

    /// A function's `length`, `name` and `prototype` are made the first time anything looks at its properties.
    fn settle(&self) {
        let Kind::Function(f) = &self.0.kind else { return };
        if f.settled.replace(true) { return; }
        let mut first = IndexMap::new();
        first.insert(key("length"), Prop::read_only(Value::from(f.length)));
        first.insert(key("name"), Prop::read_only(Value::String(f.name.clone())));
        if matches!(f.form, Form::Function | Form::Class) {
            let p = Object::ordinary();
            p.put_prop(key("constructor"), Prop::hidden(Value::Object(self.clone())));
            first.insert(key("prototype"), Prop::Data { value: Value::Object(p), writable: f.form == Form::Function, enumerable: false, configurable: false });
        }
        let mut props = self.0.props.borrow_mut();
        for (k, v) in std::mem::take(&mut *props) { first.insert(k, v); }
        *props = first;
    }
    /// Put a property in as it is, past every check. For objects that are being built.
    pub fn put_prop(&self, k: Key, p: Prop) { self.settle(); self.0.props.borrow_mut().insert(k, p); }
    /// A property's value as it stands, past every getter. For the layer's own objects.
    pub fn raw(&self, k: &Key) -> Value { match self.own(k) { Some(Prop::Data { value, .. }) => value, _ => Value::Undefined } }
    pub fn has_raw(&self, k: &Key) -> bool { self.settle(); self.0.props.borrow().contains_key(k) }

    /// [[GetOwnProperty]].
    pub fn own(&self, k: &Key) -> Option<Prop> {
        self.settle();
        match &self.0.kind {
            Kind::Array(e) => {
                let e = e.borrow();
                if let Some(i) = k.as_index() { return e.items.get(i).cloned().flatten().map(|value| Prop::Data { value, writable: !e.frozen, enumerable: true, configurable: !e.sealed }); }
                if *k == key("length") { return Some(Prop::Data { value: Value::from(e.items.len()), writable: !e.fixed_length, enumerable: false, configurable: false }); }
            }
            Kind::Bytes(b) => if let Some(at) = place(k) { return at.and_then(|i| b.borrow().get(i).map(|b| Prop::plain(Value::from(*b as usize)))); },
            Kind::String(s) => {
                if let Some(i) = k.as_index() { if i < s.len() { return Some(Prop::Data { value: Value::String(s.slice(i, i + 1)), writable: false, enumerable: true, configurable: false }); } }
                if *k == key("length") { return Some(Prop::fixed(Value::from(s.len()))); }
            }
            Kind::Arguments(vars) => if let Some(Some(var)) = k.as_index().and_then(|i| vars.get(i)).map(|v| v.borrow().clone()) {
                let p = self.0.props.borrow().get(k).cloned();
                return p.map(|p| if let Prop::Data { writable, enumerable, configurable, .. } = p { Prop::Data { value: var.get(), writable, enumerable, configurable } } else { p });
            },
            _ => {}
        }
        self.0.props.borrow().get(k).cloned().map(Prop::known)
    }
    /// Whether `k` is one of its own and is listed.
    pub fn shows(&self, k: &Key) -> bool {
        self.settle();
        if matches!(self.0.props.borrow().get(k), Some(p) if !p.enumerable()) { return false; }
        self.own(k).is_some_and(|p| p.enumerable())
    }
    pub fn has(&self, k: &Key) -> bool {
        let mut at = Some(self.clone());
        while let Some(o) = at { if o.own(k).is_some() { return true; } if o.ends_at(k) { return false; } at = o.proto(); }
        false
    }
    /// [[Get]].
    pub fn get(&self, k: &Key, this: &Value) -> Completion {
        let mut at = Some(self.clone());
        while let Some(o) = at {
            match o.own(k) {
                Some(Prop::Data { value, .. }) => return Ok(value),
                Some(Prop::Accessor { get: Some(g), .. }) => return crate::call(&g, this, vec![]),
                Some(_) => return Ok(Value::Undefined),
                None if o.ends_at(k) => return Ok(Value::Undefined),
                None => at = o.proto(),
            }
        }
        Ok(Value::Undefined)
    }
    pub fn at(&self, name: &'static str) -> Completion { self.get(&key(name), &Value::Object(self.clone())) }
    /// [[Set]]: whether it was taken.
    pub fn set(&self, k: &Key, v: Value, this: &Value) -> Result<bool, Value> {
        let mut at = Some(self.clone());
        while let Some(o) = at {
            if o.ends_at(k) {
                if matches!(this, Value::Object(t) if t.same(&o)) { o.put_byte(k, &v)?; return Ok(true); }
                if o.own(k).is_none() { return Ok(true); }
            }
            // a program may give the global object what the layer lacks
            if o.lacks(k) && matches!(this, Value::Object(t) if t.same(&o)) && matches!(crate::global(), Value::Object(g) if g.same(&o)) { o.put_prop(k.clone(), Prop::hidden(v)); return Ok(true); }
            match o.own(k) {
                Some(Prop::Data { writable: false, .. }) => return Ok(false),
                Some(Prop::Data { .. }) => break,
                Some(Prop::Accessor { set, .. }) => return match set { Some(s) => crate::call(&s, this, vec![v]).map(|_| true), None => Ok(false) },
                Some(Prop::Missing(_)) | None => at = o.proto(),
            }
        }
        let Value::Object(target) = this else { return Ok(false) };
        match target.own(k) {
            Some(Prop::Data { writable: true, .. }) => target.define(k, Desc::value(v)),
            Some(_) => Ok(false),
            None => target.define(k, Desc::plain(v)),
        }
    }
    /// [[Delete]].
    pub fn delete(&self, k: &Key) -> bool {
        let Some(p) = self.own(k) else { return true };
        if !p.configurable() { return false; }
        match &self.0.kind {
            Kind::Array(e) => if let Some(i) = k.as_index() { e.borrow_mut().items[i] = None; return true; },
            Kind::Bytes(_) => if place(k).is_some() { return false; },
            Kind::Arguments(vars) => if let Some(v) = k.as_index().and_then(|i| vars.get(i)) { *v.borrow_mut() = None; },
            _ => {}
        }
        self.0.props.borrow_mut().shift_remove(k);
        true
    }
    /// [[OwnPropertyKeys]]: indexes by number, then names, then symbols, each in the order it came.
    pub fn own_keys(&self) -> Vec<Key> {
        self.settle();
        let mut first: Vec<usize> = match &self.0.kind {
            Kind::Array(e) => e.borrow().items.iter().enumerate().filter(|(_, v)| v.is_some()).map(|(i, _)| i).collect(),
            Kind::String(s) => (0..s.len()).collect(),
            Kind::Bytes(b) => (0..b.borrow().len()).collect(),
            _ => vec![],
        };
        let props = self.0.props.borrow();
        let rest = first.len();
        first.extend(props.keys().filter_map(|k| k.as_index()));
        first[rest..].sort_unstable();
        let mut keys: Vec<Key> = first.into_iter().map(Key::index).collect();
        if matches!(self.0.kind, Kind::Array(_) | Kind::String(_)) { keys.push(key("length")); }
        keys.extend(props.keys().filter(|k| matches!(k, Key::String(_)) && k.as_index().is_none()).cloned());
        keys.extend(props.keys().filter(|k| matches!(k, Key::Symbol(_))).cloned());
        keys
    }

    /// [[DefineOwnProperty]]: whether it was taken.
    pub fn define(&self, k: &Key, d: Desc) -> Result<bool, Value> {
        self.settle();
        if let Kind::Array(e) = &self.0.kind {
            if let Some(i) = k.as_index() { return Ok(self.define_element(e, i, d)); }
            if *k == key("length") { return self.define_length(e, d); }
        }
        if self.ends_at(k) {
            if self.own(k).is_none() || d.is_accessor() || [d.configurable, d.enumerable, d.writable].contains(&Some(false)) { return Ok(false); }
            if let Some(v) = &d.value { self.put_byte(k, v)?; }
            return Ok(true);
        }
        let old = self.own(k);
        let Some(old) = old else {
            if !self.0.extensible.get() { return Ok(false); }
            self.0.props.borrow_mut().insert(k.clone(), Object::fresh(d));
            return Ok(true);
        };
        let Some(new) = Object::merge(&old, &d) else { return Ok(false) };
        if matches!(self.0.kind, Kind::String(_)) && self.0.props.borrow().get(k).is_none() { return Ok(true); }
        if let Kind::Arguments(vars) = &self.0.kind {
            if let Some(cell) = k.as_index().and_then(|i| vars.get(i)) {
                let var = cell.borrow().clone();
                if let (Some(var), Some(v)) = (&var, &d.value) { var.set(v.clone()); }
                if d.is_accessor() || d.writable == Some(false) { *cell.borrow_mut() = None; }
            }
        }
        self.0.props.borrow_mut().insert(k.clone(), new);
        Ok(true)
    }
    /// Whether a byte array answers for `k` alone, without what it inherits from.
    fn ends_at(&self, k: &Key) -> bool { matches!(self.0.kind, Kind::Bytes(_)) && place(k).is_some() }
    fn put_byte(&self, k: &Key, v: &Value) -> Result<(), Value> {
        let v = crate::bytes::byte(v)?;
        if let (Kind::Bytes(b), Some(Some(i))) = (&self.0.kind, place(k)) { if let Some(b) = b.borrow_mut().get_mut(i) { *b = v; } }
        Ok(())
    }
    fn fresh(d: Desc) -> Prop {
        let (enumerable, configurable) = (d.enumerable.unwrap_or(false), d.configurable.unwrap_or(false));
        let some = |v: Option<Value>| v.filter(|v| !v.is_undefined());
        if d.is_accessor() { Prop::Accessor { get: some(d.get), set: some(d.set), enumerable, configurable } }
        else { Prop::Data { value: d.value.unwrap_or(Value::Undefined), writable: d.writable.unwrap_or(false), enumerable, configurable } }
    }
    /// ValidateAndApplyPropertyDescriptor: the property as it becomes, or nothing when it may not change so.
    fn merge(old: &Prop, d: &Desc) -> Option<Prop> {
        let fixed = !old.configurable();
        if fixed && (d.configurable == Some(true) || d.enumerable.is_some_and(|e| e != old.enumerable())) { return None; }
        let (enumerable, configurable) = (d.enumerable.unwrap_or(old.enumerable()), d.configurable.unwrap_or(old.configurable()));
        let some = |v: &Option<Value>, old: Option<Value>| match v { Some(v) => Some(v.clone()).filter(|v| !v.is_undefined()), None => old };
        match old.clone() {
            Prop::Data { value, writable, .. } if !d.is_accessor() => {
                if fixed && !writable && (d.writable == Some(true) || d.value.as_ref().is_some_and(|v| !same_value(v, &value))) { return None; }
                Some(Prop::Data { value: d.value.clone().unwrap_or(value), writable: d.writable.unwrap_or(writable), enumerable, configurable })
            }
            Prop::Accessor { get, set, .. } if !d.is_data() => {
                let same = |new: &Option<Value>, old: &Option<Value>| new.as_ref().is_none_or(|n| same_value(n, old.as_ref().unwrap_or(&Value::Undefined)));
                if fixed && !(same(&d.get, &get) && same(&d.set, &set)) { return None; }
                Some(Prop::Accessor { get: some(&d.get, get), set: some(&d.set, set), enumerable, configurable })
            }
            _ if fixed => None,
            _ => Some(Object::fresh(Desc { enumerable: Some(enumerable), configurable: Some(configurable), ..d.clone() })),
        }
    }
    fn define_element(&self, e: &RefCell<Elements>, i: usize, d: Desc) -> bool {
        let old = self.own(&Key::index(i));
        let new = match &old { Some(old) => Object::merge(old, &d), None => Some(Object::fresh(d)) };
        let Some(new) = new else { return false };
        let mut e = e.borrow_mut();
        let (sealed, frozen) = if old.is_some() { (e.sealed, e.frozen) } else { (false, false) };
        if old.is_none() && (!self.0.extensible.get() || (i >= e.items.len() && e.fixed_length)) { return false; }
        match new {
            Prop::Data { value, writable, enumerable: true, configurable } if writable != frozen && configurable != sealed => {
                if i >= e.items.len() { grow(&mut e.items, i + 1); }
                e.items[i] = Some(value);
            }
            _ => missing("an array element with attributes of its own"),
        }
        true
    }
    fn define_length(&self, e: &RefCell<Elements>, d: Desc) -> Result<bool, Value> {
        let len = match &d.value {
            Some(v) => { let n = to_number(v)?; let w = wrap32(n) as u32 as f64; if w != to_number(v)? { return throw("RangeError", "Invalid array length"); } w as usize }
            None => e.borrow().items.len(),
        };
        let old = self.own(&key("length")).expect("an array has a length");
        if Object::merge(&old, &Desc { value: Some(Value::from(len)), ..d.clone() }).is_none() { return Ok(false); }
        let mut e = e.borrow_mut();
        let mut kept = len;
        if len > e.items.len() { grow(&mut e.items, len); } else if e.sealed {
            // an element that cannot be deleted stops the cut
            while kept < e.items.len() && e.items[kept..].iter().any(|v| v.is_some()) { kept = e.items.iter().rposition(|v| v.is_some()).map_or(0, |i| i + 1); break; }
            e.items.truncate(kept);
        } else { e.items.truncate(len); }
        if d.writable == Some(false) { e.fixed_length = true; }
        Ok(kept == len)
    }
    /// Object.seal and Object.freeze.
    pub fn close(&self, freeze: bool) {
        if let Kind::Bytes(_) = &self.0.kind { missing("a Uint8Array that is sealed or frozen"); }
        self.prevent_extensions();
        if let Kind::Array(e) = &self.0.kind { let mut e = e.borrow_mut(); e.sealed = true; e.frozen |= freeze; e.fixed_length |= freeze; }
        for (k, p) in self.0.props.borrow_mut().iter_mut() {
            match p {
                Prop::Data { writable, configurable, .. } => {
                    *configurable = false; *writable &= !freeze;
                    if let (true, Kind::Arguments(vars)) = (freeze, &self.0.kind) { if let Some(v) = k.as_index().and_then(|i| vars.get(i)) { *v.borrow_mut() = None; } }
                }
                Prop::Accessor { configurable, .. } => *configurable = false,
                Prop::Missing(name) => missing(name),
            }
        }
    }
}
/// The layer keeps every place of an array, so one with millions of empty places is not for it.
fn grow(items: &mut Vec<Option<Value>>, len: usize) { if len > items.len() + (1 << 25) { missing("an array with more than 2^25 empty places") } items.resize(len, None); }
impl Object {
    pub(crate) fn forget(&self, k: &Key) { self.0.props.borrow_mut().shift_remove(k); }
    /// JavaScript has this property and the layer does not.
    pub fn lacks(&self, k: &Key) -> bool { matches!(self.0.props.borrow().get(k), Some(Prop::Missing(_))) }
}

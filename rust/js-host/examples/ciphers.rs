//! Holds `crypto`'s AES in GCM mode, `pbkdf2Sync` and `randomBytes` against what Node gave for the same calls
//! (examples/ciphers.cjs). Stopping is allowed; any other answer than Node's is WRONG. Given a second file, it also
//! encrypts as `cryptr` does and writes the values there, for Node's `cryptr` to open (`node ciphers.cjs --check`).
//! usage: ciphers <file> [<values>]
use js_value::{self as js, object::Kind, Value};
use std::collections::BTreeMap;
use std::sync::{atomic::{AtomicUsize, Ordering}, Arc, Mutex};

fn hex(b: &[u8]) -> String { b.iter().map(|x| format!("{x:02x}")).collect() }
fn text(v: &Value) -> String { js::to_string(v).ok().expect("a text").text() }
fn at(v: &Value, k: &'static str) -> Value { js::get(v, k).ok().expect("it can be read") }
fn crypto() -> Value { js_host::crypto::exports().ok().expect("the module") }
fn bytes_of(v: &Value) -> Option<Vec<u8>> { match v.as_object().map(|o| &o.0.kind) { Some(Kind::Bytes(b)) => Some(b.borrow().to_vec()), _ => None } }
fn buffer(h: &str) -> Value { js::method(&js_host::buffer::class(), "Buffer.from", vec![js::string(h), js::string("hex")]).ok().expect("bytes") }

/// A value in a call, from the form ciphers.cjs wrote it in.
fn given(j: &Value) -> Value {
    if !matches!(j, Value::Object(_)) { return j.clone(); }
    let has = |k: &'static str| !at(j, k).is_undefined();
    if has("b") { buffer(&text(&at(j, "b"))) }
    else if has("u") { Value::Undefined }
    else if has("n") { Value::Number(text(&at(j, "n")).parse().expect("a number")) }
    else if has("secret") { js::method(&crypto(), "crypto.createSecretKey", vec![buffer(&text(&at(j, "secret")))]).ok().expect("a key") }
    else if has("pub") { js::method(&crypto(), "crypto.createPublicKey", vec![at(j, "pub")]).ok().expect("a key") }
    else if has("fn") { js::realm::native("f", 0, |_| Ok(Value::Undefined)) }
    else { at(j, "o") }
}
fn shown(r: &Value, o: Option<&Value>) -> String {
    if o.is_some_and(|o| js::strict_equals(r, o)) { return "this".into(); }
    if js::truthy(&js::method(&js_host::buffer::class(), "Buffer.isBuffer", vec![r.clone()]).ok().expect("an answer")) {
        if let Some(b) = bytes_of(r) { return format!("buffer {}", hex(&b)); }
    }
    match r {
        Value::String(s) => format!("string {}", hex(s.text().as_bytes())),
        Value::Undefined => "undefined".into(),
        Value::Object(_) | Value::Null => "other object".into(),
        Value::Number(_) => "other number".into(),
        Value::Bool(_) => "other boolean".into(),
        Value::Symbol(_) => "other symbol".into(),
    }
}
fn thrown(e: &Value) -> String { format!("throws {} {} {}", text(&at(e, "name")), text(&at(e, "code")), text(&at(e, "message"))) }
fn method(f: &str) -> &'static str {
    match f { "update" => "update", "final" => "final", "getAuthTag" => "getAuthTag", "setAuthTag" => "setAuthTag", "setAAD" => "setAAD", "setAutoPadding" => "setAutoPadding", f => panic!("ciphers.cjs wrote a call of {f}") }
}
/// What js-host gives for each call of a case.
fn here(steps: &[Value]) -> Vec<String> {
    let crypto = crypto();
    let mut made: Option<Value> = None;
    steps.iter().map(|s| {
        let s = js::spread(s).ok().expect("a call");
        let (f, args) = (text(&s[0]), s[1..].iter().map(given).collect::<Vec<_>>());
        let r = match f.as_str() {
            "createCipheriv" => js::method(&crypto, "crypto.createCipheriv", args).map(|v| { made = Some(v); "made".to_string() }),
            "createDecipheriv" => js::method(&crypto, "crypto.createDecipheriv", args).map(|v| { made = Some(v); "made".to_string() }),
            "pbkdf2Sync" => js::method(&crypto, "crypto.pbkdf2Sync", args).map(|v| shown(&v, None)),
            "randomBytes" => js::method(&crypto, "crypto.randomBytes", args).map(|v| format!("length {}", text(&at(&v, "length")))),
            f => match &made { None => Ok("no object".into()), Some(o) => js::method(o, method(f), args).map(|v| shown(&v, Some(o))) },
        };
        r.unwrap_or_else(|e| thrown(&e))
    }).collect()
}
/// A value as `cryptr` encrypts it: salt, IV, tag and the data, in hexadecimal.
fn cryptr(secret: &str, plain: &str, salt_length: f64, iterations: f64) -> String {
    let crypto = crypto();
    let on = |v: &Value, f: &'static str, args: Vec<Value>| js::method(v, f, args).ok().expect(f);
    let (salt, iv) = (on(&crypto, "crypto.randomBytes", vec![Value::Number(salt_length)]), on(&crypto, "crypto.randomBytes", vec![Value::Number(16.0)]));
    let key = on(&crypto, "crypto.pbkdf2Sync", vec![js::string(secret), salt.clone(), Value::Number(iterations), Value::Number(32.0), js::string("sha512")]);
    let c = on(&crypto, "crypto.createCipheriv", vec![js::string("aes-256-gcm"), key, iv.clone()]);
    let (sealed, last) = (on(&c, "update", vec![js::string(plain), js::string("utf8")]), on(&c, "final", vec![]));
    let tag = on(&c, "getAuthTag", vec![]);
    [salt, iv, tag, sealed, last].iter().map(|v| hex(&bytes_of(v).expect("bytes"))).collect()
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let file = std::fs::read_to_string(args.get(1).expect("the file that ciphers.cjs wrote")).expect("it can be read");
    let mut lines = file.lines().map(String::from);
    let head = lines.next().expect("a first line");
    let cases: Arc<Vec<String>> = Arc::new(lines.collect());
    std::panic::set_hook(Box::new(|_| {}));
    let (next, wrong) = (Arc::new(AtomicUsize::new(0)), Arc::new(Mutex::new(BTreeMap::<String, (usize, String)>::new())));
    let mut stopped = BTreeMap::<String, usize>::new();
    // a stop ends its thread, and the next one goes on behind it with everything new
    while next.load(Ordering::SeqCst) < cases.len() {
        let (cases2, next2, wrong2) = (cases.clone(), next.clone(), wrong.clone());
        let done = std::thread::spawn(move || loop {
            js::global();
            let Some(line) = cases2.get(next2.fetch_add(1, Ordering::SeqCst)) else { return };
            let row = js::spread(&js::json(line).ok().expect("a case")).ok().expect("a row");
            let steps = js::spread(&row[0]).ok().expect("calls");
            let node: Vec<String> = js::spread(&row[1]).ok().expect("answers").iter().map(text).collect();
            let got = here(&steps);
            if let Some(i) = (0..node.len()).find(|&i| got.get(i) != Some(&node[i])) {
                let call = text(&js::spread(&steps[i]).ok().expect("a call")[0]);
                wrong2.lock().unwrap().entry(format!("{call}: Node {:?}, here {:?}", node[i], got.get(i))).or_insert((0, line.clone())).0 += 1;
            }
        }).join();
        if let Err(e) = done {
            *stopped.entry(e.downcast_ref::<String>().cloned().or(e.downcast_ref::<&str>().map(|s| s.to_string())).unwrap_or_default()).or_default() += 1;
        }
    }
    let wrong = wrong.lock().unwrap();
    let (w, s) = (wrong.values().map(|w| w.0).sum::<usize>(), stopped.values().sum::<usize>());
    println!("{} cases: {} same, {s} stopped, {w} WRONG", cases.len(), cases.len() - w - s);
    for (why, n) in &stopped { println!("  {n} {why}"); }
    for (what, (n, line)) in wrong.iter().take(40) { println!("WRONG {n} {}\n    {}", &what[..what.len().min(400)], &line[..line.len().min(400)]); }
    if let Some(out) = args.get(2) {
        let made = std::thread::spawn(move || {
            js::global();
            let cross = js::spread(&at(&js::json(&head).ok().expect("JSON"), "cross")).ok().expect("a list");
            cross.iter().enumerate().map(|(i, c)| {
                let c = js::spread(c).ok().expect("a row");
                let number = |v: &Value| match v { Value::Number(n) => *n, _ => panic!("a number") };
                format!("[{i},\"{}\"]", cryptr(&text(&c[0]), &text(&c[1]), number(&c[2]), number(&c[3])))
            }).collect::<Vec<_>>()
        }).join().unwrap_or_else(|e| panic!("encrypting as cryptr does stopped: {:?}", e.downcast_ref::<String>()));
        std::fs::write(out, format!("[{}]\n", made.join(","))).expect("it can be written");
        println!("{} values encrypted as cryptr does, in {out}", made.len());
    }
    std::process::exit((w > 0) as i32);
}

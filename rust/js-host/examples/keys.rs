//! Holds `crypto.createPrivateKey` and `createPublicKey` against what Node said of the same texts (examples/keys.cjs).
//! Stopping is allowed. Taking what Node refuses, refusing what Node takes, or taking it for another key is WRONG.
use js_value::{self as js, Value};
use std::sync::{atomic::{AtomicUsize, Ordering}, Arc, Mutex};

struct Case { text: String, f: &'static str, node: String }
fn text(v: &Value) -> String { if v.is_undefined() { String::new() } else { js::value::to_string(v).ok().expect("a text").text() } }
fn at(v: &Value, k: &'static str) -> String { text(&js::get(v, k).ok().expect("it can be read")) }
fn here(c: &Case) -> String {
    let crypto = js_host::crypto::exports().ok().expect("the module");
    match js::method(&crypto, c.f, vec![js::string(&c.text)]) {
        Err(_) => "throws".to_string(),
        Ok(k) => { let d = js::get(&k, "asymmetricKeyDetails").ok().expect("it can be read"); format!("{} {} {}{}", at(&k, "type"), at(&k, "asymmetricKeyType"), at(&d, "modulusLength"), at(&d, "namedCurve")) }
    }
}
fn main() {
    let path = std::env::args().nth(1).expect("the file that keys.cjs wrote");
    js::global(); // the language's own objects
    let rows = js::spread(&js::json(&std::fs::read_to_string(path).expect("it can be read")).ok().expect("it is JSON")).ok().expect("it is a list");
    let cases: Arc<Vec<Case>> = Arc::new(rows.iter().flat_map(|r| {
        let r = js::spread(r).ok().expect("a row");
        ["crypto.createPrivateKey", "crypto.createPublicKey"].into_iter().enumerate().map(|(i, f)| Case { text: text(&r[0]), f, node: text(&r[i + 1]) }).collect::<Vec<_>>()
    }).collect());
    std::panic::set_hook(Box::new(|_| {}));
    let (next, wrong) = (Arc::new(AtomicUsize::new(0)), Arc::new(Mutex::new(std::collections::BTreeMap::<String, (usize, String)>::new())));
    let mut stopped = std::collections::BTreeMap::<String, usize>::new();
    // a stop ends its thread, and the next one goes on behind it with everything new
    while next.load(Ordering::SeqCst) < cases.len() {
        let (cases2, next2, wrong2) = (cases.clone(), next.clone(), wrong.clone());
        let done = std::thread::spawn(move || loop {
            js::global();
            let Some(c) = cases2.get(next2.fetch_add(1, Ordering::SeqCst)) else { return };
            let got = here(c);
            if got != c.node { wrong2.lock().unwrap().entry(format!("{}: Node {:?}, here {got:?}", c.f, c.node)).or_insert((0, c.text.clone())).0 += 1; }
        }).join();
        if let Err(e) = done {
            let node = &cases[next.load(Ordering::SeqCst) - 1].node;
            *stopped.entry(format!("{} (Node: {})", e.downcast_ref::<String>().cloned().or(e.downcast_ref::<&str>().map(|s| s.to_string())).unwrap_or_default(), if node == "throws" { "throws" } else { "a key" })).or_default() += 1;
        }
    }
    let wrong = wrong.lock().unwrap();
    let (w, s) = (wrong.values().map(|w| w.0).sum::<usize>(), stopped.values().sum::<usize>());
    println!("{} cases: {} same, {s} stopped, {w} WRONG", cases.len(), cases.len() - w - s);
    for (why, n) in stopped { println!("  {n} {why}"); }
    for (what, (n, t)) in wrong.iter() { println!("WRONG {n} {what}\n    {t:?}"); }
    std::process::exit((w > 0) as i32);
}

//! Holds `URL` against what Node made of the same addresses: a file of rows `[what Node gave, address, base?]`, where what it
//! gave is the parts joined with U+0001, or `throws`. Stopping is allowed, and a different answer is WRONG.
//! usage: urls <file> [how many wrong ones to show]
use js_value::{self as js, Value};
use std::sync::{atomic::{AtomicUsize, Ordering}, Arc, Mutex};

fn here(args: &[String]) -> String {
    let class = js_host::url::class();
    match js::construct(&class, args.iter().map(|a| js::string(a)).collect()) {
        Err(_) => "throws".to_string(),
        Ok(u) => ["href", "origin", "protocol", "username", "password", "host", "hostname", "port", "pathname", "search", "hash"].map(|k| js::to_string(&js::get(&u, k).ok().expect("a part")).ok().expect("a text").text()).join("\u{1}"),
    }
}
fn main() {
    js::global(); // the language's own objects
    let rows = js::spread(&js::json(&std::fs::read_to_string(std::env::args().nth(1).expect("a file")).expect("it can be read")).ok().expect("it is JSON")).ok().expect("a list");
    let text = |v: &Value| js::to_string(v).ok().expect("a text").text();
    let rows: Arc<Vec<Vec<String>>> = Arc::new(rows.iter().map(|r| js::spread(r).ok().expect("a row").iter().map(text).collect()).collect());
    std::panic::set_hook(Box::new(|_| {}));
    let (next, wrong) = (Arc::new(AtomicUsize::new(0)), Arc::new(Mutex::new(vec![])));
    let mut stopped = std::collections::BTreeMap::<String, usize>::new();
    // a stop ends its thread, and the next one goes on behind it with everything new
    while next.load(Ordering::SeqCst) < rows.len() {
        let (rows, next, wrong) = (rows.clone(), next.clone(), wrong.clone());
        let done = std::thread::spawn(move || { js::global(); while let Some(r) = rows.get(next.fetch_add(1, Ordering::SeqCst)) { let got = here(&r[1..]); if got != r[0] { wrong.lock().unwrap().push((r.clone(), got)); } } }).join();
        if let Err(e) = done { *stopped.entry(e.downcast_ref::<String>().cloned().unwrap_or_default()).or_default() += 1; }
    }
    let wrong = wrong.lock().unwrap();
    let s = stopped.values().sum::<usize>();
    println!("{} addresses: {} same, {s} stopped, {} WRONG", rows.len(), rows.len() - s - wrong.len(), wrong.len());
    for (why, n) in stopped { println!("  {n} {why}"); }
    for (r, got) in wrong.iter().take(std::env::args().nth(2).map_or(40, |n| n.parse().expect("a number"))) {
        let (a, b): (Vec<&str>, Vec<&str>) = (r[0].split('\u{1}').collect(), got.split('\u{1}').collect());
        println!("  {:?} Node {:?}, here {:?}", &r[1..], a[0], if a[0] == b[0] { b.iter().zip(&a).find(|(x, y)| x != y).map(|(x, y)| format!("{y} / {x}")).unwrap_or_default() } else { b[0].to_string() });
    }
    std::process::exit(!wrong.is_empty() as i32);
}

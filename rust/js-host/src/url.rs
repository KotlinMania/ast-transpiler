//! `URL`, answered by `url`. It can be read. A change to one of its parts stops.
use crate::{class as new_class, fill, held, hold, once};
use ::url::{quirks, Url};
use js_value as js;
use js::realm::{methods, missing, proto};
use js::value::{key, to_string, Value};
use js::{Call, Completion, Form, Prop};

fn own(v: &Value) -> Result<&Url, Value> { match held::<Url>(v) { Some(u) => Ok(u), None => js::throw("TypeError", "Receiver must be an instance of class URL") } }
/// Node and `url` go by different versions of Unicode. These are letters that both know alike, held against each other one by one.
fn familiar(c: char) -> bool {
    matches!(c, '\0'..='\x7f' | '\u{ad}' | '\u{200b}' | '\u{200d}' | '\u{c0}'..='\u{24f}' | '\u{386}'..='\u{3ff}' | '\u{400}'..='\u{4bf}' | '\u{4c1}'..='\u{4ff}' | '\u{5d0}'..='\u{5ea}' | '\u{620}'..='\u{64a}' | '\u{e01}'..='\u{e2e}'
        | '\u{1e00}'..='\u{1e9d}' | '\u{1e9f}'..='\u{1eff}' | '\u{3002}' | '\u{3041}'..='\u{3096}' | '\u{30a1}'..='\u{30fa}' | '\u{4e00}'..='\u{9fff}' | '\u{ac00}'..='\u{d7a3}' | '\u{ff01}'..='\u{ff5e}')
}
/// Where `url` and Node read an address differently. In most of these it is Node that departs from the URL Standard.
fn unlike(text: &str, base: Option<&Url>, parsed: &Result<Url, ::url::ParseError>) -> Option<&'static str> {
    let text = &text.trim_matches(|c| c <= ' ').replace(['\t', '\n', '\r'], "");
    let slash = |c: char| c == '/' || c == '\\';
    let drive = |s: &str| s.len() > 1 && s.as_bytes()[0].is_ascii_alphabetic() && matches!(s.as_bytes()[1], b':' | b'|');
    let special = |u: &Url| matches!(u.scheme(), "http" | "https" | "ws" | "wss" | "ftp");
    if base.is_some_and(|b| b.cannot_be_a_base()) && Url::parse(text).is_err() { return Some("a URL relative to one that has no path of its own"); }
    let rest = match text.split_once(':') { Some((scheme, rest)) if !scheme.contains(['/', '\\', '?', '#']) => rest, _ => text };
    let host = rest.trim_start_matches(slash).split(['/', '\\', '?', '#']).next().unwrap_or("");
    let coded = host.to_ascii_lowercase().contains("xn--") && !parsed.as_ref().is_ok_and(|u| u.host_str().is_some_and(|h| quirks::domain_to_unicode(h).chars().all(familiar)));
    if rest != text || rest.starts_with(slash) {
        let escaped = host.as_bytes().windows(2).any(|w| w[0] == b'%' && matches!(w[1], b'8'..=b'9' | b'a'..=b'f' | b'A'..=b'F'));
        if coded || escaped || !host.chars().all(familiar) { return Some("a URL whose host has a letter that Unicode may have changed"); }
    }
    match parsed {
        Err(::url::ParseError::IdnaError) if host.contains(|c| matches!(c, '\u{590}'..='\u{6ff}')) => Some("a URL whose host breaks the rule for text from right to left"),
        Err(_) => (base.is_some_and(special) && text.chars().take_while(|c| slash(*c)).count() > 2).then_some("a URL with more than two slashes before its host"),
        Ok(u) if special(u) => None,
        Ok(u) if u.scheme() == "file" => {
            let usual = text.get(..8).is_some_and(|s| s.eq_ignore_ascii_case("file:///")) && drive(&text[8..]) && !text.contains("/.") && !text.contains(['\\', '|']);
            let path = rest.trim_start_matches(slash);
            if rest.len() - path.len() > 3 || path.as_bytes().windows(2).any(|w| w.iter().all(|b| slash(*b as char))) { return Some("a file URL with more slashes than it needs"); }
            (!usual && rest.split(slash).any(drive)).then_some("a file URL with a drive in this place")
        }
        Ok(u) if u.has_authority() && u.host_str().unwrap_or("").is_empty() && !host.is_empty() => Some("a URL with a user or a port but no host"),
        Ok(u) => (u.has_authority() && text.contains('\\') || u.path() == "/" && text.contains("/.")).then_some("a URL of another scheme with such a path"),
    }
}
fn new(cx: &Call) -> Completion {
    if cx.new_target.is_undefined() { return js::throw("TypeError", "Class constructor URL cannot be invoked without 'new'"); }
    if cx.args.is_empty() { missing("a URL made of nothing") }
    let input = to_string(&cx.arg(0))?;
    let base = match cx.arg(1) { Value::Undefined => None, b => {
        let text = to_string(&b)?.text();
        let b = Url::parse(&text);
        if let Some(what) = unlike(&text, None, &b) { missing(what) }
        Some(b)
    } };
    let parsed = match &base { None => Url::parse(&input.text()), Some(Ok(b)) => b.join(&input.text()), Some(Err(e)) => Err(*e) };
    // an invalid base is an error, whatever the address is
    if !matches!(&base, Some(Err(_))) {
        if let Some(what) = unlike(&input.text(), base.as_ref().and_then(|b| b.as_ref().ok()), &parsed) { missing(what) }
    }
    match parsed {
        Ok(u) => Ok(hold("URL", u)),
        Err(_) => {
            let Err(e) = js::throw::<Value>("TypeError", "Invalid URL") else { unreachable!() };
            if let Value::Object(o) = &e {
                o.put_prop(key("code"), Prop::plain(js::string("ERR_INVALID_URL")));
                o.put_prop(key("input"), Prop::plain(Value::String(input)));
                if !cx.arg(1).is_undefined() { o.put_prop(key("base"), Prop::plain(Value::String(to_string(&cx.arg(1))?))); }
            }
            Err(e)
        }
    }
}
type Part = fn(&Url) -> String;
const PARTS: [(&str, Part); 11] = [
    ("href", |u| quirks::href(u).into()), ("origin", quirks::origin), ("protocol", |u| quirks::protocol(u).into()), ("username", |u| quirks::username(u).into()), ("password", |u| quirks::password(u).into()), ("host", |u| quirks::host(u).into()),
    ("hostname", |u| quirks::hostname(u).into()), ("port", |u| quirks::port(u).into()), ("pathname", |u| quirks::pathname(u).into()), ("search", |u| quirks::search(u).into()), ("hash", |u| quirks::hash(u).into())];
pub fn class() -> Value {
    once("URL", || {
        let c = new_class("URL", None, 1, new);
        let p = proto("URL");
        for (name, part) in PARTS {
            let get = js::function(Form::Native, &format!("get {name}"), 0, move |cx| Ok(js::string(&part(own(&cx.this)?))));
            let set = js::function(Form::Native, &format!("set {name}"), 1, move |_| missing(&format!("a change to URL.prototype.{name}")));
            p.accessor(key(name), Some(get), Some(set), true);
        }
        methods(&p, &[("toString", 0, |cx| Ok(js::string(quirks::href(own(&cx.this)?)))), ("toJSON", 0, |cx| Ok(js::string(quirks::href(own(&cx.this)?))))]);
        fill(&p, "URL.prototype");
        fill(&c, "URL");
        c
    })
}

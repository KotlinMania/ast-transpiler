//! `path`, answered by `std::path`. Only `extname` so far, which is what the packages that are translated use.
use crate::{fill, functions, once, wrong};
use js_value as js;
use js::value::Value;
use js::{Call, Completion};
use std::path::Path;

fn extname(cx: &Call) -> Completion {
    let Value::String(s) = cx.arg(0) else { return wrong("\"path\" argument", "of type string", &cx.arg(0)) };
    let units = s.units();
    let path = s.text();
    let name = path.trim_end_matches(std::path::is_separator);
    // `Path` passes over a last `.`, and JavaScript takes it for the name
    if name == "." || name.strip_suffix('.').is_some_and(|b| b.ends_with(std::path::is_separator)) { return Ok(js::string("")); }
    // counted from the end, so that half of a surrogate pair stays as it is
    let Some(ext) = Path::new(name).extension().and_then(|e| e.to_str()) else { return Ok(js::string("")) };
    let end = units.len() - (path.len() - name.len());
    Ok(js::units(&units[end - ext.encode_utf16().count() - 1..end]))
}
pub fn exports() -> Completion {
    Ok(once("path", || { let o = js::object(); functions(&o, &[("extname", 1, extname)]); fill(&o, "path"); o }))
}

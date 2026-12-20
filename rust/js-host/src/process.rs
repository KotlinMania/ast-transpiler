//! `process`: what `std::env` knows of the program, and the release of Node that this crate is held against.
use crate::{fill, names::NODE, once};
use js_value as js;
use js::value::{JsString, Key, Value};
use js::{Object, Prop};

pub fn object() -> Value {
    once("process", || {
        let env: Object = js::object();
        for (k, v) in std::env::vars_os() { env.put_prop(Key::String(JsString::from(k.to_string_lossy().into_owned())), Prop::plain(js::string(&v.to_string_lossy()))); }
        let platform = match std::env::consts::OS { "macos" => "darwin", "windows" => "win32", os => os };
        let o = js::object().with("version", js::string(NODE)).with("platform", js::string(platform)).with("env", Value::Object(env));
        fill(&o, "process");
        o
    })
}

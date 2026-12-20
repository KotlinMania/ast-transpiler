//! `stream`. No library of KotlinMania's is one, so there is only a class to inherit from, and everything it would do stops.
use crate::{class, fill, once};
use js_value as js;
use js::realm::{missing, proto};
use js::Completion;

pub fn exports() -> Completion {
    Ok(once("stream", || {
        let c = class("Stream", None, 1, |_| missing("stream.Stream"));
        let this = js::Value::Object(c.clone());
        c.put_prop(js::value::key("Stream"), js::Prop::plain(this));
        fill(&proto("Stream"), "stream.prototype");
        fill(&c, "stream");
        c
    }))
}

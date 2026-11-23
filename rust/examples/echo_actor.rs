use serde_json::{json, Value};
use stageforge_actor::Actor;

fn main() -> std::io::Result<()> {
    let mut actor = Actor::new("rustEcho");
    actor
        .on("ECHO", |_ctx, payload| Ok(payload))
        .on("FAIL", |_ctx, payload| {
            Err(payload
                .as_str()
                .unwrap_or("intentional failure")
                .to_owned())
        })
        .on("PUSH_TO", |ctx, payload| {
            let target = payload
                .get("target")
                .and_then(Value::as_str)
                .ok_or_else(|| "PUSH_TO needs {target}".to_owned())?
                .to_owned();
            let value = payload.get("value").cloned().unwrap_or(Value::Null);
            let handle = ctx.handle.clone();
            std::thread::spawn(move || {
                let _ = handle.post(&target, "PUSHED", json!({ "from": handle.actor_id(), "value": value }));
            });
            Ok(Value::Bool(true))
        });
    actor.run_stdio()
}

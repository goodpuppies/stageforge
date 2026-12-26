//! Cross-platform StageForge native actor runtime (protocol v1 NDJSON over stdio).
//!
//! Works identically on Windows, Linux, and macOS:
//! - Control messages arrive on `stdin` and depart on `stdout` as newline-delimited JSON.
//! - Logs must go to `stderr` so `stdout` stays clean protocol frames.
//! - High-rate / bulk media (DMA-BUFs, RTP, WebTransport) should use dedicated transports,
//!   not the actor control channel.

mod parent;
pub use parent::{exit_with_parent, PARENT_PID_ENV};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::{self, BufRead, Write};
use std::sync::{Arc, Mutex};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Address {
    pub fm: String,
    pub to: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Message {
    pub address: Address,
    #[serde(rename = "type")]
    pub msg_type: String,
    #[serde(default)]
    pub payload: Value,
}

#[derive(Debug, Deserialize)]
struct InboundEnvelope {
    kind: String,
    data: Option<Message>,
}

/// Thread-safe handle for pushing StageForge messages from background threads (capture loops,
/// Wayland/PipeWire watchers, WGC callbacks, etc.) back to JS/Deno or other actors.
#[derive(Clone)]
pub struct ActorHandle {
    actor_id: Arc<String>,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
}

impl ActorHandle {
    pub fn actor_id(&self) -> &str {
        &self.actor_id
    }

    /// Send a fire-and-forget StageForge message to `to`.
    pub fn post(&self, to: &str, msg_type: &str, payload: Value) -> io::Result<()> {
        let envelope = json!({
            "kind": "message",
            "data": {
                "address": {
                    "fm": self.actor_id.as_str(),
                    "to": to,
                },
                "type": msg_type,
                "payload": payload,
            }
        });
        let mut line = serde_json::to_string(&envelope)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        line.push('\n');
        let mut out = self.writer.lock().unwrap();
        out.write_all(line.as_bytes())?;
        out.flush()
    }

    fn send_ready(&self) -> io::Result<()> {
        let ready = json!({
            "kind": "ready",
            "actorId": self.actor_id.as_str(),
            "protocol": 1,
            "ownership": "external",
        });
        let mut line = serde_json::to_string(&ready)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        line.push('\n');
        let mut out = self.writer.lock().unwrap();
        out.write_all(line.as_bytes())?;
        out.flush()
    }
}

/// Per-message dispatch context passed to handlers.
pub struct Context<'a> {
    pub sender: &'a str,
    pub msg_type: &'a str,
    pub handle: &'a ActorHandle,
    pub address_book: &'a HashSet<String>,
}

type HandlerFn = Box<dyn FnMut(&Context<'_>, Value) -> Result<Value, String> + Send>;

/// Minimal StageForge native actor hosting handlers over cross-platform stdio.
pub struct Actor {
    name: String,
    actor_id: String,
    handle: ActorHandle,
    handlers: HashMap<String, HandlerFn>,
    address_book: HashSet<String>,
    on_shutdown: Option<Box<dyn FnMut() + Send>>,
}

impl Actor {
    /// Create a new native actor with identity `<name>@<uuid-v4>`.
    pub fn new(name: impl Into<String>) -> Self {
        let name = name.into();
        let actor_id = format!("{name}@{}", Uuid::new_v4());
        Self::with_writer(name, actor_id, Box::new(io::stdout()))
    }

    /// Create an actor with a custom writer (useful for unit tests).
    pub fn with_writer(name: String, actor_id: String, writer: Box<dyn Write + Send>) -> Self {
        let handle = ActorHandle {
            actor_id: Arc::new(actor_id.clone()),
            writer: Arc::new(Mutex::new(writer)),
        };
        Self {
            name,
            actor_id,
            handle,
            handlers: HashMap::new(),
            address_book: HashSet::new(),
            on_shutdown: None,
        }
    }

    pub fn actor_id(&self) -> &str {
        &self.actor_id
    }

    pub fn handle(&self) -> ActorHandle {
        self.handle.clone()
    }

    /// Register a handler for StageForge message `msg_type`.
    pub fn on<F>(&mut self, msg_type: impl Into<String>, handler: F) -> &mut Self
    where
        F: FnMut(&Context<'_>, Value) -> Result<Value, String> + Send + 'static,
    {
        self.handlers.insert(msg_type.into(), Box::new(handler));
        self
    }

    /// Register a cleanup hook invoked on `SHUTDOWN` or `stdin` EOF.
    pub fn on_shutdown<F>(&mut self, hook: F) -> &mut Self
    where
        F: FnMut() + Send + 'static,
    {
        self.on_shutdown = Some(Box::new(hook));
        self
    }

    /// Announce readiness on `stdout` and process StageForge messages from `stdin` until
    /// `SHUTDOWN` or EOF.
    pub fn run_stdio(mut self) -> io::Result<()> {
        self.handle.send_ready()?;
        let stdin = io::stdin();
        self.run_reader(stdin.lock())
    }

    /// Process NDJSON StageForge messages from any `BufRead` source.
    pub fn run_reader<R: BufRead>(&mut self, reader: R) -> io::Result<()> {
        for line_res in reader.lines() {
            let line = match line_res {
                Ok(l) => l,
                Err(_) => break,
            };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let envelope: InboundEnvelope = match serde_json::from_str(trimmed) {
                Ok(env) => env,
                Err(err) => {
                    eprintln!("[stageforge-actor:{}] bad envelope: {err}", self.name);
                    continue;
                }
            };
            if envelope.kind != "message" {
                continue;
            }
            let Some(msg) = envelope.data else {
                continue;
            };
            if self.dispatch(msg)? {
                break;
            }
        }
        if let Some(hook) = self.on_shutdown.as_mut() {
            hook();
        }
        Ok(())
    }

    /// Dispatch one message. Returns `Ok(true)` if the actor should exit.
    fn dispatch(&mut self, msg: Message) -> io::Result<bool> {
        let (base_type, callback_id) = match msg.msg_type.split_once(':') {
            Some((base, cb)) => (base, Some(cb)),
            None => (msg.msg_type.as_str(), None),
        };

        let mut should_exit = false;
        let result: Result<Value, String> = match base_type {
            "INIT" => Ok(Value::Bool(true)),
            // Keepalive probe from TypeScript actors.
            "PING" => Ok(Value::Bool(true)),
            "ADDCONTACT" => {
                match &msg.payload {
                    Value::String(id) => {
                        self.address_book.insert(id.clone());
                    }
                    Value::Array(arr) => {
                        for v in arr {
                            if let Some(id) = v.as_str() {
                                self.address_book.insert(id.to_owned());
                            }
                        }
                    }
                    _ => {}
                }
                Ok(Value::Bool(true))
            }
            "REMOVECONTACT" => {
                match &msg.payload {
                    Value::String(id) => {
                        self.address_book.remove(id);
                    }
                    Value::Array(arr) => {
                        for v in arr {
                            if let Some(id) = v.as_str() {
                                self.address_book.remove(id);
                            }
                        }
                    }
                    _ => {}
                }
                Ok(Value::Bool(true))
            }
            "__HEALTH__" | "HEALTH" if !self.handlers.contains_key(base_type) => Ok(json!({
                "id": self.actor_id,
                "name": self.name,
                "addressBookSize": self.address_book.len(),
            })),
            "SHUTDOWN" | "SHUTDOWN_AND_CLOSE" | "__SHUTDOWN__" => {
                should_exit = true;
                // SHUTDOWN_AND_CLOSE is what `postal.shutdown` sends; the hook is
                // registered as SHUTDOWN either way, and the process exits after both.
                let hook = if base_type == "SHUTDOWN_AND_CLOSE" { "SHUTDOWN" } else { base_type };
                if let Some(handler) = self.handlers.get_mut(hook) {
                    let ctx = Context {
                        sender: &msg.address.fm,
                        msg_type: hook,
                        handle: &self.handle,
                        address_book: &self.address_book,
                    };
                    handler(&ctx, msg.payload)
                } else {
                    Ok(Value::Bool(true))
                }
            }
            _ => {
                if let Some(handler) = self.handlers.get_mut(base_type) {
                    let ctx = Context {
                        sender: &msg.address.fm,
                        msg_type: base_type,
                        handle: &self.handle,
                        address_book: &self.address_book,
                    };
                    handler(&ctx, msg.payload)
                } else {
                    Err(format!("Function not found for message type: {base_type}"))
                }
            }
        };

        if let Some(cb) = callback_id {
            let reply_type = format!("{base_type}:{cb}");
            match result {
                Ok(val) => {
                    self.handle.post(&msg.address.fm, &reply_type, val)?;
                }
                Err(message) => {
                    self.handle.post(
                        &msg.address.fm,
                        &reply_type,
                        json!({
                            "__actorError": {
                                "message": message,
                                "type": base_type,
                                "event": "handler-failed",
                            }
                        }),
                    )?;
                }
            }
        }

        Ok(should_exit)
    }
}

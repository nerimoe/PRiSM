//! Lines the platform has this client keep: connections to somebody else's
//! service, such as a Mijia account's push broker or the shop's Home Assistant.
//!
//! This follows a recipe and knows no protocol. The recipe says where to
//! connect, what to say first and which answers to wait for, what keeps the
//! connection alive and which frames nobody needs. Everything else heard is
//! sent to the platform as it came (`line.heard`), which reads it. So a change
//! in what is subscribed to, or how it is understood, is no change here. The
//! platform's own gateway (`packages/gateway` in PRiSM) follows the same
//! recipes. HINATA IO has the same file but for the line that names
//! `init_websocket` and `health_report`; keep the two alike.
//!
//! Nothing here touches a game: failures are logged, reported and retried.

use futures_util::{SinkExt, StreamExt};
use log::{info, warn};
use reqwest_websocket::{Message, WebSocket};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{Notify, mpsc};
use tokio::task::JoinHandle;
use tokio::time::{Instant, sleep, sleep_until, timeout};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;

use crate::ws::{ConnectError, init_websocket};

/// How long one address gets to answer before the next is tried.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const OPENING_TIMEOUT_MS: u64 = 20_000;
/// The first wait and the longest, after a connection ended or could not be made.
const RETRY: (Duration, Duration) = (Duration::from_secs(2), Duration::from_secs(300));
/// The same after the opening was refused: the same words will most likely be refused again.
const REFUSED_RETRY: (Duration, Duration) = (Duration::from_secs(30), Duration::from_secs(900));
/// Events kept while they cannot be sent. Past this the oldest frames go, and the platform is told how many.
const KEPT_EVENTS: usize = 200;
/// No MQTT packet a subscriber gets is near this; one that claims to be is not MQTT.
const MAX_PACKET: usize = 1024 * 1024;
const SEQUENCE: &str = "$seq";

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(untagged)]
pub(crate) enum Frame {
    Text(String),
    #[serde(deserialize_with = "bytes_from_wire")]
    Bytes(Vec<u8>),
}

fn bytes_from_wire<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Vec<u8>, D::Error> {
    #[derive(Deserialize)]
    struct Wire {
        b64: String,
    }
    URL_SAFE_NO_PAD.decode(Wire::deserialize(deserializer)?.b64).map_err(serde::de::Error::custom)
}

impl Frame {
    fn to_wire(&self) -> Value {
        match self {
            Frame::Text(text) => Value::String(text.clone()),
            Frame::Bytes(bytes) => json!({ "b64": URL_SAFE_NO_PAD.encode(bytes) }),
        }
    }
}

/// A frame matches when it has all of what is named.
#[derive(Clone, Debug, PartialEq, Deserialize)]
pub(crate) struct Matcher {
    includes: Option<String>,
    /// `[offset, value]`; UTF-16 code units for text.
    bytes: Option<Vec<(usize, u16)>>,
}

impl Matcher {
    fn matches(&self, frame: &Frame) -> bool {
        if let Some(part) = &self.includes {
            let found = match frame {
                Frame::Text(text) => text.contains(part.as_str()),
                Frame::Bytes(bytes) => String::from_utf8_lossy(bytes).contains(part.as_str()),
            };
            if !found {
                return false;
            }
        }
        self.bytes.iter().flatten().all(|(at, value)| match frame {
            Frame::Text(text) => text.encode_utf16().nth(*at) == Some(*value),
            Frame::Bytes(bytes) => bytes.get(*at).map(|byte| u16::from(*byte)) == Some(*value),
        })
    }
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
pub(crate) struct Step {
    r#await: Option<Matcher>,
    send: Option<Frame>,
}

#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Framing {
    Mqtt,
    Raw,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub(crate) enum Transport {
    /// Tried in order, starting from the one that worked last; the shop-local address comes first.
    Websocket { urls: Vec<String> },
    Tcp { host: String, port: u16, tls: bool, framing: Framing },
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KeepAlive {
    every_ms: u64,
    send: Frame,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Recipe {
    transport: Transport,
    opening: Vec<Step>,
    opening_timeout_ms: Option<u64>,
    keep_alive: Option<KeepAlive>,
    silent_ms: Option<u64>,
    #[serde(default)]
    ignore: Vec<Matcher>,
    gather_ms: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
pub(crate) struct Line {
    id: String,
    recipe: Recipe,
}

/// All the lines this client is to keep; whatever it kept before is over. `term`
/// names the assignment in everything said about it.
#[derive(Clone, Debug, PartialEq, Deserialize)]
pub(crate) struct KeepLines {
    term: u64,
    lines: Vec<Line>,
}

/// One line's health, as the heartbeat reports it.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct LineHealth {
    pub line: String,
    pub term: u64,
    pub connected: bool,
    pub error: Option<String>,
}

/// The heartbeat's `ha`: how each line of the assignment is doing. It is also what renews the assignment.
pub(crate) fn health_report(lines: &[LineHealth]) -> Value {
    lines
        .iter()
        .map(|line| json!({ "connection": line.line, "term": line.term, "connected": line.connected, "error": line.error }))
        .collect()
}

type Health = Arc<Mutex<Vec<LineHealth>>>;

/// Keeps the lines of the current assignment, one task for each.
pub(crate) struct LineKeeper {
    tx: mpsc::Sender<String>,
    tasks: Mutex<Vec<JoinHandle<()>>>,
    health: Health,
}

impl LineKeeper {
    pub(crate) fn new(tx: mpsc::Sender<String>) -> Self {
        Self { tx, tasks: Mutex::new(Vec::new()), health: Arc::new(Mutex::new(Vec::new())) }
    }

    /// Take up an assignment. One that cannot be read ends the old one all the same.
    pub(crate) fn keep(&self, assignment: Value) {
        self.stop();
        let KeepLines { term, lines } = match serde_json::from_value(assignment) {
            Ok(assignment) => assignment,
            Err(e) => {
                warn!("Lines ignored: {e}");
                return;
            }
        };
        info!("Keeping {} line(s) for the shop, term {term}", lines.len());
        // Down until its opening is done: a beat before that must not claim otherwise.
        *self.health.lock().unwrap() = lines
            .iter()
            .map(|line| LineHealth { line: line.id.clone(), term, connected: false, error: Some("not connected yet".to_string()) })
            .collect();
        let mut tasks = self.tasks.lock().unwrap();
        for line in lines {
            let outbox = Arc::new(Outbox::new(term, line.id.clone(), Duration::from_millis(line.recipe.gather_ms.unwrap_or(1000))));
            tasks.push(tokio::spawn(outbox.clone().run(self.tx.clone())));
            tasks.push(tokio::spawn(run_line(line, outbox, self.health.clone())));
        }
    }

    /// Drop the assignment, and with it the tokens it carried.
    pub(crate) fn stop(&self) {
        self.health.lock().unwrap().clear();
        for task in self.tasks.lock().unwrap().drain(..) {
            task.abort();
        }
    }

    pub(crate) fn health(&self) -> Vec<LineHealth> {
        self.health.lock().unwrap().clone()
    }
}

impl Drop for LineKeeper {
    fn drop(&mut self) {
        self.stop();
    }
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|since| since.as_millis() as u64).unwrap_or(0)
}

/// What was heard on one line and not sent yet. Sent together, at least `gather` apart.
struct Outbox {
    term: u64,
    line: String,
    gather: Duration,
    waiting: Mutex<(VecDeque<Value>, u64)>,
    changed: Notify,
}

impl Outbox {
    fn new(term: u64, line: String, gather: Duration) -> Self {
        Self { term, line, gather, waiting: Mutex::new((VecDeque::new(), 0)), changed: Notify::new() }
    }

    fn push(&self, event: Value) {
        let mut waiting = self.waiting.lock().unwrap();
        waiting.0.push_back(event);
        while waiting.0.len() > KEPT_EVENTS {
            let oldest = waiting.0.iter().position(|event| event["type"] == "frame").unwrap_or(0);
            waiting.0.remove(oldest);
            waiting.1 += 1;
        }
        self.changed.notify_one();
    }

    async fn run(self: Arc<Self>, tx: mpsc::Sender<String>) {
        loop {
            self.changed.notified().await;
            // Waits for room before anything is taken, so nothing is lost to a full queue.
            let Ok(room) = tx.reserve().await else { return };
            let (events, dropped) = {
                let mut waiting = self.waiting.lock().unwrap();
                (waiting.0.drain(..).collect::<Vec<_>>(), std::mem::take(&mut waiting.1))
            };
            if events.is_empty() {
                continue;
            }
            // `now` lets the platform put the times right when this clock is wrong.
            room.send(
                json!({
                    "jsonrpc": "2.0",
                    "method": "line.heard",
                    "params": { "term": self.term, "line": self.line, "now": now_ms(), "events": events, "dropped": dropped },
                })
                .to_string(),
            );
            sleep(self.gather).await;
        }
    }
}

fn set_health(health: &Health, outbox: &Outbox, error: Option<String>) {
    // The assignment may have ended meanwhile, and then it is not this task's to report.
    if let Some(entry) = health.lock().unwrap().iter_mut().find(|entry| entry.line == outbox.line && entry.term == outbox.term) {
        entry.connected = error.is_none();
        entry.error = error;
    }
}

trait Stream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Stream for T {}

enum Connection {
    Websocket(Box<WebSocket>),
    Tcp { stream: Box<dyn Stream>, framing: Framing, buffer: Vec<u8> },
}

impl Connection {
    async fn make(transport: &Transport, address: usize) -> Result<Self, String> {
        match transport {
            Transport::Websocket { urls } => {
                let ws = init_websocket(&urls[address], "").await.map_err(|e| match e {
                    ConnectError::Unauthorized(status) => format!("refused with HTTP {status}"),
                    ConnectError::Other(message) => message,
                })?;
                Ok(Connection::Websocket(Box::new(ws)))
            }
            Transport::Tcp { host, port, tls, framing } => {
                let tcp = TcpStream::connect((host.as_str(), *port)).await.map_err(|e| e.to_string())?;
                let stream: Box<dyn Stream> = if *tls {
                    let connector = native_tls::TlsConnector::new().map_err(|e| e.to_string())?;
                    Box::new(tokio_native_tls::TlsConnector::from(connector).connect(host, tcp).await.map_err(|e| e.to_string())?)
                } else {
                    Box::new(tcp)
                };
                Ok(Connection::Tcp { stream, framing: *framing, buffer: Vec::new() })
            }
        }
    }

    async fn send(&mut self, frame: Frame) -> Result<(), String> {
        match (self, frame) {
            (Connection::Websocket(ws), Frame::Text(text)) => ws.send(Message::Text(text)).await.map_err(|e| e.to_string()),
            (Connection::Websocket(ws), Frame::Bytes(bytes)) => ws.send(Message::Binary(bytes.into())).await.map_err(|e| e.to_string()),
            (Connection::Tcp { stream, .. }, frame) => {
                let bytes = match frame {
                    Frame::Text(text) => text.into_bytes(),
                    Frame::Bytes(bytes) => bytes,
                };
                stream.write_all(&bytes).await.map_err(|e| e.to_string())?;
                stream.flush().await.map_err(|e| e.to_string())
            }
        }
    }

    /// The next frame. Safe to give up on and call again: what was read of a frame so far is kept.
    async fn next(&mut self) -> Result<Frame, String> {
        match self {
            Connection::Websocket(ws) => loop {
                match ws.next().await {
                    Some(Ok(Message::Text(text))) => return Ok(Frame::Text(text.to_string())),
                    Some(Ok(Message::Binary(bytes))) => return Ok(Frame::Bytes(bytes.to_vec())),
                    Some(Ok(Message::Close { .. })) | None => return Err("the connection ended".to_string()),
                    Some(Ok(_)) => continue,
                    Some(Err(e)) => return Err(e.to_string()),
                }
            },
            Connection::Tcp { stream, framing, buffer } => loop {
                if let Some(frame) = cut(buffer, *framing)? {
                    return Ok(Frame::Bytes(frame));
                }
                let mut chunk = [0u8; 4096];
                match stream.read(&mut chunk).await {
                    Ok(0) => return Err("the connection ended".to_string()),
                    Ok(read) => buffer.extend_from_slice(&chunk[..read]),
                    Err(e) => return Err(e.to_string()),
                }
            },
        }
    }
}

/// Take one frame off the front of what was read: a whole MQTT packet, or for `raw` all there is.
fn cut(buffer: &mut Vec<u8>, framing: Framing) -> Result<Option<Vec<u8>>, String> {
    if framing == Framing::Raw {
        return Ok((!buffer.is_empty()).then(|| std::mem::take(buffer)));
    }
    let mut length = 0usize;
    for index in 0..4 {
        let Some(byte) = buffer.get(1 + index) else { return Ok(None) };
        length |= usize::from(byte & 127) << (7 * index);
        if byte & 128 == 0 {
            let end = 2 + index + length;
            if end > MAX_PACKET {
                return Err("a packet is too large".to_string());
            }
            return Ok((buffer.len() >= end).then(|| buffer.drain(..end).collect()));
        }
    }
    Err("this is not MQTT".to_string())
}

/// Why a line is down. `slow`: it was refused, so there is no hurry to ask again.
struct Failure {
    reason: String,
    step: usize,
    slow: bool,
    frame: Option<Frame>,
}

/// Numbers what is sent on one connection, for services that want each command's id larger than the last.
#[derive(Default)]
struct Sequence(u64);

impl Sequence {
    fn number(&mut self, frame: &Frame) -> Frame {
        match frame {
            Frame::Text(text) if text.contains(SEQUENCE) => {
                self.0 += 1;
                Frame::Text(text.replace(SEQUENCE, &self.0.to_string()))
            }
            other => other.clone(),
        }
    }
}

async fn open(recipe: &Recipe, address: usize, sequence: &mut Sequence) -> Result<Connection, Failure> {
    let fast = |reason: String| Failure { reason, step: 0, slow: false, frame: None };
    let mut connection = timeout(CONNECT_TIMEOUT, Connection::make(&recipe.transport, address))
        .await
        .map_err(|_| fast("no answer in time".to_string()))?
        .map_err(fast)?;
    let mut reached = 0;
    let opening = async {
        for (step, turn) in recipe.opening.iter().enumerate() {
            reached = step;
            let refused = |reason: String, frame: Option<Frame>| Failure { reason, step, slow: true, frame };
            if let Some(expected) = &turn.r#await {
                let frame = connection.next().await.map_err(|e| refused(format!("ended before it was open: {e}"), None))?;
                if !expected.matches(&frame) {
                    return Err(refused("the opening heard something else than it expects".to_string(), Some(frame)));
                }
            }
            if let Some(frame) = &turn.send {
                connection.send(sequence.number(frame)).await.map_err(|e| refused(format!("could not send: {e}"), None))?;
            }
        }
        Ok(())
    };
    let done = timeout(Duration::from_millis(recipe.opening_timeout_ms.unwrap_or(OPENING_TIMEOUT_MS)), opening).await;
    match done {
        Ok(Ok(())) => Ok(connection),
        Ok(Err(failure)) => Err(failure),
        Err(_) => Err(Failure { reason: "the opening took too long".to_string(), step: reached, slow: true, frame: None }),
    }
}

/// Listen until the connection ends, and answer why it did.
async fn listen(recipe: &Recipe, connection: &mut Connection, sequence: &mut Sequence, outbox: &Outbox) -> String {
    let far = Duration::from_secs(365 * 24 * 3600);
    let every = recipe.keep_alive.as_ref().map(|alive| Duration::from_millis(alive.every_ms.max(1000)));
    let silent = recipe.silent_ms.filter(|ms| *ms > 0).map(Duration::from_millis);
    let mut beat = Instant::now() + every.unwrap_or(far);
    let mut deadline = Instant::now() + silent.unwrap_or(far);
    loop {
        tokio::select! {
            heard = connection.next() => match heard {
                Ok(frame) => {
                    deadline = Instant::now() + silent.unwrap_or(far);
                    if !recipe.ignore.iter().any(|matcher| matcher.matches(&frame)) {
                        outbox.push(json!({ "type": "frame", "at": now_ms(), "frame": frame.to_wire() }));
                    }
                }
                Err(reason) => return reason,
            },
            _ = sleep_until(beat) => {
                beat = Instant::now() + every.unwrap_or(far);
                if let Some(alive) = &recipe.keep_alive {
                    if let Err(e) = connection.send(sequence.number(&alive.send)).await {
                        return format!("could not send: {e}");
                    }
                }
            }
            _ = sleep_until(deadline) => return "nothing heard for too long".to_string(),
        }
    }
}

async fn run_line(line: Line, outbox: Arc<Outbox>, health: Health) {
    let recipe = &line.recipe;
    let addresses = match &recipe.transport {
        Transport::Websocket { urls } => urls.len(),
        Transport::Tcp { .. } => 1,
    };
    if addresses == 0 {
        set_health(&health, &outbox, Some("no address to connect to".to_string()));
        return;
    }
    let mut attempts = 0u32;
    // The address that worked last goes first, so one that cannot be reached costs its wait only once.
    let mut first = 0;
    loop {
        let mut failures: Vec<Failure> = Vec::new();
        for turn in 0..addresses {
            let address = (first + turn) % addresses;
            let mut sequence = Sequence::default();
            match open(recipe, address, &mut sequence).await {
                Ok(mut connection) => {
                    first = address;
                    attempts = 0;
                    failures.clear();
                    outbox.push(json!({ "type": "open", "at": now_ms() }));
                    set_health(&health, &outbox, None);
                    let reason = listen(recipe, &mut connection, &mut sequence, &outbox).await;
                    warn!("Line {} ended: {reason}", line.id);
                    outbox.push(json!({ "type": "closed", "at": now_ms(), "reason": reason }));
                    set_health(&health, &outbox, Some(reason));
                    break;
                }
                Err(failure) => {
                    warn!("Line {} could not open: {}", line.id, failure.reason);
                    failures.push(failure);
                }
            }
        }
        attempts += 1;
        // Down is only said once every address has had its turn. The one that got furthest says why.
        let mut retry = RETRY;
        let reasons = failures.iter().map(|failure| failure.reason.as_str()).collect::<Vec<_>>().join("; ");
        if let Some(failure) = failures.into_iter().max_by_key(|failure| (failure.slow, failure.step)) {
            if failure.slow {
                retry = REFUSED_RETRY;
            }
            let mut event = json!({ "type": "refused", "at": now_ms(), "step": failure.step, "reason": reasons });
            if let Some(frame) = &failure.frame {
                event["frame"] = frame.to_wire();
            }
            outbox.push(event);
            set_health(&health, &outbox, Some(reasons));
        }
        sleep(std::cmp::min(retry.0 * 2u32.saturating_pow((attempts - 1).min(16)), retry.1)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    async fn heard(rx: &mut mpsc::Receiver<String>) -> Value {
        let message = timeout(Duration::from_secs(5), rx.recv()).await.expect("in time").expect("a message");
        let message: Value = serde_json::from_str(&message).unwrap();
        assert_eq!(message["method"], "line.heard");
        assert!(message.get("id").is_none(), "a notification carries no id");
        message["params"].clone()
    }

    fn mqtt(port: u16, first: &[u8]) -> Value {
        json!({ "term": 4, "lines": [{ "id": "mi_1", "recipe": {
            "transport": { "kind": "tcp", "host": "127.0.0.1", "port": port, "tls": false, "framing": "mqtt" },
            "opening": [
                { "send": { "b64": URL_SAFE_NO_PAD.encode(first) } },
                { "await": { "bytes": [[0, 0x20], [3, 0]] }, "send": { "b64": URL_SAFE_NO_PAD.encode([0x82, 1, 7]) } }
            ],
            "keepAlive": { "everyMs": 45000, "send": { "b64": "wAA" } },
            "silentMs": 120000,
            "ignore": [{ "bytes": [[0, 0xd0]] }],
            "gatherMs": 10
        } }] })
    }

    #[test]
    fn cuts_whole_packets_out_of_what_was_read() {
        let mut buffer = vec![0xd0];
        assert_eq!(cut(&mut buffer, Framing::Mqtt), Ok(None));
        buffer.extend([0, 0x30, 0x81, 0x01]);
        assert_eq!(cut(&mut buffer, Framing::Mqtt), Ok(Some(vec![0xd0, 0])));
        assert_eq!(cut(&mut buffer, Framing::Mqtt), Ok(None));
        buffer.extend([7u8; 130]);
        assert_eq!(cut(&mut buffer, Framing::Mqtt).unwrap().unwrap().len(), 3 + 129);
        assert_eq!(buffer, vec![7]);
        assert!(cut(&mut vec![0x30, 0xff, 0xff, 0xff, 0xff], Framing::Mqtt).is_err());
        assert!(cut(&mut vec![0x30, 0xff, 0xff, 0xff, 0x7f], Framing::Mqtt).is_err());
        assert_eq!(cut(&mut vec![1, 2], Framing::Raw), Ok(Some(vec![1, 2])));
    }

    #[test]
    fn matches_text_and_bytes() {
        let matcher = |value: Value| serde_json::from_value::<Matcher>(value).unwrap();
        assert!(matcher(json!({ "includes": "\"auth_ok\"" })).matches(&Frame::Text(r#"{"type":"auth_ok"}"#.into())));
        assert!(!matcher(json!({ "includes": "auth_ok" })).matches(&Frame::Text("auth_invalid".into())));
        assert!(matcher(json!({ "bytes": [[0, 32], [3, 0]] })).matches(&Frame::Bytes(vec![32, 3, 0, 0])));
        assert!(!matcher(json!({ "bytes": [[0, 32], [3, 0]] })).matches(&Frame::Bytes(vec![32, 3, 0])));
        assert!(matcher(json!({})).matches(&Frame::Bytes(vec![])));
    }

    #[tokio::test]
    async fn follows_a_recipe_over_tcp_and_hands_on_what_it_hears() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let broker = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut said = [0u8; 3];
            socket.read_exact(&mut said).await.unwrap();
            assert_eq!(said, [0x10, 1, 9]);
            // The answer in two pieces, the first push in the same breath as its end.
            socket.write_all(&[0x20, 3, 0]).await.unwrap();
            sleep(Duration::from_millis(30)).await;
            socket.write_all(&[0, 0, 0x30, 1, 5, 0xd0, 0]).await.unwrap();
            socket.read_exact(&mut said).await.unwrap();
            assert_eq!(said, [0x82, 1, 7]);
            sleep(Duration::from_millis(50)).await;
        });
        let (tx, mut rx) = mpsc::channel(8);
        let keeper = LineKeeper::new(tx);
        keeper.keep(mqtt(port, &[0x10, 1, 9]));
        assert!(!keeper.health()[0].connected);
        let mut events = Vec::new();
        while events.len() < 3 {
            let params = heard(&mut rx).await;
            assert_eq!((params["term"].as_u64(), params["line"].as_str(), params["dropped"].as_u64()), (Some(4), Some("mi_1"), Some(0)));
            assert!(params["now"].as_u64().unwrap() >= params["events"][0]["at"].as_u64().unwrap());
            events.extend(params["events"].as_array().unwrap().clone());
        }
        broker.await.unwrap();
        assert_eq!(events[0]["type"], "open");
        // The answer to a keep-alive is not handed on.
        assert_eq!(events[1]["frame"], json!({ "b64": "MAEF" }));
        assert_eq!(events[2]["type"], "closed");
        assert!(!keeper.health()[0].connected);
        keeper.stop();
        assert!(keeper.health().is_empty());
    }

    #[tokio::test]
    async fn says_what_it_heard_when_the_opening_is_refused() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            socket.write_all(&[0x20, 3, 0, 0x87, 0]).await.unwrap();
            sleep(Duration::from_secs(5)).await;
        });
        let (tx, mut rx) = mpsc::channel(8);
        let keeper = LineKeeper::new(tx);
        keeper.keep(mqtt(port, &[0x10, 0]));
        let event = heard(&mut rx).await["events"][0].clone();
        assert_eq!((event["type"].as_str(), event["step"].as_u64()), (Some("refused"), Some(1)));
        assert_eq!(event["frame"], json!({ "b64": "IAMAhwA" }));
    }

    #[test]
    fn numbers_what_it_sends() {
        let mut sequence = Sequence::default();
        assert_eq!(sequence.number(&Frame::Text("no number".into())), Frame::Text("no number".into()));
        assert_eq!(sequence.number(&Frame::Text(r#"{"id":$seq}"#.into())), Frame::Text(r#"{"id":1}"#.into()));
        assert_eq!(sequence.number(&Frame::Text(r#"{"id":$seq}"#.into())), Frame::Text(r#"{"id":2}"#.into()));
    }

    #[tokio::test]
    async fn an_assignment_it_cannot_read_ends_the_old_one() {
        let (tx, _rx) = mpsc::channel(8);
        let keeper = LineKeeper::new(tx);
        keeper.keep(mqtt(1, &[0x10, 0]));
        assert_eq!(keeper.health().len(), 1);
        keeper.keep(json!({ "term": "x" }));
        assert!(keeper.health().is_empty());
    }

    #[test]
    fn keeps_the_newest_when_too_much_waits() {
        let outbox = Outbox::new(1, "l".into(), Duration::ZERO);
        outbox.push(json!({ "type": "open", "at": 0 }));
        for at in 1..=KEPT_EVENTS as u64 + 5 {
            outbox.push(json!({ "type": "frame", "at": at }));
        }
        let waiting = outbox.waiting.lock().unwrap();
        assert_eq!((waiting.0.len(), waiting.1), (KEPT_EVENTS, 6));
        assert_eq!(waiting.0[0]["type"], "open");
        assert_eq!(waiting.0[1]["at"], 7);
    }
}

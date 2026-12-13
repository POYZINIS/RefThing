//! The VST host process (`vst-host/`, `refthing-vst-host`) and the line
//! protocol the server drives it with.
//!
//! Plugins are other people's native code: they run in that process, never
//! in this one. It is started the first time it is needed and talked to over
//! its stdin/stdout, one JSON object per line — requests `{"id", "cmd", ...}`
//! get a reply `{"id", "ok", ...}`; the host also sends `{"event", ...}` on
//! its own (see `vst-host/README.md`). A plugin that crashes takes the host
//! down, not the app: every waiting request fails with
//! [`HostError::Stopped`], a [`HostEvent::Stopped`] says which plugin was
//! being opened, and the next request starts a new host.

use std::collections::HashMap;
use std::io;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use serde_json::{Map, Value};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};

/// How long a host asked to quit gets to hand back what its plugins hold.
const QUIT_GRACE: Duration = Duration::from_secs(5);

/// A running host's two pipes.
pub struct HostIo {
    pub commands: Box<dyn AsyncWrite + Send + Unpin>,
    pub messages: Box<dyn AsyncRead + Send + Unpin>,
    /// The process, when there is one (tests talk to a task instead). It is
    /// killed when this is dropped.
    pub process: Option<tokio::process::Child>,
}

/// Starts a host. Called again after one has stopped.
pub type Launcher = Arc<dyn Fn() -> io::Result<HostIo> + Send + Sync>;

/// What a host says on its own.
#[derive(Debug)]
pub enum HostEvent {
    /// A plugin's state changed and was written to `file` for the server to
    /// take (and delete).
    State { node: String, file: PathBuf },
    /// The user closed a plugin's window.
    EditorClosed { node: String },
    /// What the pointer did to a plugin's editor in the app's window: it is
    /// `shown` (the pointer came onto it), `hidden` (it left), or a mouse
    /// button was `pressed` on it (`button`: 0 the main one, 1 the middle,
    /// 2 the other).
    Editor {
        node: String,
        change: &'static str,
        button: Option<u8>,
    },
    /// The host ended without being asked to. `loading` is the node whose
    /// plugin it was opening at that moment, if any.
    Stopped { loading: Option<String> },
    /// Not from the host: answers once every event before it has been
    /// handled ([`VstHost::flushed`]).
    Flush(oneshot::Sender<()>),
}

#[derive(Debug, thiserror::Error)]
pub enum HostError {
    #[error("this copy of RefThing has no plugin host")]
    Unavailable,
    #[error("the plugin host couldn't start: {0}")]
    Launch(#[from] io::Error),
    #[error("the plugin host stopped")]
    Stopped,
    /// The host's own answer to a request it wouldn't carry out.
    #[error("{0}")]
    Refused(String),
}

/// Cheap to clone: clones share the one host.
#[derive(Clone)]
pub struct VstHost {
    inner: Arc<Inner>,
}

struct Inner {
    launcher: Option<Launcher>,
    link: tokio::sync::Mutex<Option<Link>>,
    events: mpsc::UnboundedSender<HostEvent>,
    next_id: AtomicU64,
    /// How many hosts have been started: the latest one's number.
    launched: AtomicU64,
}

/// The connection to one host process.
struct Link {
    /// Which host this is, counted from 1.
    generation: u64,
    commands: Box<dyn AsyncWrite + Send + Unpin>,
    shared: Arc<Shared>,
    _process: Option<tokio::process::Child>,
}

/// What a link shares with the task reading its host's messages.
struct Shared {
    /// Requests waiting for their reply, by id.
    waiting: Mutex<HashMap<u64, oneshot::Sender<Value>>>,
    /// False once the host's output has ended. Only changed under `waiting`.
    alive: AtomicBool,
    /// Set before asking the host to quit: its end is then no accident.
    quitting: AtomicBool,
}

impl Shared {
    fn waiting(&self) -> MutexGuard<'_, HashMap<u64, oneshot::Sender<Value>>> {
        self.waiting.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl VstHost {
    /// A host started by `launcher` when first needed; `None`: no plugin
    /// support (every request fails with [`HostError::Unavailable`]). The
    /// receiver gets the host's events.
    #[must_use]
    pub fn new(launcher: Option<Launcher>) -> (Self, mpsc::UnboundedReceiver<HostEvent>) {
        let (events, receiver) = mpsc::unbounded_channel();
        let host = Self {
            inner: Arc::new(Inner {
                launcher,
                link: tokio::sync::Mutex::new(None),
                events,
                next_id: AtomicU64::new(1),
                launched: AtomicU64::new(0),
            }),
        };
        (host, receiver)
    }

    /// Whether this server can run plugins at all.
    #[must_use]
    pub fn is_available(&self) -> bool {
        self.inner.launcher.is_some()
    }

    /// Whether a host process is up right now.
    pub async fn is_running(&self) -> bool {
        self.inner
            .link
            .lock()
            .await
            .as_ref()
            .is_some_and(|link| link.shared.alive.load(Ordering::Acquire))
    }

    /// Makes sure a host is up (starting one if not) and says which one it
    /// is: each process has its own number, and a new one knows nothing the
    /// last one was told.
    ///
    /// # Errors
    /// See [`HostError`].
    pub async fn running(&self) -> Result<u64, HostError> {
        let mut link = self.inner.link.lock().await;
        self.live(&mut link, None).map(|live| live.generation)
    }

    /// Sends one command (starting the host if none is running) and waits
    /// for its reply. `fields` must be a JSON object or `null`. There is no
    /// time limit: a scan or a slow plugin takes as long as it takes, and a
    /// host that dies fails the request.
    ///
    /// # Errors
    /// See [`HostError`].
    pub async fn request(&self, command: &str, fields: Value) -> Result<Value, HostError> {
        self.exchange(None, command, fields).await
    }

    /// [`Self::request`], but only to the host numbered `generation`
    /// ([`Self::running`]): if that one is gone the request fails with
    /// [`HostError::Stopped`] rather than reaching a new host that was never
    /// told what the old one knew.
    ///
    /// # Errors
    /// See [`HostError`].
    pub async fn request_on(
        &self,
        generation: u64,
        command: &str,
        fields: Value,
    ) -> Result<Value, HostError> {
        self.exchange(Some(generation), command, fields).await
    }

    async fn exchange(
        &self,
        generation: Option<u64>,
        command: &str,
        fields: Value,
    ) -> Result<Value, HostError> {
        let reply = self.send(generation, command, fields).await?;
        let reply = reply.await.map_err(|_| HostError::Stopped)?;
        if reply["ok"] == Value::Bool(true) {
            Ok(reply)
        } else {
            let reason = reply["error"]
                .as_str()
                .unwrap_or("the plugin host refused")
                .to_string();
            Err(HostError::Refused(reason))
        }
    }

    /// The running host's link — the one numbered `generation` when one is
    /// named, otherwise whichever is up, started now if none is.
    fn live<'a>(
        &self,
        link: &'a mut Option<Link>,
        generation: Option<u64>,
    ) -> Result<&'a mut Link, HostError> {
        let running = link
            .as_ref()
            .is_some_and(|link| link.shared.alive.load(Ordering::Acquire));
        if let Some(wanted) = generation {
            return link
                .as_mut()
                .filter(|link| running && link.generation == wanted)
                .ok_or(HostError::Stopped);
        }
        if !running {
            *link = Some(self.launch()?);
        }
        link.as_mut().ok_or(HostError::Stopped)
    }

    async fn send(
        &self,
        generation: Option<u64>,
        command: &str,
        fields: Value,
    ) -> Result<oneshot::Receiver<Value>, HostError> {
        let mut link = self.inner.link.lock().await;
        let live = self.live(&mut link, generation)?;

        let id = self.inner.next_id.fetch_add(1, Ordering::Relaxed);
        let mut message = match fields {
            Value::Object(map) => map,
            _ => Map::new(),
        };
        message.insert("id".to_string(), id.into());
        message.insert("cmd".to_string(), command.into());
        let mut text = Value::Object(message).to_string().into_bytes();
        text.push(b'\n');

        let (sender, receiver) = oneshot::channel();
        {
            // Under the lock the reader clears the list with: a request is
            // either failed by the host's end, or never starts waiting.
            let mut waiting = live.shared.waiting();
            if !live.shared.alive.load(Ordering::Acquire) {
                return Err(HostError::Stopped);
            }
            waiting.insert(id, sender);
        }

        let written = async {
            live.commands.write_all(&text).await?;
            live.commands.flush().await
        };
        if written.await.is_err() {
            live.shared.waiting().remove(&id);
            *link = None;
            return Err(HostError::Stopped);
        }
        Ok(receiver)
    }

    fn launch(&self) -> Result<Link, HostError> {
        let launcher = self.inner.launcher.as_ref().ok_or(HostError::Unavailable)?;
        let io = launcher()?;
        let shared = Arc::new(Shared {
            waiting: Mutex::new(HashMap::new()),
            alive: AtomicBool::new(true),
            quitting: AtomicBool::new(false),
        });
        tokio::spawn(read_messages(
            io.messages,
            shared.clone(),
            self.inner.events.clone(),
        ));
        Ok(Link {
            generation: self.inner.launched.fetch_add(1, Ordering::Relaxed) + 1,
            commands: io.commands,
            shared,
            _process: io.process,
        })
    }

    /// Ends a running host, giving it a moment to hand back its plugins'
    /// states first (they arrive as [`HostEvent::State`]). Nothing happens
    /// when none is running.
    pub async fn quit(&self) {
        {
            let link = self.inner.link.lock().await;
            let Some(link) = link.as_ref() else {
                return;
            };
            if !link.shared.alive.load(Ordering::Acquire) {
                return;
            }
            link.shared.quitting.store(true, Ordering::Release);
        }
        let asked = self.request("quit", Value::Null);
        if tokio::time::timeout(QUIT_GRACE, asked).await.is_err() {
            tracing::warn!("the plugin host didn't quit in time; ending it");
        }
        // Dropping the link ends the process if it is somehow still there.
        *self.inner.link.lock().await = None;
    }

    /// Resolves once every event sent so far has been handled by whoever
    /// reads the events.
    pub async fn flushed(&self) {
        let (sender, receiver) = oneshot::channel();
        if self.inner.events.send(HostEvent::Flush(sender)).is_ok() {
            let _ = receiver.await;
        }
    }
}

/// Reads one host's messages until its output ends: replies go to whoever
/// waits for them, events to the service.
async fn read_messages(
    messages: Box<dyn AsyncRead + Send + Unpin>,
    shared: Arc<Shared>,
    events: mpsc::UnboundedSender<HostEvent>,
) {
    let mut lines = BufReader::new(messages).lines();
    // The node whose plugin the host said it was about to open, until the
    // reply that ends that command.
    let mut loading: Option<String> = None;

    while let Ok(Some(line)) = lines.next_line().await {
        let Ok(message) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if let Some(event) = message["event"].as_str() {
            let node = message["node"].as_str().unwrap_or_default().to_string();
            match event {
                "loading" => loading = Some(node),
                "state" => {
                    if let Some(file) = message["file"].as_str() {
                        let file = PathBuf::from(file);
                        let _ = events.send(HostEvent::State { node, file });
                    }
                }
                "editor_closed" => {
                    let _ = events.send(HostEvent::EditorClosed { node });
                }
                "editor" => {
                    // Only what the host is known to say is passed on.
                    let change = match message["state"].as_str() {
                        Some("shown") => Some("shown"),
                        Some("hidden") => Some("hidden"),
                        Some("pressed") => Some("pressed"),
                        _ => None,
                    };
                    let button = message["button"]
                        .as_u64()
                        .and_then(|button| u8::try_from(button).ok())
                        .filter(|button| *button <= 2);
                    if let Some(change) = change {
                        let _ = events.send(HostEvent::Editor {
                            node,
                            change,
                            button,
                        });
                    }
                }
                _ => {}
            }
            continue;
        }
        loading = None;
        let waiter = message["id"]
            .as_u64()
            .and_then(|id| shared.waiting().remove(&id));
        if let Some(waiter) = waiter {
            let _ = waiter.send(message);
        }
    }

    // Said before the waiting requests fail: whoever sees one fail finds
    // the reason already in the events.
    if !shared.quitting.load(Ordering::Acquire) {
        let _ = events.send(HostEvent::Stopped { loading });
    }
    let mut waiting = shared.waiting();
    shared.alive.store(false, Ordering::Release);
    // Dropping the senders fails every waiting request.
    waiting.clear();
}

/// The launcher for the real host program: `<exe> --data <data_dir>`, with
/// no console window, ended when the server lets go of it.
#[must_use]
pub fn process_launcher(exe: PathBuf, data_dir: PathBuf) -> Launcher {
    Arc::new(move || {
        let mut command = tokio::process::Command::new(&exe);
        command
            .arg("--data")
            .arg(&data_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            // A plugin's editor may be a web view of its own. Settings meant
            // for the app's web view (a debugging port, another profile
            // folder) must not reach it: with them it comes up blank.
            .env_remove("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS")
            .env_remove("WEBVIEW2_USER_DATA_FOLDER")
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            // CREATE_NO_WINDOW: the host is a console program.
            command.creation_flags(0x0800_0000);
        }
        let mut child = command.spawn()?;
        let commands = child
            .stdin
            .take()
            .ok_or_else(|| io::Error::other("the host has no stdin"))?;
        let messages = child
            .stdout
            .take()
            .ok_or_else(|| io::Error::other("the host has no stdout"))?;
        if let Some(stderr) = child.stderr.take() {
            tokio::spawn(log_stderr(stderr));
        }
        Ok(HostIo {
            commands: Box::new(commands),
            messages: Box::new(messages),
            process: Some(child),
        })
    })
}

/// The host's stderr is where plugins' own chatter ends up (debug level) —
/// and the host's account of a crash (a warning, with all that follows it).
async fn log_stderr(stderr: tokio::process::ChildStderr) {
    let mut lines = BufReader::new(stderr).lines();
    let mut crashed = false;
    while let Ok(Some(line)) = lines.next_line().await {
        crashed |= line.starts_with("refthing-vst-host crashed");
        if crashed {
            tracing::warn!(target: "vst_host", "{line}");
        } else {
            tracing::debug!(target: "vst_host", "{line}");
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use tokio::io::{DuplexStream, duplex};

    use super::*;

    /// A host played by a task: `script` gets each request and the pipe to
    /// answer on; returning `false` ends the host as a crash would.
    fn fake_host<F>(script: F) -> Launcher
    where
        F: Fn(&Value, &mut Vec<Value>) -> bool + Send + Sync + Clone + 'static,
    {
        Arc::new(move || {
            let (commands, host_in) = duplex(64 * 1024);
            let (host_out, messages) = duplex(64 * 1024);
            let script = script.clone();
            tokio::spawn(play(host_in, host_out, script));
            Ok(HostIo {
                commands: Box::new(commands),
                messages: Box::new(messages),
                process: None,
            })
        })
    }

    async fn play<F>(host_in: DuplexStream, mut host_out: DuplexStream, script: F)
    where
        F: Fn(&Value, &mut Vec<Value>) -> bool,
    {
        let mut lines = BufReader::new(host_in).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let request: Value = serde_json::from_str(&line).expect("request json");
            let mut out = Vec::new();
            let carry_on = script(&request, &mut out);
            for message in out {
                let text = format!("{message}\n");
                host_out.write_all(text.as_bytes()).await.expect("write");
            }
            if !carry_on {
                return;
            }
        }
    }

    fn echo(request: &Value, out: &mut Vec<Value>) -> bool {
        match request["cmd"].as_str() {
            Some("refuse") => out.push(json!({"id": request["id"], "ok": false, "error": "no"})),
            Some("die") => {
                out.push(json!({"event": "loading", "node": "n1"}));
                return false;
            }
            Some("save") => {
                out.push(json!({"event": "state", "node": "n1", "file": "1.state"}));
                out.push(json!({"id": request["id"], "ok": true}));
            }
            _ => out.push(json!({"id": request["id"], "ok": true, "echo": request["value"]})),
        }
        true
    }

    #[tokio::test]
    async fn a_request_starts_the_host_and_gets_its_own_reply() {
        let (host, _events) = VstHost::new(Some(fake_host(echo)));
        assert!(host.is_available());
        assert!(!host.is_running().await);

        let (a, b) = tokio::join!(
            host.request("hello", json!({"value": 1})),
            host.request("hello", json!({"value": 2})),
        );
        assert_eq!(a.expect("reply")["echo"], 1);
        assert_eq!(b.expect("reply")["echo"], 2);
        assert!(host.is_running().await);
    }

    #[tokio::test]
    async fn a_refusal_carries_the_hosts_reason() {
        let (host, _events) = VstHost::new(Some(fake_host(echo)));
        let error = host
            .request("refuse", Value::Null)
            .await
            .expect_err("refused");
        assert!(matches!(error, HostError::Refused(reason) if reason == "no"));
    }

    #[tokio::test]
    async fn no_launcher_means_unavailable() {
        let (host, _events) = VstHost::new(None);
        assert!(!host.is_available());
        let error = host.request("hello", Value::Null).await.expect_err("none");
        assert!(matches!(error, HostError::Unavailable));
    }

    #[tokio::test]
    async fn a_host_that_dies_fails_the_request_names_the_plugin_and_is_replaced() {
        let (host, mut events) = VstHost::new(Some(fake_host(echo)));
        let error = host.request("die", Value::Null).await.expect_err("died");
        assert!(matches!(error, HostError::Stopped));
        let event = events.recv().await.expect("event");
        assert!(matches!(event, HostEvent::Stopped { loading: Some(node) } if node == "n1"));

        // The next request gets a new host.
        let reply = host
            .request("hello", json!({"value": 3}))
            .await
            .expect("reply");
        assert_eq!(reply["echo"], 3);
    }

    #[tokio::test]
    async fn events_arrive_in_order_and_flush_waits_for_them() {
        let (host, mut events) = VstHost::new(Some(fake_host(echo)));
        host.request("save", Value::Null).await.expect("reply");
        let reader = tokio::spawn(async move {
            let mut seen = Vec::new();
            while let Some(event) = events.recv().await {
                match event {
                    HostEvent::Flush(done) => {
                        let _ = done.send(());
                        break;
                    }
                    other => seen.push(other),
                }
            }
            seen
        });
        host.flushed().await;
        let seen = reader.await.expect("reader");
        assert!(matches!(&seen[..], [HostEvent::State { node, .. }] if node == "n1"));
    }

    #[tokio::test]
    async fn quitting_is_not_a_crash() {
        let quits = |request: &Value, out: &mut Vec<Value>| {
            out.push(json!({"id": request["id"], "ok": true}));
            request["cmd"] != "quit"
        };
        let (host, mut events) = VstHost::new(Some(fake_host(quits)));
        host.request("hello", Value::Null).await.expect("reply");
        host.quit().await;
        assert!(!host.is_running().await);
        // Once its output has ended, nothing was reported.
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(events.try_recv().is_err(), "a quit was reported as a crash");
    }

    #[tokio::test]
    async fn a_request_for_a_host_that_is_gone_does_not_reach_its_successor() {
        let (host, mut events) = VstHost::new(Some(fake_host(echo)));
        let first = host.running().await.expect("host");
        assert_eq!(host.running().await.expect("same host"), first);
        host.request("die", Value::Null).await.expect_err("died");
        assert!(matches!(
            events.recv().await,
            Some(HostEvent::Stopped { .. })
        ));

        let error = host
            .request_on(first, "hello", Value::Null)
            .await
            .expect_err("gone");
        assert!(matches!(error, HostError::Stopped));
        let second = host.running().await.expect("new host");
        assert_ne!(second, first);
        host.request_on(second, "hello", Value::Null)
            .await
            .expect("reply");
    }
}

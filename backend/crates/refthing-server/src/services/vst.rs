//! VST plugins on a board (project plan, Phase 12).
//!
//! A plugin is a `vst` item. Its metadata says which plugin it is
//! (`vst.uid`, the name the host's own scan gave it — never a file path),
//! where its sound goes (`vst_to`: another `vst` item's id; none = the audio
//! device) and how it was last set up (`vst_state`: the hash of a blob
//! holding the plugin's own saved state).
//!
//! One board plays at a time: the one the app showed last
//! (`PUT /api/vst/graph`). The server reads that board's `vst` items from
//! the database — a client names a board, never a plugin file — and tells
//! the host process (`vst_host.rs`) what to run. What the host hands back
//! (a plugin's state, after its knobs came to rest) is stored as a blob and
//! merged into the item.
//!
//! A plugin draws its own editor, in the host process. The app shows it in
//! the plugin's node two ways: as pictures the host takes of it
//! ([`editor_frame`]), and — in the desktop app — as the editor itself, put
//! over the node inside the app's window ([`place_editor`]).

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::SqlitePool;
use tokio::sync::mpsc;
use uuid::Uuid;

use refthing_core::db::Pools;
use refthing_core::storage::BlobStore;

use crate::dto::ops::ItemPatch;
use crate::error::{AppError, AppResult};
use crate::events::hub::ServerMsg;
use crate::services::item_service;
use crate::services::vst_host::{HostError, HostEvent, Launcher, VstHost, process_launcher};
use crate::state::AppState;

/// The most plugins that ever run at once (the host enforces the same
/// number). Settings can lower it.
pub const MAX_PLUGINS: u8 = 10;

/// How a stored plugin state is told from every other blob.
pub const STATE_MIME: &str = "application/x-refthing-vst-state";

/// `app_settings` keys.
const OUTPUT_KEY: &str = "vst_output";
const LIMIT_KEY: &str = "vst_limit";

/// A host that stops this often within [`STOP_WINDOW`] isn't started again
/// until the user asks.
const STOP_LIMIT: usize = 3;
const STOP_WINDOW: Duration = Duration::from_secs(60);
/// How long a graph request waits for states the host already handed back
/// to be stored, before reading the board anyway.
const SETTLE_WAIT: Duration = Duration::from_secs(3);
/// The widest picture of an editor that is asked for, in pixels.
const MAX_FRAME_WIDTH: u32 = 8192;
/// The most parts of an editor the app may keep for itself when it is
/// placed in the window (toolbars and menus lying over it).
const MAX_HOLES: usize = 64;

/// Shows a folder in the system's file manager.
pub type FolderOpener = Arc<dyn Fn(&Path) -> std::io::Result<()> + Send + Sync>;

/// Cheap to clone: clones share the one host and session.
#[derive(Clone)]
pub struct Vst {
    inner: Arc<Inner>,
}

struct Inner {
    host: VstHost,
    /// Where the host keeps its plugin list, and leaves states for us.
    host_dir: PathBuf,
    /// How the plugin folder is shown ([`open_folder`]).
    show_folder: FolderOpener,
    session: tokio::sync::Mutex<Session>,
    /// The host's events, until [`spawn_events`] takes them.
    events: Mutex<Option<mpsc::UnboundedReceiver<HostEvent>>>,
}

/// What the server knows of the host it is talking to.
#[derive(Default)]
struct Session {
    /// The board whose plugins play.
    board: Option<Uuid>,
    /// Which host process the rest of this describes (`VstHost::running`).
    generation: Option<u64>,
    /// node (item id) → plugin uid, as last asked of the host.
    asked: HashMap<String, String>,
    /// Nodes that host has running: their state isn't sent again.
    loaded: HashSet<String>,
    /// Whether that host has been told the chosen output device.
    device_sent: bool,
    /// Plugins that took a host down: not opened again until asked.
    crashed: HashSet<String>,
    /// When hosts stopped, lately.
    stops: VecDeque<Instant>,
}

/// Is a host there for the board's plugins?
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum HostState {
    /// Up, and running what `nodes` says.
    Running,
    /// Not started: there is nothing to play.
    Idle,
    /// It stopped (a plugin crashed it) and wasn't started again.
    Stopped,
    /// This server has no host program.
    Unavailable,
}

/// The answer to `PUT /api/vst/graph`: what became of each plugin.
#[derive(Debug, Clone, Serialize)]
pub struct GraphStatus {
    pub board_id: Option<Uuid>,
    pub host: HostState,
    /// One per `vst` item: `{id, status, ...}`. `status` is `loaded`,
    /// `missing` (not installed here), `failed`, `over_limit`, `crashed`,
    /// `stopped` or `unavailable`; a loaded one also says `name`,
    /// `instrument`, `inputs`, `outputs`, `editor`, `open`.
    pub nodes: Vec<Value>,
    /// The audio device in use: `{name, sample_rate, buffer_size}` or null.
    pub device: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub limit: u8,
}

/// Body of `PUT /api/vst/graph`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct SyncRequest {
    /// The board to play; `null`: none (everything is unloaded).
    pub board_id: Option<Uuid>,
    /// A plugin the user asked to open again, though it failed or crashed.
    pub reload: Option<Uuid>,
    /// Start the host again though it keeps stopping.
    pub restart: bool,
}

/// Body of `PUT /api/vst/audio`: only what is named changes.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct AudioPatch {
    /// The output device's name; `null`: the system's default.
    #[serde(deserialize_with = "crate::services::double_option")]
    pub output: Option<Option<String>>,
    /// How many plugins may run at once (1 to [`MAX_PLUGINS`]).
    pub limit: Option<u8>,
}

/// One `vst` item, as the board's database has it.
struct Wanted {
    id: Uuid,
    /// `None`: the item names no usable plugin.
    uid: Option<String>,
    to: Option<Uuid>,
    state: Option<String>,
}

impl Vst {
    /// Plugins run by the host program at `exe`, which keeps its own files
    /// under `<data_dir>/vst`. `None`, or a program that isn't there: no
    /// plugin support.
    #[must_use]
    pub fn new(exe: Option<&Path>, data_dir: &Path) -> Self {
        let host_dir = data_dir.join("vst");
        let launcher = match exe {
            Some(exe) if exe.is_file() => {
                Some(process_launcher(exe.to_path_buf(), host_dir.clone()))
            }
            Some(exe) => {
                tracing::info!(path = %exe.display(), "no VST host program there; plugins are off");
                None
            }
            None => None,
        };
        Self::with_launcher(launcher, host_dir, file_manager())
    }

    /// No plugin support (plain servers, tests).
    #[must_use]
    pub fn disabled() -> Self {
        Self::with_launcher(None, PathBuf::new(), file_manager())
    }

    /// For tests: a host started by `launcher`, leaving states in
    /// `<host_dir>/state`, and a plugin folder shown by `show_folder`.
    #[must_use]
    pub fn with_launcher(
        launcher: Option<Launcher>,
        host_dir: PathBuf,
        show_folder: FolderOpener,
    ) -> Self {
        let (host, events) = VstHost::new(launcher);
        Self {
            inner: Arc::new(Inner {
                host,
                host_dir,
                show_folder,
                session: tokio::sync::Mutex::new(Session::default()),
                events: Mutex::new(Some(events)),
            }),
        }
    }

    /// Ends the host, keeping what its plugins hand back on the way out.
    /// Call once the server has stopped taking requests.
    pub async fn shut_down(&self) {
        self.inner.host.quit().await;
        // The states it sent while quitting are stored before we return.
        if tokio::time::timeout(Duration::from_secs(5), self.settled())
            .await
            .is_err()
        {
            tracing::warn!("plugin states were still being stored at shutdown");
        }
    }

    /// Resolves once everything the host has said so far has been dealt
    /// with: states stored, a stop noted.
    pub async fn settled(&self) {
        self.inner.host.flushed().await;
    }
}

fn host_error(error: &HostError) -> AppError {
    AppError::Conflict(error.to_string())
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

async fn setting(pool: &SqlitePool, key: &str) -> AppResult<Option<String>> {
    Ok(
        sqlx::query_scalar("SELECT value FROM app_settings WHERE key = ?")
            .bind(key)
            .fetch_optional(pool)
            .await?,
    )
}

async fn put_setting(pool: &SqlitePool, key: &str, value: Option<&str>) -> AppResult<()> {
    match value {
        Some(value) => {
            sqlx::query(
                "INSERT INTO app_settings (key, value) VALUES (?, ?) \
                 ON CONFLICT (key) DO UPDATE SET value = excluded.value",
            )
            .bind(key)
            .bind(value)
            .execute(pool)
            .await?;
        }
        None => {
            sqlx::query("DELETE FROM app_settings WHERE key = ?")
                .bind(key)
                .execute(pool)
                .await?;
        }
    }
    Ok(())
}

/// How many plugins may run at once: the Settings choice, at most
/// [`MAX_PLUGINS`] (the default).
pub async fn limit(pool: &SqlitePool) -> AppResult<u8> {
    let chosen = setting(pool, LIMIT_KEY)
        .await?
        .and_then(|value| value.parse::<u8>().ok());
    Ok(chosen.map_or(MAX_PLUGINS, |limit| limit.clamp(1, MAX_PLUGINS)))
}

// ---------------------------------------------------------------------------
// Plugins and devices
// ---------------------------------------------------------------------------

/// `GET /api/vst`: the installed plugins, as the host last scanned them.
pub async fn plugins(state: &AppState) -> AppResult<Value> {
    let limit = limit(&state.pools.read).await?;
    let host = &state.vst.inner.host;
    if !host.is_available() {
        return Ok(json!({
            "available": false,
            "plugins": [],
            "skipped": [],
            "scanned": false,
            "stale": false,
            "limit": limit,
            "max_limit": MAX_PLUGINS,
        }));
    }
    let reply = host
        .request("plugins", Value::Null)
        .await
        .map_err(|error| host_error(&error))?;
    Ok(plugin_list(&reply, limit))
}

/// `POST /api/vst/scan`: looks through the system's VST3 folders again.
/// Takes as long as the plugins take to answer.
pub async fn scan(state: &AppState) -> AppResult<Value> {
    let limit = limit(&state.pools.read).await?;
    let reply = state
        .vst
        .inner
        .host
        .request("scan", Value::Null)
        .await
        .map_err(|error| host_error(&error))?;
    Ok(plugin_list(&reply, limit))
}

fn plugin_list(reply: &Value, limit: u8) -> Value {
    // Plugin files that crashed a scan: named, without their folders.
    let skipped: Vec<String> = reply["skipped"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(|path| path.rsplit(['\\', '/']).next().unwrap_or(path).to_string())
        .collect();
    json!({
        "available": true,
        "plugins": reply["plugins"],
        "skipped": skipped,
        "scanned": reply["scanned"],
        // Plugins came or went since the last scan: the app scans again.
        "stale": reply["stale"].as_bool().unwrap_or(false),
        "limit": limit,
        "max_limit": MAX_PLUGINS,
    })
}

/// `POST /api/vst/folder`: shows the folder the system's VST3 plugins are
/// in, in the file manager. The host says which folder that is — it is
/// where its scan looks — and nothing in the request does.
pub async fn open_folder(state: &AppState) -> AppResult<()> {
    let inner = &state.vst.inner;
    let reply = inner
        .host
        .request("folder", Value::Null)
        .await
        .map_err(|error| host_error(&error))?;
    // Only ever a folder that is there: a file manager handed anything else
    // would open it — run it, if it is a program.
    let folder = reply["folder"]
        .as_str()
        .map(PathBuf::from)
        .filter(|folder| folder.is_absolute() && folder.is_dir())
        .ok_or_else(|| AppError::Conflict("the plugin host named no folder to open".to_string()))?;
    (inner.show_folder)(&folder).map_err(|error| {
        tracing::warn!(folder = %folder.display(), %error, "the plugin folder was not opened");
        AppError::Conflict(format!("the plugin folder could not be opened: {error}"))
    })
}

/// The system's own file manager: Explorer, Finder, or whatever `xdg-open`
/// picks.
#[must_use]
pub fn file_manager() -> FolderOpener {
    Arc::new(show_in_file_manager)
}

fn show_in_file_manager(folder: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    let mut command = {
        use std::os::windows::process::CommandExt;
        let invalid = |what| std::io::Error::new(std::io::ErrorKind::InvalidInput, what);
        // Explorer by its full path, never one found by name.
        let explorer = std::env::var_os("SystemRoot")
            .map(|root| PathBuf::from(root).join("explorer.exe"))
            .filter(|exe| exe.is_file())
            .ok_or_else(|| invalid("Explorer is not where Windows keeps it"))?;
        // In quotes whatever is in it — Explorer splits an unquoted path at
        // a comma — so nothing with a quote of its own (no Windows path has
        // one) or ending in a backslash, which would swallow the closing one.
        let text = folder
            .to_str()
            .filter(|text| !text.contains('"') && !text.ends_with('\\'))
            .ok_or_else(|| invalid("that folder's name cannot be handed to Explorer"))?;
        let mut command = Command::new(explorer);
        command.raw_arg(format!("\"{text}\""));
        command
    };
    #[cfg(not(windows))]
    let mut command = {
        let mut command = Command::new(if cfg!(target_os = "macos") {
            "open"
        } else {
            "xdg-open"
        });
        command.arg(folder);
        command
    };
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    // It is a program of its own from here: only its exit is collected.
    std::thread::spawn(move || {
        child.wait().ok();
    });
    Ok(())
}

/// `GET /api/vst/audio`: the output devices and the choices made.
pub async fn audio(state: &AppState) -> AppResult<Value> {
    let pool = &state.pools.read;
    let limit = limit(pool).await?;
    let output = setting(pool, OUTPUT_KEY).await?;
    let inner = &state.vst.inner;
    if !inner.host.is_available() {
        return Ok(json!({
            "available": false,
            "outputs": [],
            "output": output,
            "device": null,
            "midi_inputs": [],
            "limit": limit,
            "max_limit": MAX_PLUGINS,
        }));
    }
    let reply = {
        let mut session = inner.session.lock().await;
        let generation = host_for(inner, &mut session)
            .await
            .map_err(|error| host_error(&error))?;
        send_device(state, &mut session, generation)
            .await
            .map_err(|error| host_error(&error))?;
        inner
            .host
            .request_on(generation, "devices", Value::Null)
            .await
            .map_err(|error| host_error(&error))?
    };
    Ok(json!({
        "available": true,
        "outputs": reply["outputs"],
        "output": output,
        "device": reply["device"],
        "device_error": reply["device_error"],
        "midi_inputs": reply["midi_inputs"],
        "limit": limit,
        "max_limit": MAX_PLUGINS,
    }))
}

/// `PUT /api/vst/audio`: keeps the choices; a running host changes device
/// at once. (A new limit takes effect at the next `PUT /api/vst/graph`.)
pub async fn set_audio(state: &AppState, patch: AudioPatch) -> AppResult<Value> {
    let pool = &state.pools.write;
    if let Some(limit) = patch.limit {
        if !(1..=MAX_PLUGINS).contains(&limit) {
            return Err(AppError::BadRequest(format!(
                "limit must be 1 to {MAX_PLUGINS}"
            )));
        }
        put_setting(pool, LIMIT_KEY, Some(&limit.to_string())).await?;
    }
    if let Some(output) = patch.output {
        let output = output
            .map(|name| name.trim().to_string())
            .filter(|name| !name.is_empty());
        if output.as_ref().is_some_and(|name| name.len() > 512) {
            return Err(AppError::BadRequest("that device name is too long".into()));
        }
        put_setting(pool, OUTPUT_KEY, output.as_deref()).await?;
        // Whichever host is up hears of it before its next command.
        state.vst.inner.session.lock().await.device_sent = false;
    }
    audio(state).await
}

/// Makes sure a host is up and that `session` describes that one: a new
/// process knows nothing of what the last one was told.
async fn host_for(inner: &Inner, session: &mut Session) -> Result<u64, HostError> {
    let generation = inner.host.running().await?;
    if session.generation != Some(generation) {
        session.generation = Some(generation);
        session.loaded.clear();
        session.device_sent = false;
    }
    Ok(generation)
}

/// Tells the host which output device was chosen, once per host (and again
/// after the choice changes).
async fn send_device(
    state: &AppState,
    session: &mut Session,
    generation: u64,
) -> Result<(), HostError> {
    if session.device_sent {
        return Ok(());
    }
    let output = setting(&state.pools.read, OUTPUT_KEY).await.ok().flatten();
    state
        .vst
        .inner
        .host
        .request_on(generation, "set_device", json!({ "output": output }))
        .await?;
    session.device_sent = true;
    Ok(())
}

// ---------------------------------------------------------------------------
// The graph
// ---------------------------------------------------------------------------

/// A plugin's name as the host's scan gives it (`VST3-1a2b3c4d`). Board data
/// is not trusted to hold anything else — above all not a path.
fn plugin_uid(metadata: &Value) -> Option<String> {
    let uid = metadata["vst"]["uid"].as_str()?;
    let plain = !uid.is_empty()
        && uid.len() <= 96
        && uid
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    plain.then(|| uid.to_string())
}

/// A blob hash: 64 lowercase hex digits, nothing else.
fn blob_hash(value: &Value) -> Option<String> {
    let hash = value.as_str()?;
    let plain = hash.len() == 64 && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    plain.then(|| hash.to_string())
}

/// The board's `vst` items, oldest first (ids are time-ordered: when the
/// limit is passed, the newest are the ones left out).
async fn wanted(pool: &SqlitePool, board_id: Uuid) -> AppResult<Vec<Wanted>> {
    let rows: Vec<(Uuid, Option<String>)> = sqlx::query_as(
        "SELECT i.id, m.json FROM items i \
         LEFT JOIN item_metadata m ON m.item_id = i.id \
         WHERE i.board_id = ? AND i.type = 'vst' ORDER BY i.id",
    )
    .bind(board_id)
    .fetch_all(pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(id, json)| {
            let metadata: Value = json
                .as_deref()
                .and_then(|text| serde_json::from_str(text).ok())
                .unwrap_or(Value::Null);
            Wanted {
                id,
                uid: plugin_uid(&metadata),
                to: metadata["vst_to"]
                    .as_str()
                    .and_then(|to| Uuid::parse_str(to).ok()),
                state: blob_hash(&metadata["vst_state"]),
            }
        })
        .collect())
}

/// `PUT /api/vst/graph`: makes the host run `request.board_id`'s plugins
/// (and only those), wired as the board says.
pub async fn sync(state: &AppState, request: SyncRequest) -> AppResult<GraphStatus> {
    let inner = &state.vst.inner;
    let limit = limit(&state.pools.read).await?;
    // A plugin unloaded a moment ago handed its state back on the way out.
    // It is stored before the board is read: the same plugin may be wanted
    // again right now (its board reopened), and must come back as it was.
    if inner.host.is_running().await
        && tokio::time::timeout(SETTLE_WAIT, state.vst.settled())
            .await
            .is_err()
    {
        tracing::warn!("plugin states were still being stored; the board is read as it is");
    }
    let wanted = match request.board_id {
        Some(board_id) => wanted(&state.pools.read, board_id).await?,
        None => Vec::new(),
    };

    let mut session = inner.session.lock().await;
    session.board = request.board_id;

    let status = |host: HostState, nodes: Vec<Value>| GraphStatus {
        board_id: request.board_id,
        host,
        nodes,
        device: Value::Null,
        device_error: None,
        error: None,
        limit,
    };
    let all = |status_name: &str| -> Vec<Value> {
        wanted
            .iter()
            .map(|node| json!({ "id": node.id, "status": status_name }))
            .collect()
    };

    if !inner.host.is_available() {
        return Ok(status(HostState::Unavailable, all("unavailable")));
    }

    // The user asking again clears what was held against the host or plugin.
    if request.restart || request.reload.is_some() {
        session.stops.clear();
    }
    let reloaded = wanted
        .iter()
        .find(|node| Some(node.id) == request.reload)
        .and_then(|node| node.uid.as_ref());
    if let Some(uid) = reloaded {
        session.crashed.remove(uid);
    }

    let running = inner.host.is_running().await;
    // Nothing to play and no host up: none is started to be told so.
    if wanted.is_empty() && !running {
        session.asked.clear();
        session.loaded.clear();
        return Ok(status(HostState::Idle, Vec::new()));
    }
    if !running && session.stops_too_often() {
        let mut stopped = status(HostState::Stopped, all("stopped"));
        stopped.error = Some(
            "The plugin host keeps stopping, so it wasn't started again. Reload a plugin to try."
                .to_string(),
        );
        return Ok(stopped);
    }

    let generation = match host_for(inner, &mut session).await {
        Ok(generation) => generation,
        Err(HostError::Launch(error)) => {
            let mut failed = status(HostState::Unavailable, all("unavailable"));
            failed.error = Some(format!("The plugin host couldn't start: {error}"));
            return Ok(failed);
        }
        Err(error) => return Err(host_error(&error)),
    };

    let (graph, asked) = graph_for(&session, &wanted, &state.blob_store, request.reload).await;
    // Before the host is asked: if a plugin takes it down, `Stopped` finds
    // whose it was here.
    session.asked = asked;

    let asked_host = async {
        send_device(state, &mut session, generation).await?;
        let mut command = graph;
        command["limit"] = limit.into();
        inner
            .host
            .request_on(generation, "set_graph", command)
            .await
    };
    let reply = match asked_host.await {
        Ok(reply) => reply,
        // The event task says why and tells the app, which asks again.
        Err(HostError::Stopped) => {
            session.loaded.clear();
            return Ok(status(HostState::Stopped, all("stopped")));
        }
        Err(error) => return Err(host_error(&error)),
    };

    let nodes = session.took(&wanted, &reply);
    let mut done = status(HostState::Running, nodes);
    done.device = reply["device"].clone();
    done.device_error = reply["device_error"].as_str().map(str::to_string);
    Ok(done)
}

impl Session {
    /// Whether hosts have stopped so often lately that another isn't
    /// started unasked.
    fn stops_too_often(&mut self) -> bool {
        let now = Instant::now();
        while self
            .stops
            .front()
            .is_some_and(|stop| now.duration_since(*stop) > STOP_WINDOW)
        {
            self.stops.pop_front();
        }
        self.stops.len() >= STOP_LIMIT
    }

    /// Notes what the host said it now runs, and gives each wanted item its
    /// status: the host's own, or why the host was never asked.
    fn took(&mut self, wanted: &[Wanted], reply: &Value) -> Vec<Value> {
        let by_id: HashMap<&str, &Value> = reply["nodes"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|node| Some((node["id"].as_str()?, node)))
            .collect();
        self.loaded = by_id
            .iter()
            .filter(|(_, node)| node["status"] == "loaded")
            .map(|(id, _)| (*id).to_string())
            .collect();
        wanted
            .iter()
            .map(|node| {
                let id = node.id.to_string();
                match &node.uid {
                    None => json!({ "id": id, "status": "missing" }),
                    Some(uid) if self.crashed.contains(uid) => {
                        json!({ "id": id, "status": "crashed" })
                    }
                    Some(_) => by_id.get(id.as_str()).map_or_else(
                        || json!({ "id": id, "status": "failed" }),
                        |node| (*node).clone(),
                    ),
                }
            })
            .collect()
    }
}

/// What the host is asked to run — `{"nodes": [...], "links": [...]}` —
/// and, by node, which plugin each is: every item naming a plugin that
/// hasn't crashed the host. A plugin the host already runs keeps its own
/// (newer) state; any other gets the one stored for it.
async fn graph_for(
    session: &Session,
    wanted: &[Wanted],
    blob_store: &BlobStore,
    reload: Option<Uuid>,
) -> (Value, HashMap<String, String>) {
    let mut nodes = Vec::new();
    let mut asked = HashMap::new();
    for node in wanted {
        let Some(uid) = &node.uid else { continue };
        if session.crashed.contains(uid) {
            continue;
        }
        let id = node.id.to_string();
        let mut entry = json!({ "id": id, "uid": uid });
        let running = session.loaded.contains(&id) && session.asked.get(&id) == Some(uid);
        if !running && let Some(hash) = &node.state {
            let file = blob_store.path(hash);
            if tokio::fs::try_exists(&file).await.unwrap_or(false) {
                entry["state_file"] = file.to_string_lossy().into_owned().into();
            }
        }
        if reload == Some(node.id) {
            entry["retry"] = true.into();
        }
        nodes.push(entry);
        asked.insert(id, uid.clone());
    }
    let links: Vec<Value> = wanted
        .iter()
        .filter_map(|node| {
            let (from, to) = (node.id.to_string(), node.to?.to_string());
            (from != to && asked.contains_key(&from) && asked.contains_key(&to))
                .then(|| json!({ "from": from, "to": to }))
        })
        .collect();
    (json!({ "nodes": nodes, "links": links }), asked)
}

/// A command for one loaded plugin of the host the session knows.
async fn node_command(state: &AppState, command: &str, fields: Value) -> AppResult<Value> {
    let inner = &state.vst.inner;
    let generation = inner.session.lock().await.generation;
    let Some(generation) = generation else {
        return Err(AppError::Conflict("no plugin is loaded".to_string()));
    };
    inner
        .host
        .request_on(generation, command, fields)
        .await
        .map_err(|error| host_error(&error))
}

/// `POST /api/vst/nodes/{item_id}/editor`: shows the plugin's editor in a
/// window of its own (the host's generic one when the plugin has none).
pub async fn open_editor(state: &AppState, item_id: Uuid) -> AppResult<Value> {
    let reply = node_command(state, "open_editor", json!({ "node": item_id })).await?;
    Ok(json!({ "generic": reply["generic"] }))
}

/// `DELETE /api/vst/nodes/{item_id}/editor`: closes the plugin's editor,
/// wherever it is shown.
pub async fn close_editor(state: &AppState, item_id: Uuid) -> AppResult<()> {
    node_command(state, "close_editor", json!({ "node": item_id })).await?;
    Ok(())
}

/// What `GET /api/vst/nodes/{item_id}/frame` found. `editor` describes the
/// plugin's editor ([`editor_of`]), or is `{windowed: true}` when it is in a
/// window of its own.
#[derive(Debug)]
pub enum Frame {
    /// A picture of the editor as it draws itself now: JPEG bytes, and what
    /// tells this picture from any other.
    Picture {
        jpeg: Vec<u8>,
        hash: String,
        editor: Value,
    },
    /// The picture the asker has is still what the editor shows.
    Unchanged { editor: Value },
    /// No picture: the editor has only just opened, or isn't in the app.
    Nothing { editor: Value },
}

/// A picture of a plugin's own editor, for its node on the board. The host
/// opens the editor out of sight when it isn't open, and closes it again
/// once nobody has asked for a while. `width`: shrink the picture to that
/// many pixels across (a node that is small on screen needs no more);
/// `after`: the picture the asker already has.
pub async fn editor_frame(
    state: &AppState,
    item_id: Uuid,
    width: Option<u32>,
    after: Option<&str>,
) -> AppResult<Frame> {
    // `process`: this server's own — in the desktop app, the process whose
    // window the editor may later be placed in. The host keeps the hidden
    // editor on that window's screen, drawn at its scale.
    let mut command = json!({ "node": item_id, "process": std::process::id() });
    if let Some(width) = width {
        command["width"] = width.clamp(16, MAX_FRAME_WIDTH).into();
    }
    // Only ever a fingerprint the host could have given.
    if let Some(after) =
        after.filter(|hash| hash.len() <= 32 && hash.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        command["after"] = after.into();
    }
    let reply = node_command(state, "editor_frame", command).await?;
    if reply["windowed"] == true {
        return Ok(Frame::Nothing {
            editor: json!({ "windowed": true }),
        });
    }
    let editor = editor_of(&reply);
    if reply["unchanged"] == true {
        return Ok(Frame::Unchanged { editor });
    }
    let picture = reply["jpeg"].as_str().zip(reply["hash"].as_str());
    let Some((encoded, hash)) = picture else {
        return Ok(Frame::Nothing { editor });
    };
    match base64::engine::general_purpose::STANDARD.decode(encoded) {
        Ok(jpeg) if !jpeg.is_empty() => Ok(Frame::Picture {
            jpeg,
            hash: hash.to_string(),
            editor,
        }),
        _ => Ok(Frame::Nothing { editor }),
    }
}

/// What the host says of a plugin's editor shown in the app: `w`, `h` its own
/// size in logical pixels (what its node takes at 100%); `scale` physical
/// pixels to one of them; `zoom` how much larger than that the plugin is
/// drawing it now, to match its node; `fixed` the plugin draws it at its own
/// size only; `generic` the host's plain controls stand in for an editor the
/// plugin lacks; `placed` it has a place in the app's window, and `shown` it
/// is there right now (the pointer is on it).
fn editor_of(reply: &Value) -> Value {
    json!({
        "w": reply["w"],
        "h": reply["h"],
        "scale": reply["scale"],
        "zoom": reply["zoom"],
        "fixed": reply["fixed"] == true,
        "generic": reply["generic"],
        "placed": reply["placed"] == true,
        "shown": reply["shown"] == true,
    })
}

/// Body of `PUT /api/vst/nodes/{item_id}/place`: where the plugin's editor
/// goes in the app's window. Physical pixels, measured from the top-left
/// corner of the app's page; rectangles are `[x, y, width, height]`.
#[derive(Debug, Clone, Deserialize)]
pub struct Placement {
    /// The editor's top-left corner.
    pub x: i32,
    pub y: i32,
    /// How large the node shows the editor: the plugin is asked to draw it
    /// that size.
    pub width: u32,
    pub height: u32,
    /// The part of the page it may cover (the board).
    pub visible: [i32; 4],
    /// Parts of that the app keeps for itself.
    #[serde(default)]
    pub holes: Vec<[i32; 4]>,
    /// The mouse buttons that are the board's even on the editor (the
    /// page's bindings: the ones that move the camera) — bit 0 the left,
    /// 1 the middle, 2 the right. A press of one never reaches the plugin:
    /// the host hands it to the page.
    #[serde(default)]
    pub board_buttons: u8,
}

/// Gives the plugin's own editor its place over its node, inside the window
/// of the app this server runs in. The host shows it there — live, taking
/// the mouse and keyboard — whenever the pointer is over that place, and
/// takes it away when the pointer has left; what the pointer does is said in
/// `vst_editor` job messages. Only that app asks: a server with no window of
/// its own (one a browser talks to) answers `placed: false`, and so does a
/// window that is minimised, a place where nothing of the editor would show,
/// or a size the plugin won't draw its editor at (`fixed`: only its own;
/// `pending`: it was asked and hasn't answered — ask again). The host keeps
/// the place for three seconds at a time: a page that stops asking (it was
/// reloaded, or is gone) leaves no editor behind.
pub async fn place_editor(state: &AppState, item_id: Uuid, at: Placement) -> AppResult<Value> {
    if at.holes.len() > MAX_HOLES {
        return Err(AppError::BadRequest(format!(
            "at most {MAX_HOLES} holes in a placement"
        )));
    }
    let side = 1..=MAX_FRAME_WIDTH;
    if !side.contains(&at.width) || !side.contains(&at.height) {
        return Err(AppError::BadRequest(format!(
            "an editor is 1 to {MAX_FRAME_WIDTH} pixels along a side"
        )));
    }
    if at.board_buttons > 0b111 {
        return Err(AppError::BadRequest(
            "board_buttons names the left, middle and right buttons only".to_string(),
        ));
    }
    let reply = node_command(
        state,
        "place_editor",
        json!({
            "node": item_id,
            // The window the editor joins is this process's own, whoever asks.
            "process": std::process::id(),
            "x": at.x,
            "y": at.y,
            "width": at.width,
            "height": at.height,
            "visible": at.visible,
            "holes": at.holes,
            "board_buttons": at.board_buttons,
        }),
    )
    .await?;
    let windowed = reply["windowed"] == true;
    // A host that doesn't say whether the editor is shown is an older one,
    // which puts an editor up the moment it is placed and leaves it there:
    // not that. (`unsupported`: the page stops asking.)
    if !windowed && !reply["shown"].is_boolean() {
        node_command(state, "park_editor", json!({ "node": item_id })).await?;
        return Ok(json!({
            "placed": false,
            "windowed": false,
            "pending": false,
            "unsupported": true,
        }));
    }
    let mut answer = editor_of(&reply);
    answer["windowed"] = windowed.into();
    answer["pending"] = (reply["pending"] == true).into();
    Ok(answer)
}

/// `DELETE /api/vst/nodes/{item_id}/place`: takes the editor out of the
/// app's window again. It stays open, out of sight, for its pictures.
pub async fn park_editor(state: &AppState, item_id: Uuid) -> AppResult<()> {
    node_command(state, "park_editor", json!({ "node": item_id })).await?;
    Ok(())
}

/// `POST /api/vst/note`: a short middle C to every loaded instrument — a
/// way to hear a chain with no MIDI keyboard at hand.
pub async fn test_note(state: &AppState) -> AppResult<()> {
    node_command(
        state,
        "note",
        json!({ "note": 60, "velocity": 0.7, "ms": 500 }),
    )
    .await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// What the host says on its own
// ---------------------------------------------------------------------------

/// Starts handling the host's events (states to store, crashes to report).
/// Call once, with the server's state.
pub fn spawn_events(state: AppState) {
    let events = state
        .vst
        .inner
        .events
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .take();
    let Some(mut events) = events else {
        return;
    };
    tokio::spawn(async move {
        while let Some(event) = events.recv().await {
            match event {
                HostEvent::State { node, file } => {
                    if let Err(error) = keep_state(&state, &node, &file).await {
                        tracing::warn!(%error, node, "a plugin's state wasn't stored");
                    }
                }
                HostEvent::EditorClosed { node } => {
                    tell_board(&state, "vst_editor_closed", json!({ "item_id": node })).await;
                }
                HostEvent::Editor {
                    node,
                    change,
                    button,
                } => {
                    let payload = json!({ "item_id": node, "state": change, "button": button });
                    tell_board(&state, "vst_editor", payload).await;
                }
                HostEvent::Stopped { loading } => host_stopped(&state, loading).await,
                HostEvent::Flush(done) => {
                    let _ = done.send(());
                }
            }
        }
    });
}

/// A `job` message to whoever has the playing board open.
async fn tell_board(state: &AppState, kind: &str, payload: Value) {
    let board = state.vst.inner.session.lock().await.board;
    if let Some(board_id) = board {
        state.hub.broadcast(
            board_id,
            ServerMsg::Job {
                kind: kind.to_string(),
                payload,
            },
        );
    }
}

/// The host ended by itself. The plugin it was opening is not opened again
/// (until asked); the app is told, and asks for the graph anew.
async fn host_stopped(state: &AppState, loading: Option<String>) {
    let blamed = {
        let mut session = state.vst.inner.session.lock().await;
        session.stops.push_back(Instant::now());
        session.loaded.clear();
        let uid = loading.and_then(|node| session.asked.get(&node).cloned());
        if let Some(uid) = &uid {
            session.crashed.insert(uid.clone());
        }
        uid
    };
    tracing::warn!(plugin = ?blamed, "the VST host stopped");
    tell_board(state, "vst_host_stopped", json!({ "plugin": blamed })).await;
}

/// Stores a state the host left in its `state` folder as a blob and points
/// the item at it. The file is deleted either way.
async fn keep_state(state: &AppState, node: &str, file: &Path) -> AppResult<()> {
    // Only ever a file of that folder, whatever the message said.
    let name = file
        .file_name()
        .ok_or_else(|| AppError::BadRequest("a state with no file".to_string()))?;
    let file = state.vst.inner.host_dir.join("state").join(name);
    let stored = store_state(state, node, &file).await;
    let _ = tokio::fs::remove_file(&file).await;
    stored
}

async fn store_state(state: &AppState, node: &str, file: &Path) -> AppResult<()> {
    let item_id = Uuid::parse_str(node)
        .map_err(|_| AppError::BadRequest("a state for no item".to_string()))?;
    // The item may be gone (deleted, its plugin then unloaded): nothing to keep.
    let board: Option<(Uuid,)> =
        sqlx::query_as("SELECT board_id FROM items WHERE id = ? AND type = 'vst'")
            .bind(item_id)
            .fetch_optional(&state.pools.read)
            .await?;
    let Some((board_id,)) = board else {
        return Ok(());
    };

    let blob = state
        .blob_store
        .put(tokio::fs::File::open(file).await?)
        .await?;
    let byte_size = i64::try_from(blob.byte_size)
        .map_err(|error| AppError::BadRequest(format!("state too large: {error}")))?;
    sqlx::query(
        "INSERT OR IGNORE INTO blobs (hash, original_filename, mime_type, byte_size) \
         VALUES (?, NULL, ?, ?)",
    )
    .bind(&blob.hash)
    .bind(STATE_MIME)
    .bind(byte_size)
    .execute(&state.pools.write)
    .await?;

    let patch = ItemPatch {
        metadata: Some(json!({ "vst_state": blob.hash })),
        ..ItemPatch::default()
    };
    item_service::patch_item(state, board_id, item_id, None, patch).await?;
    Ok(())
}

/// Deletes stored plugin states nothing points at any more — no item, and
/// no snapshot a board could be rolled back to. Every change to a plugin
/// stores a new state; the ones it replaced are cleared here, at startup
/// (while the app runs, an undo may still bring an item back with one).
/// Returns how many were deleted.
pub async fn forget_unused_states(pools: &Pools, blob_store: &BlobStore) -> AppResult<u64> {
    let stored: Vec<String> = sqlx::query_scalar("SELECT hash FROM blobs WHERE mime_type = ?")
        .bind(STATE_MIME)
        .fetch_all(&pools.read)
        .await?;
    if stored.is_empty() {
        return Ok(0);
    }
    let on_boards: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT json_extract(json, '$.vst_state') FROM item_metadata \
         WHERE json_type(json, '$.vst_state') = 'text'",
    )
    .fetch_all(&pools.read)
    .await?;
    let mut used: HashSet<String> = on_boards.into_iter().collect();
    if stored.iter().all(|hash| used.contains(hash)) {
        return Ok(0);
    }
    let in_snapshots: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT json_extract(item.value, '$.metadata.vst_state') \
         FROM board_snapshots s, json_each(s.data, '$.items') item \
         WHERE json_type(item.value, '$.metadata.vst_state') = 'text'",
    )
    .fetch_all(&pools.read)
    .await?;
    used.extend(in_snapshots);

    let mut forgotten = 0;
    for hash in stored.iter().filter(|hash| !used.contains(*hash)) {
        // Not one an item also holds as its file (the same bytes, dropped in).
        let deleted = sqlx::query(
            "DELETE FROM blobs WHERE hash = ?1 AND mime_type = ?2 \
               AND NOT EXISTS (SELECT 1 FROM items WHERE blob_id = ?1)",
        )
        .bind(hash)
        .bind(STATE_MIME)
        .execute(&pools.write)
        .await?;
        if deleted.rows_affected() > 0 {
            let _ = tokio::fs::remove_file(blob_store.path(hash)).await;
            forgotten += 1;
        }
    }
    Ok(forgotten)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_plugin_uid_is_a_plain_name_never_a_path() {
        let uid = |text: &str| plugin_uid(&json!({ "vst": { "uid": text } }));
        assert_eq!(uid("VST3-6e1cebf4").as_deref(), Some("VST3-6e1cebf4"));
        assert_eq!(uid(""), None);
        assert_eq!(uid("C:\\Windows\\evil.dll"), None);
        assert_eq!(uid("../../evil.vst3"), None);
        assert_eq!(uid("a b"), None);
        assert_eq!(uid(&"a".repeat(97)), None);
        assert_eq!(plugin_uid(&json!({ "vst": { "uid": 7 } })), None);
        assert_eq!(plugin_uid(&json!({})), None);
    }

    #[test]
    fn a_state_reference_is_a_blob_hash_or_nothing() {
        let good = "0123456789abcdef".repeat(4);
        assert_eq!(blob_hash(&json!(good)).as_deref(), Some(good.as_str()));
        assert_eq!(blob_hash(&json!(good.to_uppercase())), None);
        assert_eq!(blob_hash(&json!("../../../etc/passwd")), None);
        assert_eq!(blob_hash(&json!(&good[..63])), None);
        assert_eq!(blob_hash(&Value::Null), None);
    }

    #[test]
    fn skipped_plugins_are_named_without_their_folders() {
        let reply = json!({
            "plugins": [],
            "scanned": true,
            "skipped": ["C:\\Program Files\\Common Files\\VST3\\Bad.vst3", "/x/y/Worse.vst3"],
        });
        let list = plugin_list(&reply, 4);
        assert_eq!(list["skipped"], json!(["Bad.vst3", "Worse.vst3"]));
        assert_eq!(list["limit"], 4);
        assert_eq!(list["max_limit"], 10);
    }
}

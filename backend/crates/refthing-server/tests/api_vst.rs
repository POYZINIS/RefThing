//! End-to-end tests for VST plugins (Phase 12) against a host played by a
//! task: the graph the server asks of it, the states it hands back, what
//! happens when a plugin takes it down, and the settings.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use futures_util::StreamExt;
use refthing_core::AppConfig;
use refthing_core::db;
use refthing_core::pipeline::ResizePool;
use refthing_core::storage::BlobStore;
use refthing_server::events::BroadcastHub;
use refthing_server::jobs::JobQueue;
use refthing_server::services::vst::{self, FolderOpener, STATE_MIME, Vst};
use refthing_server::services::vst_host::{HostIo, Launcher};
use refthing_server::state::AppState;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream, duplex};
use uuid::Uuid;

/// A plugin the fake host dies opening.
const CRASHER: &str = "VST3-crash";

struct TestApp {
    base: String,
    state: AppState,
    /// Every request a (fake) host was sent, in order.
    asked: Arc<Mutex<Vec<Value>>>,
    /// How many hosts were started.
    launches: Arc<AtomicUsize>,
    /// Every folder the server showed in the (fake) file manager.
    shown: Arc<Mutex<Vec<PathBuf>>>,
    dir: tempfile::TempDir,
}

impl TestApp {
    fn host_dir(&self) -> PathBuf {
        self.dir.path().join("vst")
    }

    /// The requests of one kind the hosts got.
    fn asked(&self, command: &str) -> Vec<Value> {
        self.asked
            .lock()
            .expect("log")
            .iter()
            .filter(|request| request["cmd"] == command)
            .cloned()
            .collect()
    }
}

fn fake_launcher(
    host_dir: PathBuf,
    asked: Arc<Mutex<Vec<Value>>>,
    launches: Arc<AtomicUsize>,
) -> Launcher {
    Arc::new(move || {
        launches.fetch_add(1, Ordering::SeqCst);
        let (commands, host_in) = duplex(256 * 1024);
        let (host_out, messages) = duplex(256 * 1024);
        tokio::spawn(play(host_in, host_out, host_dir.clone(), asked.clone()));
        Ok(HostIo {
            commands: Box::new(commands),
            messages: Box::new(messages),
            process: None,
        })
    })
}

/// What the fake host's pictures of an editor are: these bytes, as base64.
const PICTURE: &[u8] = b"a picture";
const PICTURE_BASE64: &str = "YSBwaWN0dXJl";
const PICTURE_HASH: &str = "5e58b0bf6b54a66d";

/// The fake host: loads whatever it is asked to (up to the limit), dies
/// opening [`CRASHER`] or playing a note, and hands back a state when a
/// window is closed or a plugin it ran is no longer asked for. An editor it
/// is asked to picture has nothing to show the first time (it just opened).
async fn play(
    host_in: DuplexStream,
    mut host_out: DuplexStream,
    host_dir: PathBuf,
    asked: Arc<Mutex<Vec<Value>>>,
) {
    let mut lines = BufReader::new(host_in).lines();
    let mut handed_back = 0;
    let mut running: Vec<Value> = Vec::new();
    let mut viewed: Vec<Value> = Vec::new();
    let mut windowed: Vec<Value> = Vec::new();
    while let Ok(Some(line)) = lines.next_line().await {
        let request: Value = serde_json::from_str(&line).expect("request json");
        asked.lock().expect("log").push(request.clone());
        let id = request["id"].clone();
        let mut out = Vec::new();
        let mut alive = true;
        match request["cmd"].as_str().expect("cmd") {
            // A list is stale until it is scanned: a plugin came since.
            command @ ("plugins" | "scan") => out.push(json!({
                "id": id, "ok": true, "scanned": true, "stale": command == "plugins",
                "plugins": [{"uid": "VST3-synth", "name": "Synth", "vendor": "Acme", "instrument": true}],
                "skipped": ["C:\\VST3\\Bad.vst3"],
            })),
            // The plugin folder: the test's own, or what `folder.txt` there
            // says instead.
            "folder" => {
                let home = host_dir.parent().expect("data folder");
                let named = tokio::fs::read_to_string(home.join("folder.txt")).await;
                let folder = named.unwrap_or_else(|_| home.display().to_string());
                out.push(json!({"id": id, "ok": true, "folder": folder}));
            }
            "devices" => out.push(json!({
                "id": id, "ok": true, "outputs": ["Speakers", "Headphones"],
                "output": null, "device": null, "midi_inputs": [],
            })),
            "set_graph" => {
                alive = set_graph(&request, &host_dir, &mut running, &mut handed_back, &mut out)
                    .await;
            }
            "open_editor" => {
                windowed.push(request["node"].clone());
                out.push(json!({"id": id, "ok": true, "generic": false}));
            }
            "editor_frame" => {
                let mut reply = if windowed.contains(&request["node"]) {
                    json!({"windowed": true})
                } else {
                    let first = !viewed.contains(&request["node"]);
                    if first {
                        viewed.push(request["node"].clone());
                    }
                    frame_of(&request, first)
                };
                reply["id"] = id;
                reply["ok"] = true.into();
                out.push(reply);
            }
            "place_editor" => {
                // What the pointer then does to it is said as it happens
                // (a placement at x 77 stands for a pointer that is there).
                if request["x"] == 77 {
                    for (state, button) in [("shown", None), ("pressed", Some(0)), ("moved", None)] {
                        out.push(json!({
                            "event": "editor", "node": request["node"],
                            "state": state, "button": button,
                        }));
                    }
                }
                let mut reply = placed_of(&request);
                reply["id"] = id;
                reply["ok"] = true.into();
                out.push(reply);
            }
            "close_editor" => {
                handed_back += 1;
                let file = write_state(&host_dir, handed_back, &request["node"]).await;
                out.push(json!({"event": "state", "node": request["node"], "file": file}));
                out.push(json!({"event": "editor_closed", "node": request["node"]}));
                out.push(json!({"id": id, "ok": true}));
            }
            "quit" => {
                out.push(json!({"id": id, "ok": true}));
                alive = false;
            }
            "note" => alive = false,
            _ => out.push(json!({"id": id, "ok": true})),
        }
        for message in out {
            let text = format!("{message}\n");
            host_out.write_all(text.as_bytes()).await.expect("write");
        }
        if !alive {
            return;
        }
    }
}

/// The fake host's `set_graph`: what is no longer wanted is unloaded first,
/// each plugin leaving its state; then the rest loads, up to the limit.
/// False when it died on the way (opening [`CRASHER`]).
async fn set_graph(
    request: &Value,
    host_dir: &Path,
    running: &mut Vec<Value>,
    handed_back: &mut usize,
    out: &mut Vec<Value>,
) -> bool {
    let limit = usize::try_from(request["limit"].as_u64().expect("limit")).expect("limit");
    let mut nodes = Vec::new();
    let wanted = request["nodes"].as_array().expect("nodes");
    for gone in running
        .iter()
        .filter(|id| !wanted.iter().any(|node| node["id"] == **id))
    {
        *handed_back += 1;
        let file = write_state(host_dir, *handed_back, gone).await;
        out.push(json!({"event": "state", "node": gone, "file": file}));
    }
    running.clear();
    for (index, node) in wanted.iter().enumerate() {
        out.push(json!({"event": "loading", "node": node["id"]}));
        if node["uid"] == CRASHER {
            return false;
        }
        let status = if index < limit {
            "loaded"
        } else {
            "over_limit"
        };
        if index < limit {
            running.push(node["id"].clone());
        }
        nodes.push(json!({
            "id": node["id"], "status": status, "name": "Synth", "instrument": true,
            "inputs": 0, "outputs": 2, "editor": true, "open": false,
        }));
    }
    out.push(json!({
        "id": request["id"], "ok": true, "nodes": nodes,
        "device": {"name": "Speakers", "sample_rate": 48000, "buffer_size": 480},
    }));
    true
}

/// The fake host's answer about an editor it has in view: nothing to show
/// the `first` time, then its picture — unless the asker already holds it.
fn frame_of(request: &Value, first: bool) -> Value {
    let mut reply = json!({"w": 920, "h": 540, "scale": 1.5, "generic": false, "placed": false});
    if first {
        reply["pending"] = true.into();
        return reply;
    }
    reply["hash"] = PICTURE_HASH.into();
    if request["after"] == PICTURE_HASH {
        reply["unchanged"] = true.into();
    } else {
        reply["jpeg"] = PICTURE_BASE64.into();
    }
    reply
}

/// A size the fake host's plugin hasn't taken yet when first asked for it,
/// and one that stands for a host from before editors were shown by pointer.
const SLOW_WIDTH: u64 = 2424;
const OLD_HOST_WIDTH: u64 = 4242;

/// The fake host's answer to a placement: the editor has its place wherever
/// something of it would show, drawn the size it was asked for.
fn placed_of(request: &Value) -> Value {
    let width = request["width"].as_u64().expect("width");
    if width == OLD_HOST_WIDTH {
        return json!({"w": 920, "h": 540, "scale": 1.5, "generic": false, "placed": true});
    }
    let slow = width == SLOW_WIDTH;
    json!({
        "w": 920, "h": 540, "scale": 1.5, "generic": false,
        "zoom": 1.0, "fixed": false, "shown": false, "pending": slow,
        "placed": !slow && request["visible"][2].as_i64() > Some(0),
    })
}

/// Leaves a state file the way the host does, saying whose it is.
async fn write_state(host_dir: &Path, number: usize, node: &Value) -> PathBuf {
    let folder = host_dir.join("state");
    tokio::fs::create_dir_all(&folder)
        .await
        .expect("state folder");
    let file = folder.join(format!("{number}.state"));
    tokio::fs::write(&file, format!("state {number} of {node}"))
        .await
        .expect("state file");
    file
}

async fn spawn_app(with_host: bool) -> TestApp {
    let dir = tempfile::tempdir().expect("temp dir");
    let config = AppConfig {
        host: "127.0.0.1".to_string(),
        port: 0,
        data_dir: dir.path().to_path_buf(),
        ..AppConfig::default()
    };
    let pools = db::connect(&dir.path().join("refthing.db"))
        .await
        .expect("connect");
    let asked = Arc::new(Mutex::new(Vec::new()));
    let started = Arc::new(AtomicUsize::new(0));
    let host_dir = dir.path().join("vst");
    // No test opens a window: the file manager only notes what it is shown.
    let shown = Arc::new(Mutex::new(Vec::new()));
    let vst = if with_host {
        let launcher = fake_launcher(host_dir.clone(), asked.clone(), started.clone());
        let noted = shown.clone();
        let show: FolderOpener = Arc::new(move |folder: &Path| {
            noted.lock().expect("shown").push(folder.to_path_buf());
            Ok(())
        });
        Vst::with_launcher(Some(launcher), host_dir, show)
    } else {
        Vst::disabled()
    };
    let state = AppState {
        config: Arc::new(config),
        auth_token: Arc::from("test-token"),
        pools: pools.clone(),
        blob_store: Arc::new(BlobStore::new(dir.path().to_path_buf())),
        jobs: JobQueue::new(pools.write.clone()),
        hub: BroadcastHub::new(),
        resize_pool: Arc::new(ResizePool::new()),
        vst,
    };
    vst::spawn_events(state.clone());

    let app = refthing_server::router::build_router(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("local addr");
    tokio::spawn(async move { axum::serve(listener, app).await.expect("serve") });

    TestApp {
        base: format!("http://{addr}"),
        state,
        asked,
        launches: started,
        shown,
        dir,
    }
}

fn client() -> reqwest::Client {
    reqwest::Client::new()
}

async fn get_json(app: &TestApp, path: &str) -> Value {
    let response = client()
        .get(format!("{}{path}", app.base))
        .send()
        .await
        .expect("get");
    assert_eq!(response.status(), 200, "GET {path}");
    response.json().await.expect("json")
}

async fn put(app: &TestApp, path: &str, body: &Value) -> reqwest::Response {
    client()
        .put(format!("{}{path}", app.base))
        .json(body)
        .send()
        .await
        .expect("put")
}

async fn sync(app: &TestApp, body: &Value) -> Value {
    let response = put(app, "/api/vst/graph", body).await;
    assert_eq!(response.status(), 200, "PUT /api/vst/graph");
    response.json().await.expect("json")
}

async fn create_board(app: &TestApp) -> Uuid {
    let response = client()
        .post(format!("{}/api/boards", app.base))
        .json(&json!({"name": "plugins"}))
        .send()
        .await
        .expect("create board");
    assert_eq!(response.status(), 201);
    let board: Value = response.json().await.expect("board json");
    Uuid::parse_str(board["id"].as_str().expect("id")).expect("uuid")
}

/// Puts a `vst` item on the board the way the app does (a `restore_item`
/// op), returning its id.
async fn add_vst(app: &TestApp, board_id: Uuid, metadata: Value) -> Uuid {
    let id = Uuid::now_v7();
    let board = get_json(app, &format!("/api/boards/{board_id}")).await;
    let response = client()
        .post(format!("{}/api/boards/{board_id}/items/batch", app.base))
        .json(&json!({
            "base_seq": board["seq"],
            "atomic": true,
            "client_id": "test",
            "ops": [{
                "kind": "restore_item",
                "op_id": Uuid::now_v7(),
                "item": {
                    "id": id, "board_id": board_id, "type": "vst", "blob_hash": null,
                    "x": 0.0, "y": 0.0, "width": 240.0, "height": 96.0, "rotation": 0.0,
                    "z_index": 1, "group_id": null, "metadata": metadata,
                    "created_at": 0, "updated_at": 0,
                },
                "tag_ids": [],
            }],
        }))
        .send()
        .await
        .expect("batch");
    assert_eq!(response.status(), 200);
    let body: Value = response.json().await.expect("batch json");
    assert_eq!(body["rejected"], json!([]), "the item was refused");
    id
}

async fn metadata_of(app: &TestApp, board_id: Uuid, item_id: Uuid) -> Value {
    let board = get_json(app, &format!("/api/boards/{board_id}")).await;
    board["items"]
        .as_array()
        .expect("items")
        .iter()
        .find(|item| item["id"] == json!(item_id))
        .expect("the item")["metadata"]
        .clone()
}

fn node(status: &Value, id: Uuid) -> &Value {
    status["nodes"]
        .as_array()
        .expect("nodes")
        .iter()
        .find(|node| node["id"] == json!(id))
        .expect("the node")
}

fn plugin(uid: &str) -> Value {
    json!({"vst": {"uid": uid, "name": "Synth", "instrument": true}})
}

#[tokio::test]
async fn without_a_host_program_plugins_are_off() {
    let app = spawn_app(false).await;
    let board_id = create_board(&app).await;
    let item = add_vst(&app, board_id, plugin("VST3-synth")).await;

    let plugins = get_json(&app, "/api/vst").await;
    assert_eq!(plugins["available"], false);
    assert_eq!(plugins["plugins"], json!([]));
    assert_eq!(plugins["stale"], false);
    assert_eq!(plugins["max_limit"], 10);

    let audio = get_json(&app, "/api/vst/audio").await;
    assert_eq!(audio["available"], false);

    let status = sync(&app, &json!({"board_id": board_id})).await;
    assert_eq!(status["host"], "unavailable");
    assert_eq!(node(&status, item)["status"], "unavailable");

    let scan = client()
        .post(format!("{}/api/vst/scan", app.base))
        .send()
        .await
        .expect("scan");
    assert_eq!(scan.status(), 409);
    let folder = client()
        .post(format!("{}/api/vst/folder", app.base))
        .send()
        .await
        .expect("folder");
    assert_eq!(folder.status(), 409);
}

#[tokio::test]
async fn the_plugin_folder_shown_is_the_one_the_host_names() {
    let app = spawn_app(true).await;
    let open = || async {
        client()
            .post(format!("{}/api/vst/folder", app.base))
            .send()
            .await
            .expect("open the folder")
            .status()
    };

    assert_eq!(open().await, 204);
    assert_eq!(app.asked("folder").len(), 1);
    assert_eq!(
        *app.shown.lock().expect("shown"),
        vec![app.dir.path().to_path_buf()]
    );

    // Only ever a folder that is there: a file manager handed a file would
    // open it, and a program is a file.
    let file = app.dir.path().join("plugin.exe");
    std::fs::write(&file, b"not a folder").expect("file");
    let gone = app.dir.path().join("gone");
    for named in [
        file.display().to_string(),
        gone.display().to_string(),
        "relative".to_string(),
        String::new(),
    ] {
        std::fs::write(app.dir.path().join("folder.txt"), &named).expect("answer");
        assert_eq!(open().await, 409, "{named:?}");
    }
    assert_eq!(app.shown.lock().expect("shown").len(), 1);
}

#[tokio::test]
async fn nothing_to_play_starts_no_host() {
    let app = spawn_app(true).await;
    let board_id = create_board(&app).await;

    let status = sync(&app, &json!({"board_id": board_id})).await;
    assert_eq!(status["host"], "idle");
    assert_eq!(status["nodes"], json!([]));
    let status = sync(&app, &json!({"board_id": null})).await;
    assert_eq!(status["host"], "idle");
    assert_eq!(app.launches.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn the_host_is_asked_for_the_boards_plugins_and_cables() {
    let app = spawn_app(true).await;
    let board_id = create_board(&app).await;
    let effect = add_vst(&app, board_id, plugin("VST3-fx")).await;
    let mut synth_metadata = plugin("VST3-synth");
    synth_metadata["vst_to"] = json!(effect);
    let synth = add_vst(&app, board_id, synth_metadata).await;
    // Board data naming a file, not a plugin: never passed on.
    let path = add_vst(&app, board_id, plugin("C:\\Windows\\evil.dll")).await;
    // A cable to an item that isn't a plugin on this board goes nowhere.
    let mut stray = plugin("VST3-synth");
    stray["vst_to"] = json!(Uuid::now_v7());
    let stray = add_vst(&app, board_id, stray).await;

    let status = sync(&app, &json!({"board_id": board_id})).await;
    assert_eq!(status["host"], "running");
    assert_eq!(status["limit"], 10);
    assert_eq!(status["device"]["name"], "Speakers");
    assert_eq!(node(&status, synth)["status"], "loaded");
    assert_eq!(node(&status, effect)["status"], "loaded");
    assert_eq!(node(&status, stray)["status"], "loaded");
    assert_eq!(node(&status, path)["status"], "missing");

    let graphs = app.asked("set_graph");
    assert_eq!(graphs.len(), 1);
    let graph = &graphs[0];
    // Oldest first; the path-named item is not among them.
    assert_eq!(
        graph["nodes"],
        json!([
            {"id": effect, "uid": "VST3-fx"},
            {"id": synth, "uid": "VST3-synth"},
            {"id": stray, "uid": "VST3-synth"},
        ])
    );
    assert_eq!(graph["links"], json!([{"from": synth, "to": effect}]));
    assert_eq!(graph["limit"], 10);
    // The host heard which output device to use first (none chosen: default).
    assert_eq!(app.asked("set_device").len(), 1);
    assert_eq!(app.asked("set_device")[0]["output"], Value::Null);

    // Leaving the board unloads everything, on the same host.
    let status = sync(&app, &json!({"board_id": null})).await;
    assert_eq!(status["host"], "running");
    assert_eq!(app.asked("set_graph")[1]["nodes"], json!([]));
    assert_eq!(app.launches.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn a_state_handed_back_is_stored_and_given_to_the_next_host() {
    let app = spawn_app(true).await;
    let board_id = create_board(&app).await;
    let synth = add_vst(&app, board_id, plugin("VST3-synth")).await;
    sync(&app, &json!({"board_id": board_id})).await;

    // Closing a plugin's window makes the (fake) host hand back its state.
    let closed = client()
        .delete(format!("{}/api/vst/nodes/{synth}/editor", app.base))
        .send()
        .await
        .expect("close editor");
    assert_eq!(closed.status(), 204);

    app.state.vst.settled().await;
    let metadata = metadata_of(&app, board_id, synth).await;
    let hash = metadata["vst_state"].as_str().expect("hash").to_string();
    assert_eq!(hash.len(), 64);
    // The rest of the item's metadata is untouched (a merge patch).
    assert_eq!(metadata["vst"]["uid"], "VST3-synth");
    let stored = tokio::fs::read_to_string(app.state.blob_store.path(&hash))
        .await
        .expect("the stored state");
    assert_eq!(stored, format!("state 1 of \"{synth}\""));
    let (mime,): (String,) = sqlx::query_as("SELECT mime_type FROM blobs WHERE hash = ?")
        .bind(&hash)
        .fetch_one(&app.state.pools.read)
        .await
        .expect("blob row");
    assert_eq!(mime, STATE_MIME);
    assert!(!app.host_dir().join("state").join("1.state").exists());

    // The host that has the plugin running isn't sent its state again…
    sync(&app, &json!({"board_id": board_id})).await;
    assert!(
        app.asked("set_graph")[1]["nodes"][0]
            .get("state_file")
            .is_none()
    );

    // …a new host is (the old one dies opening a plugin that crashes it).
    let crasher = add_vst(&app, board_id, plugin(CRASHER)).await;
    let status = sync(&app, &json!({"board_id": board_id})).await;
    assert_eq!(status["host"], "stopped");
    app.state.vst.settled().await;
    let status = sync(&app, &json!({"board_id": board_id})).await;
    assert_eq!(status["host"], "running");
    assert_eq!(node(&status, synth)["status"], "loaded");
    assert_eq!(node(&status, crasher)["status"], "crashed");
    assert_eq!(app.launches.load(Ordering::SeqCst), 2);

    let graphs = app.asked("set_graph");
    let first_on_new_host = graphs
        .iter()
        .rev()
        .find(|graph| graph["nodes"][0].get("state_file").is_some())
        .expect("a graph carrying the state");
    // Only the plugin that didn't crash the host, with its stored state.
    assert_eq!(
        first_on_new_host["nodes"].as_array().expect("nodes").len(),
        1
    );
    let state_file = first_on_new_host["nodes"][0]["state_file"]
        .as_str()
        .expect("state file");
    assert_eq!(Path::new(state_file), app.state.blob_store.path(&hash));

    // Asking for the crashed plugin again tries it again.
    let status = sync(&app, &json!({"board_id": board_id, "reload": crasher})).await;
    assert_eq!(status["host"], "stopped");
    let retried = app.asked("set_graph");
    let last = retried.last().expect("a graph");
    assert_eq!(
        last["nodes"][1],
        json!({"id": crasher, "uid": CRASHER, "retry": true})
    );
}

#[tokio::test]
async fn a_plugin_unloaded_and_wanted_again_at_once_comes_back_as_it_was_left() {
    let app = spawn_app(true).await;
    let board_id = create_board(&app).await;
    let synth = add_vst(&app, board_id, plugin("VST3-synth")).await;
    sync(&app, &json!({"board_id": board_id})).await;

    // Leaving the board unloads the plugin, which hands its state back; the
    // board is opened again straight away, with no wait in between.
    sync(&app, &json!({"board_id": null})).await;
    let status = sync(&app, &json!({"board_id": board_id})).await;
    assert_eq!(node(&status, synth)["status"], "loaded");

    // The state it left was stored first, and it is loaded with it.
    let graphs = app.asked("set_graph");
    let state_file = graphs[2]["nodes"][0]["state_file"]
        .as_str()
        .expect("the state it left");
    let stored = tokio::fs::read_to_string(state_file)
        .await
        .expect("the stored state");
    assert_eq!(stored, format!("state 1 of \"{synth}\""));
    let metadata = metadata_of(&app, board_id, synth).await;
    let hash = metadata["vst_state"].as_str().expect("hash");
    assert_eq!(Path::new(state_file), app.state.blob_store.path(hash));
}

#[tokio::test]
async fn a_host_that_keeps_stopping_is_not_started_again_unasked() {
    let app = spawn_app(true).await;
    let board_id = create_board(&app).await;
    let synth = add_vst(&app, board_id, plugin("VST3-synth")).await;

    // Three times the host goes down while playing (the fake one dies when
    // sent a note) — with no plugin being opened, so none to blame.
    for _ in 0..3 {
        let status = sync(&app, &json!({"board_id": board_id})).await;
        assert_eq!(status["host"], "running");
        let note = client()
            .post(format!("{}/api/vst/note", app.base))
            .send()
            .await
            .expect("note");
        assert_eq!(note.status(), 409);
        app.state.vst.settled().await;
    }
    assert_eq!(app.launches.load(Ordering::SeqCst), 3);

    // Unasked, a fourth isn't started.
    let status = sync(&app, &json!({"board_id": board_id})).await;
    assert_eq!(status["host"], "stopped");
    assert!(status["error"].is_string());
    assert_eq!(node(&status, synth)["status"], "stopped");
    assert_eq!(app.launches.load(Ordering::SeqCst), 3);

    // The user asking starts one.
    let status = sync(&app, &json!({"board_id": board_id, "restart": true})).await;
    assert_eq!(status["host"], "running");
    assert_eq!(node(&status, synth)["status"], "loaded");
    assert_eq!(app.launches.load(Ordering::SeqCst), 4);
}

#[tokio::test]
async fn the_limit_and_the_output_device_are_settings() {
    let app = spawn_app(true).await;
    let board_id = create_board(&app).await;
    let first = add_vst(&app, board_id, plugin("VST3-synth")).await;
    let second = add_vst(&app, board_id, plugin("VST3-synth")).await;
    let third = add_vst(&app, board_id, plugin("VST3-synth")).await;

    for bad in [0, 11] {
        let response = put(&app, "/api/vst/audio", &json!({"limit": bad})).await;
        assert_eq!(response.status(), 400, "limit {bad}");
    }
    let response = put(&app, "/api/vst/audio", &json!({"limit": 2})).await;
    assert_eq!(response.status(), 200);
    let audio: Value = response.json().await.expect("json");
    assert_eq!(audio["limit"], 2);
    assert_eq!(audio["max_limit"], 10);
    assert_eq!(audio["outputs"], json!(["Speakers", "Headphones"]));
    assert_eq!(audio["output"], Value::Null);

    let status = sync(&app, &json!({"board_id": board_id})).await;
    assert_eq!(status["limit"], 2);
    assert_eq!(app.asked("set_graph")[0]["limit"], 2);
    assert_eq!(node(&status, first)["status"], "loaded");
    assert_eq!(node(&status, second)["status"], "loaded");
    assert_eq!(node(&status, third)["status"], "over_limit");

    // Choosing a device tells the running host, and is remembered.
    let response = put(&app, "/api/vst/audio", &json!({"output": "Headphones"})).await;
    assert_eq!(response.status(), 200);
    let devices = app.asked("set_device");
    assert_eq!(devices.last().expect("set_device")["output"], "Headphones");
    let audio = get_json(&app, "/api/vst/audio").await;
    assert_eq!(audio["output"], "Headphones");
    assert_eq!(audio["limit"], 2, "the limit was left alone");
    // Asking again doesn't tell the host again.
    assert_eq!(app.asked("set_device").len(), devices.len());

    let response = put(&app, "/api/vst/audio", &json!({"output": null})).await;
    assert_eq!(response.status(), 200);
    let devices = app.asked("set_device");
    assert_eq!(devices.last().expect("set_device")["output"], Value::Null);

    // The plugin list names skipped files without their folders.
    let plugins = get_json(&app, "/api/vst").await;
    assert_eq!(plugins["available"], true);
    assert_eq!(plugins["plugins"][0]["uid"], "VST3-synth");
    assert_eq!(plugins["skipped"], json!(["Bad.vst3"]));
    assert_eq!(plugins["stale"], true);
}

#[tokio::test]
async fn shutting_down_keeps_the_states_sent_on_the_way_out() {
    let app = spawn_app(true).await;
    let board_id = create_board(&app).await;
    let synth = add_vst(&app, board_id, plugin("VST3-synth")).await;
    sync(&app, &json!({"board_id": board_id})).await;
    client()
        .delete(format!("{}/api/vst/nodes/{synth}/editor", app.base))
        .send()
        .await
        .expect("close editor");

    // No waiting: shut_down returns once what the host sent is stored.
    app.state.vst.shut_down().await;
    assert!(metadata_of(&app, board_id, synth).await["vst_state"].is_string());
    assert_eq!(app.asked("quit").len(), 1);
}

#[tokio::test]
async fn states_nothing_points_at_are_deleted_at_startup() {
    let app = spawn_app(false).await;
    let board_id = create_board(&app).await;
    let pools = &app.state.pools;
    let store = &app.state.blob_store;

    let mut hashes = Vec::new();
    for content in ["in use", "in a snapshot", "replaced"] {
        let blob = store.put(content.as_bytes()).await.expect("put");
        sqlx::query("INSERT INTO blobs (hash, mime_type, byte_size) VALUES (?, ?, ?)")
            .bind(&blob.hash)
            .bind(STATE_MIME)
            .bind(i64::try_from(blob.byte_size).expect("size"))
            .execute(&pools.write)
            .await
            .expect("blob row");
        hashes.push(blob.hash);
    }
    // A snapshot holds the second state; then the item moves on to the first.
    let mut metadata = plugin("VST3-synth");
    metadata["vst_state"] = json!(hashes[1]);
    let item = add_vst(&app, board_id, metadata).await;
    refthing_server::services::snapshots::capture(&pools.write, board_id, "before")
        .await
        .expect("snapshot");
    sqlx::query(
        "UPDATE item_metadata SET json = json_set(json, '$.vst_state', ?) WHERE item_id = ?",
    )
    .bind(&hashes[0])
    .bind(item)
    .execute(&pools.write)
    .await
    .expect("move on");

    let forgotten = vst::forget_unused_states(pools, store)
        .await
        .expect("cleanup");
    assert_eq!(forgotten, 1);
    assert!(store.path(&hashes[0]).exists(), "the item's state stays");
    assert!(
        store.path(&hashes[1]).exists(),
        "the snapshot's state stays"
    );
    assert!(!store.path(&hashes[2]).exists(), "the replaced one goes");
    // And the garbage collector's sweep set agrees a state in use is in use.
    let unreferenced = refthing_core::db::blobs::unreferenced_hashes(&pools.read)
        .await
        .expect("sweep set");
    assert!(!unreferenced.contains(&hashes[0]));

    // Nothing left to do the second time.
    assert_eq!(
        vst::forget_unused_states(pools, store)
            .await
            .expect("cleanup"),
        0
    );
}

#[tokio::test]
async fn an_editor_is_pictured_for_its_node() {
    let app = spawn_app(true).await;
    let board_id = create_board(&app).await;
    let item = add_vst(&app, board_id, plugin("VST3-synth")).await;
    let frame = format!("{}/api/vst/nodes/{item}/frame", app.base);

    // No host knows the plugin yet.
    assert_eq!(
        client().get(&frame).send().await.expect("get").status(),
        409
    );
    sync(&app, &json!({"board_id": board_id})).await;

    // Just opened: nothing to show, but its size is known.
    let first = client().get(&frame).send().await.expect("get");
    assert_eq!(first.status(), 204);
    let editor: Value =
        serde_json::from_str(first.headers()["x-vst-editor"].to_str().expect("header"))
            .expect("editor json");
    assert_eq!(editor["w"], 920);
    assert_eq!(editor["h"], 540);
    assert_eq!(editor["scale"], 1.5);

    let second = client()
        .get(format!("{frame}?width=400"))
        .send()
        .await
        .expect("get");
    assert_eq!(second.status(), 200);
    assert_eq!(second.headers()["content-type"], "image/jpeg");
    assert_eq!(second.headers()["cache-control"], "no-store");
    let tag = second.headers()["etag"].to_str().expect("etag").to_string();
    assert_eq!(tag, format!("\"{PICTURE_HASH}\""));
    assert_eq!(second.bytes().await.expect("bytes").as_ref(), PICTURE);
    let asked = app.asked("editor_frame");
    assert_eq!(asked.last().expect("asked")["width"], 400);
    assert_eq!(asked.last().expect("asked")["node"], json!(item));
    // The host keeps the hidden editor on the screen of this server's window.
    assert_eq!(asked.last().expect("asked")["process"], std::process::id());

    // The same picture again: not sent twice.
    let third = client()
        .get(&frame)
        .header("if-none-match", &tag)
        .send()
        .await
        .expect("get");
    assert_eq!(third.status(), 304);
    assert!(third.headers().contains_key("x-vst-editor"));
    assert_eq!(
        app.asked("editor_frame").last().expect("asked")["after"],
        PICTURE_HASH
    );

    // Whatever a client calls its picture, the host is only told a fingerprint.
    let odd = client()
        .get(&frame)
        .header("if-none-match", "\"../../not a hash\"")
        .send()
        .await
        .expect("get");
    assert_eq!(odd.status(), 200);
    assert_eq!(
        app.asked("editor_frame").last().expect("asked")["after"],
        Value::Null
    );

    // In a window of its own there is nothing to show in the node.
    let opened = client()
        .post(format!("{}/api/vst/nodes/{item}/editor", app.base))
        .send()
        .await
        .expect("open");
    assert_eq!(opened.status(), 200);
    let windowed = client().get(&frame).send().await.expect("get");
    assert_eq!(windowed.status(), 204);
    assert_eq!(
        windowed.headers()["x-vst-editor"].to_str().expect("header"),
        r#"{"windowed":true}"#
    );
}

#[tokio::test]
async fn an_editor_is_placed_in_this_servers_own_window() {
    let app = spawn_app(true).await;
    let board_id = create_board(&app).await;
    let item = add_vst(&app, board_id, plugin("VST3-synth")).await;
    sync(&app, &json!({"board_id": board_id})).await;
    let place = format!("/api/vst/nodes/{item}/place");

    let at = |x: i32, width: u32, visible: [i32; 4]| json!({"x": x, "y": 80, "width": width, "height": 810, "visible": visible});
    let mut body = at(120, 1380, [0, 48, 1600, 900]);
    body["holes"] = json!([[0, 48, 300, 40]]);
    let response = put(&app, &place, &body).await;
    assert_eq!(response.status(), 200);
    let placed: Value = response.json().await.expect("json");
    assert_eq!(placed["placed"], true);
    assert_eq!(placed["pending"], false);
    assert_eq!(placed["fixed"], false);
    assert_eq!(placed["shown"], false);
    assert_eq!(placed["w"], 920);
    assert_eq!(placed["scale"], 1.5);

    let asked = app.asked("place_editor");
    let asked = asked.last().expect("asked");
    assert_eq!(asked["node"], json!(item));
    assert_eq!(asked["x"], 120);
    // The size the node shows the editor at: the plugin is to draw it so.
    assert_eq!(asked["width"], 1380);
    assert_eq!(asked["height"], 810);
    assert_eq!(asked["visible"], json!([0, 48, 1600, 900]));
    assert_eq!(asked["holes"], json!([[0, 48, 300, 40]]));
    // No button was named as the board's: every press there is the plugin's.
    assert_eq!(asked["board_buttons"], 0);
    // The window is this process's own: a client can't name another.
    assert_eq!(asked["process"], std::process::id());
    let mut naming = at(0, 1380, [0, 0, 10, 10]);
    naming["process"] = 4.into();
    assert_eq!(put(&app, &place, &naming).await.status(), 200);
    assert_eq!(
        app.asked("place_editor").last().expect("asked")["process"],
        std::process::id()
    );

    // Nowhere to show it.
    let hidden = put(&app, &place, &at(0, 1380, [0, 0, 0, 0])).await;
    let hidden: Value = hidden.json().await.expect("json");
    assert_eq!(hidden["placed"], false);

    // The plugin is still taking the size it was asked for: ask again.
    let slow = put(&app, &place, &at(0, 2424, [0, 0, 10, 10])).await;
    let slow: Value = slow.json().await.expect("json");
    assert_eq!(slow["placed"], false);
    assert_eq!(slow["pending"], true);

    // A host from before editors were shown by pointer would put this one
    // up and leave it there: it is told to take it away, and the page told
    // not to ask.
    let parks = app.asked("park_editor").len();
    let old = put(&app, &place, &at(0, 4242, [0, 0, 10, 10])).await;
    let old: Value = old.json().await.expect("json");
    assert_eq!(old["placed"], false);
    assert_eq!(old["unsupported"], true);
    assert_eq!(app.asked("park_editor").len(), parks + 1);

    // No size, or none an editor could have, is a request the server won't
    // pass on; so are too many cut-outs.
    let asked_before = app.asked("place_editor").len();
    for width in [0, 100_000] {
        let sized = put(&app, &place, &at(0, width, [0, 0, 10, 10])).await;
        assert_eq!(sized.status(), 400);
    }
    let holes: Vec<Value> = (0..65).map(|n| json!([n, 0, 1, 1])).collect();
    let mut crowded = at(0, 1380, [0, 0, 10, 10]);
    crowded["holes"] = holes.into();
    assert_eq!(put(&app, &place, &crowded).await.status(), 400);
    // ...and a button that isn't the left, middle or right one.
    let mut buttons = at(0, 1380, [0, 0, 10, 10]);
    buttons["board_buttons"] = 8.into();
    assert_eq!(put(&app, &place, &buttons).await.status(), 400);
    assert_eq!(app.asked("place_editor").len(), asked_before);

    // The buttons that move the board's camera stay the board's on the
    // editor: the host is told which.
    buttons["board_buttons"] = 0b010.into();
    assert_eq!(put(&app, &place, &buttons).await.status(), 200);
    assert_eq!(
        app.asked("place_editor").last().expect("asked")["board_buttons"],
        2
    );

    let parked = client()
        .delete(format!("{}{place}", app.base))
        .send()
        .await
        .expect("delete");
    assert_eq!(parked.status(), 204);
    assert_eq!(
        app.asked("park_editor").last().expect("asked")["node"],
        json!(item)
    );
}

/// Reads the board's socket until a `job` message comes.
async fn next_job(
    socket: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
) -> Value {
    let job = async {
        loop {
            let frame = socket.next().await.expect("socket open").expect("frame");
            let message: Value =
                serde_json::from_str(frame.into_text().expect("text").as_str()).expect("json");
            if message["type"] == "job" {
                return message;
            }
        }
    };
    tokio::time::timeout(std::time::Duration::from_secs(10), job)
        .await
        .expect("a job message")
}

#[tokio::test]
async fn what_the_pointer_does_to_an_editor_reaches_the_board() {
    let app = spawn_app(true).await;
    let board_id = create_board(&app).await;
    let item = add_vst(&app, board_id, plugin("VST3-synth")).await;
    sync(&app, &json!({"board_id": board_id})).await;
    let url = format!(
        "{}/api/boards/{board_id}/ws?client_id={}",
        app.base.replacen("http", "ws", 1),
        Uuid::now_v7()
    );
    let (mut socket, _) = tokio_tungstenite::connect_async(url).await.expect("socket");

    // The host says the pointer came onto the editor and pressed on it (and
    // something this server doesn't know, which goes no further).
    let place = format!("/api/vst/nodes/{item}/place");
    let body = json!({"x": 77, "y": 0, "width": 1380, "height": 810, "visible": [0, 0, 10, 10]});
    assert_eq!(put(&app, &place, &body).await.status(), 200);

    let shown = next_job(&mut socket).await;
    assert_eq!(shown["kind"], "vst_editor");
    assert_eq!(shown["payload"]["item_id"], json!(item));
    assert_eq!(shown["payload"]["state"], "shown");
    let pressed = next_job(&mut socket).await;
    assert_eq!(pressed["payload"]["state"], "pressed");
    assert_eq!(pressed["payload"]["button"], 0);

    // The next thing the board hears is something else entirely.
    let closed = client()
        .delete(format!("{}/api/vst/nodes/{item}/editor", app.base))
        .send()
        .await
        .expect("close");
    assert_eq!(closed.status(), 204);
    assert_eq!(next_job(&mut socket).await["kind"], "vst_editor_closed");
}

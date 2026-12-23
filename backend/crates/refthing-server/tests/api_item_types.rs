//! Phase 11 item types through the real ingest endpoint: images placed at
//! their true proportions, generic files as cards with no poster job, and
//! (when ffmpeg is installed) video/audio probed and given posters.

use std::io::Cursor;
use std::sync::Arc;
use std::time::Duration;

use refthing_core::AppConfig;
use refthing_core::db::{self, boards};
use refthing_core::pipeline::ResizePool;
use refthing_core::storage::BlobStore;
use refthing_server::events::BroadcastHub;
use refthing_server::jobs::media_poster::MediaPosterJob;
use refthing_server::jobs::{JobContext, JobQueue, PyramidJob};
use refthing_server::state::AppState;
use serde_json::Value;
use uuid::Uuid;

struct TestApp {
    base: String,
    state: AppState,
    dir: tempfile::TempDir,
}

async fn spawn_app() -> TestApp {
    let dir = tempfile::tempdir().expect("temp dir");
    let data_dir = dir.path().to_path_buf();
    let pools = db::connect(&data_dir.join("refthing.db"))
        .await
        .expect("connect");
    let blob_store = Arc::new(BlobStore::new(data_dir.clone()));
    let jobs = JobQueue::new(pools.write.clone());
    jobs.register("pyramid", PyramidJob);
    jobs.register("media_poster", MediaPosterJob);
    let hub = BroadcastHub::new();
    let resize_pool = Arc::new(ResizePool::new());
    jobs.spawn_workers(
        &JobContext {
            pools: pools.clone(),
            blob_store: blob_store.clone(),
            hub: hub.clone(),
            resize_pool: resize_pool.clone(),
            deriv_root: data_dir.join("deriv"),
        },
        2,
    );
    let state = AppState {
        config: Arc::new(AppConfig {
            host: "127.0.0.1".to_string(),
            port: 0,
            data_dir,
            static_dir: None,
            ..AppConfig::default()
        }),
        auth_token: Arc::from("test-token"),
        pools,
        blob_store,
        jobs,
        hub,
        resize_pool,
        vst: refthing_server::services::vst::Vst::disabled(),
    };
    let app = refthing_server::router::build_router(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move { axum::serve(listener, app).await.expect("serve") });
    TestApp {
        base: format!("http://{addr}"),
        state,
        dir,
    }
}

async fn ingest(app: &TestApp, board: Uuid, name: &str, bytes: Vec<u8>) -> Value {
    let form = reqwest::multipart::Form::new().part(
        "file",
        reqwest::multipart::Part::bytes(bytes).file_name(name.to_string()),
    );
    let response = reqwest::Client::new()
        .post(format!("{}/api/boards/{board}/items:ingest", app.base))
        .multipart(form)
        .send()
        .await
        .expect("ingest");
    assert_eq!(response.status(), 202);
    response.json::<Value>().await.expect("json")["items"][0].clone()
}

async fn item(app: &TestApp, board: Uuid, id: &str) -> Value {
    let snapshot: Value = reqwest::get(format!("{}/api/boards/{board}", app.base))
        .await
        .expect("snapshot")
        .json()
        .await
        .expect("json");
    snapshot["items"]
        .as_array()
        .expect("items")
        .iter()
        .find(|item| item["id"] == id)
        .expect("item")
        .clone()
}

async fn jobs_settled(app: &TestApp) {
    let deadline = std::time::Instant::now() + Duration::from_secs(60);
    loop {
        let (open,): (i64,) =
            sqlx::query_as("SELECT COUNT(*) FROM jobs WHERE status NOT IN ('done', 'failed')")
                .fetch_one(&app.state.pools.read)
                .await
                .expect("count");
        if open == 0 {
            return;
        }
        assert!(std::time::Instant::now() < deadline, "jobs did not settle");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

fn png(width: u32, height: u32) -> Vec<u8> {
    let image =
        image::RgbImage::from_fn(width, height, |x, _| image::Rgb([(x % 255) as u8, 90, 160]));
    let mut bytes = Cursor::new(Vec::new());
    image
        .write_to(&mut bytes, image::ImageFormat::Png)
        .expect("encode");
    bytes.into_inner()
}

#[tokio::test]
async fn images_are_placed_at_their_true_proportions() {
    let app = spawn_app().await;
    let board = boards::create(&app.state.pools.write, "b")
        .await
        .expect("board")
        .id;
    let wide = ingest(&app, board, "wide.png", png(400, 100)).await;
    assert_eq!(
        (wide["width"].as_f64(), wide["height"].as_f64()),
        (Some(400.0), Some(100.0))
    );
    let huge = ingest(&app, board, "huge.png", png(3200, 1600)).await;
    assert_eq!(
        (huge["width"].as_f64(), huge["height"].as_f64()),
        (Some(1600.0), Some(800.0)),
        "long edge capped, proportions kept"
    );
    let stored = item(&app, board, wide["item_id"].as_str().expect("id")).await;
    assert_eq!(stored["type"], "image");
    assert_eq!(
        (stored["width"].as_f64(), stored["height"].as_f64()),
        (Some(400.0), Some(100.0))
    );
}

#[tokio::test]
async fn unknown_files_become_cards_with_no_poster_job() {
    let app = spawn_app().await;
    let board = boards::create(&app.state.pools.write, "b")
        .await
        .expect("board")
        .id;
    let file = ingest(
        &app,
        board,
        "notes.bin",
        b"just some bytes, not media".to_vec(),
    )
    .await;
    let stored = item(&app, board, file["item_id"].as_str().expect("id")).await;
    assert_eq!(stored["type"], "file");
    assert_eq!(
        (stored["width"].as_f64(), stored["height"].as_f64()),
        (Some(200.0), Some(240.0))
    );
    let (jobs,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM jobs")
        .fetch_one(&app.state.pools.read)
        .await
        .expect("count");
    assert_eq!(jobs, 0, "a generic file needs no poster job");
}

fn ffmpeg_available() -> bool {
    std::process::Command::new(refthing_server::item_types::tool("ffmpeg"))
        .arg("-version")
        .output()
        .is_ok_and(|output| output.status.success())
}

fn ffmpeg(dir: &std::path::Path, args: &[&str], name: &str) -> Vec<u8> {
    let out = dir.join(name);
    let status = std::process::Command::new(refthing_server::item_types::tool("ffmpeg"))
        .args(["-v", "error", "-y"])
        .args(args)
        .arg(&out)
        .status()
        .expect("run ffmpeg");
    assert!(status.success(), "ffmpeg failed to make {name}");
    std::fs::read(out).expect("read media")
}

#[tokio::test]
async fn media_items_are_probed_and_get_posters() {
    if !ffmpeg_available() {
        eprintln!("ffmpeg not installed: skipping media poster test");
        return;
    }
    let app = spawn_app().await;
    let board = boards::create(&app.state.pools.write, "b")
        .await
        .expect("board")
        .id;
    let scratch = app.dir.path().join("fixtures");
    std::fs::create_dir_all(&scratch).expect("fixtures dir");
    let video_bytes = ffmpeg(
        &scratch,
        &[
            "-f",
            "lavfi",
            "-i",
            "testsrc=duration=2:size=320x240:rate=10",
            "-pix_fmt",
            "yuv420p",
        ],
        "clip.mp4",
    );
    let audio_bytes = ffmpeg(
        &scratch,
        &["-f", "lavfi", "-i", "sine=frequency=440:duration=1"],
        "tone.wav",
    );

    let video = ingest(&app, board, "clip.mp4", video_bytes).await;
    let audio = ingest(&app, board, "tone.wav", audio_bytes).await;
    jobs_settled(&app).await;

    let stored = item(&app, board, video["item_id"].as_str().expect("id")).await;
    assert_eq!(stored["type"], "video");
    assert_eq!(
        (stored["width"].as_f64(), stored["height"].as_f64()),
        (Some(320.0), Some(240.0))
    );
    let duration = stored["metadata"]["duration"].as_f64().expect("duration");
    assert!((duration - 2.0).abs() < 0.2, "duration {duration}");

    let stored = item(&app, board, audio["item_id"].as_str().expect("id")).await;
    assert_eq!(stored["type"], "audio");
    assert_eq!(
        (stored["width"].as_f64(), stored["height"].as_f64()),
        (Some(480.0), Some(120.0))
    );

    // Both blobs got a poster pyramid the canvas can draw — at EVERY scaled
    // level: one at/above the poster's size must not alias the original
    // (that would serve the mp4 as an "image").
    for hash in [&video["blob_hash"], &audio["blob_hash"]] {
        let hash = hash.as_str().expect("hash");
        for level in ["thumb", "small", "medium"] {
            let response = reqwest::get(format!("{}/blob/{hash}/{level}", app.base))
                .await
                .expect("get");
            assert_eq!(response.status(), 200, "{level} poster for {hash}");
            let bytes = response.bytes().await.expect("bytes");
            assert!(
                image::load_from_memory(&bytes).is_ok(),
                "{level} poster decodes as an image"
            );
        }
    }

    // Live mode seeks: the original honors byte ranges.
    let hash = video["blob_hash"].as_str().expect("hash");
    let response = reqwest::Client::new()
        .get(format!("{}/blob/{hash}/full", app.base))
        .header("Range", "bytes=10-19")
        .send()
        .await
        .expect("range get");
    assert_eq!(response.status(), 206);
    assert_eq!(response.headers()["accept-ranges"], "bytes");
    let total = video_len(&app, hash).await;
    assert_eq!(
        response.headers()["content-range"],
        format!("bytes 10-19/{total}").as_str()
    );
    assert_eq!(response.bytes().await.expect("bytes").len(), 10);
}

async fn video_len(app: &TestApp, hash: &str) -> u64 {
    reqwest::get(format!("{}/blob/{hash}/full", app.base))
        .await
        .expect("get")
        .bytes()
        .await
        .expect("bytes")
        .len() as u64
}

#[tokio::test]
async fn models_are_recognized_and_served_for_the_viewer() {
    let app = spawn_app().await;
    let board = boards::create(&app.state.pools.write, "b")
        .await
        .expect("board")
        .id;

    // GLB by its magic; the viewer gets the bytes as stored.
    let glb = [b"glTF\x02\x00\x00\x00".as_slice(), &[7u8; 64]].concat();
    let landed = ingest(&app, board, "tiny.glb", glb.clone()).await;
    assert_eq!(landed["mime_type"], "model/gltf-binary");
    assert_eq!(
        (landed["width"].as_f64(), landed["height"].as_f64()),
        (Some(640.0), Some(480.0))
    );
    let record = item(&app, board, landed["item_id"].as_str().expect("id")).await;
    assert_eq!(record["type"], "model");
    let hash = landed["blob_hash"].as_str().expect("hash");
    let served = reqwest::get(format!("{}/blob/{hash}/model", app.base))
        .await
        .expect("model");
    assert_eq!(served.status(), 200);
    assert_eq!(
        served.bytes().await.expect("bytes").as_ref(),
        glb.as_slice()
    );

    // ASCII FBX: the sniffer can't tell, the extension can.
    let fbx = ingest(
        &app,
        board,
        "rig.fbx",
        b"; FBX 7.4.0 project file
"
        .to_vec(),
    )
    .await;
    assert_eq!(fbx["mime_type"], "model/x-fbx");
    let record = item(&app, board, fbx["item_id"].as_str().expect("id")).await;
    assert_eq!(record["type"], "model");

    // A .blend that can't be converted (no Blender, or not really a
    // .blend) answers 422 with a reason — never a default scene.
    let blend = ingest(
        &app,
        board,
        "scene.blend",
        b"BLENDER-v300REND broken".to_vec(),
    )
    .await;
    assert_eq!(blend["mime_type"], "application/x-blender");
    let hash = blend["blob_hash"].as_str().expect("hash");
    let response = reqwest::get(format!("{}/blob/{hash}/model", app.base))
        .await
        .expect("model");
    assert_eq!(response.status(), 422);
    assert_ne!(response.text().await.expect("reason"), "");
}

#[tokio::test]
async fn models_ingested_as_files_are_retyped_at_startup() {
    let app = spawn_app().await;
    let board = boards::create(&app.state.pools.write, "b")
        .await
        .expect("board")
        .id;
    // A compressed .blend ingested before model support: a zstd "file".
    let landed = ingest(
        &app,
        board,
        "old.blend",
        vec![0x28, 0xb5, 0x2f, 0xfd, 1, 2, 3],
    )
    .await;
    let id = landed["item_id"].as_str().expect("id").to_string();
    let hash = landed["blob_hash"].as_str().expect("hash").to_string();
    sqlx::query("UPDATE items SET type = 'file' WHERE id = ?")
        .bind(Uuid::parse_str(&id).expect("uuid"))
        .execute(&app.state.pools.write)
        .await
        .expect("downgrade");
    sqlx::query("UPDATE blobs SET mime_type = 'application/zstd' WHERE hash = ?")
        .bind(&hash)
        .execute(&app.state.pools.write)
        .await
        .expect("downgrade");
    let before = item(&app, board, &id).await;

    let changed = refthing_server::services::model_service::retype_models(
        &app.state.pools,
        &app.state.blob_store,
    )
    .await
    .expect("retype");
    assert_eq!(changed, 1);
    let after = item(&app, board, &id).await;
    assert_eq!(after["type"], "model");
    assert_eq!(
        (&after["x"], &after["width"]),
        (&before["x"], &before["width"]),
        "kept its place"
    );
    // Other files are left alone, and a second pass changes nothing.
    ingest(&app, board, "notes.zip", b"PK\x03\x04 not a model".to_vec()).await;
    assert_eq!(
        refthing_server::services::model_service::retype_models(
            &app.state.pools,
            &app.state.blob_store
        )
        .await
        .expect("retype"),
        0
    );
}

#[tokio::test]
async fn model_textures_are_stored_kept_and_exported() {
    let app = spawn_app().await;
    let board = boards::create(&app.state.pools.write, "b")
        .await
        .expect("board")
        .id;
    let upload = |name: &'static str, bytes: Vec<u8>| {
        let base = app.base.clone();
        async move {
            let form = reqwest::multipart::Form::new().part(
                "file",
                reqwest::multipart::Part::bytes(bytes).file_name(name),
            );
            reqwest::Client::new()
                .post(format!("{base}/api/blobs"))
                .multipart(form)
                .send()
                .await
                .expect("upload")
        }
    };

    // An image becomes a blob with no item; anything else is refused.
    let response = upload("wood.png", png(8, 4)).await;
    assert_eq!(response.status(), 201);
    let stored: Value = response.json().await.expect("json");
    let texture = stored["hash"].as_str().expect("hash").to_string();
    assert_eq!(stored["mime_type"], "image/png");
    assert_eq!(upload("notes.txt", b"hello".to_vec()).await.status(), 415);
    let served = reqwest::get(format!("{}/blob/{texture}/full", app.base))
        .await
        .expect("texture");
    assert_eq!(served.status(), 200);

    // Unreferenced, it would be swept; referenced from a model's metadata,
    // it is kept and travels with the board's export.
    let unreferenced = || async {
        refthing_core::db::blobs::unreferenced_hashes(&app.state.pools.read)
            .await
            .expect("sweep set")
    };
    assert!(unreferenced().await.contains(&texture));
    let glb = [b"glTF\x02\x00\x00\x00".as_slice(), &[7u8; 64]].concat();
    let model = ingest(&app, board, "tiny.glb", glb).await;
    let id = Uuid::parse_str(model["item_id"].as_str().expect("id")).expect("uuid");
    sqlx::query("INSERT INTO item_metadata (item_id, json) VALUES (?, ?)")
        .bind(id)
        .bind(serde_json::json!({ "model": { "textures": { "color": texture } } }).to_string())
        .execute(&app.state.pools.write)
        .await
        .expect("metadata");
    assert!(!unreferenced().await.contains(&texture));
    let archive =
        refthing_core::export::export_board(&app.state.pools, &app.dir.path().join("blobs"), board)
            .await
            .expect("export");
    let names: Vec<String> = {
        let file = std::fs::File::open(&archive).expect("archive");
        let zip = zip::ZipArchive::new(file).expect("zip");
        zip.file_names().map(str::to_string).collect()
    };
    assert!(
        names.iter().any(|name| name.contains(&texture)),
        "the texture is in the export: {names:?}"
    );
}

/// A font a note is set in is a blob the note's style names: it is stored,
/// kept, and travels with the board's export.
#[tokio::test]
async fn note_fonts_are_stored_kept_and_exported() {
    let app = spawn_app().await;
    let board = boards::create(&app.state.pools.write, "b")
        .await
        .expect("board")
        .id;
    let bytes = [b"\x00\x01\x00\x00\x00\x00".as_slice(), &[3u8; 64]].concat();
    let form = reqwest::multipart::Form::new().part(
        "file",
        reqwest::multipart::Part::bytes(bytes).file_name("Face.ttf"),
    );
    let response = reqwest::Client::new()
        .post(format!("{}/api/blobs", app.base))
        .multipart(form)
        .send()
        .await
        .expect("upload");
    assert_eq!(response.status(), 201);
    let stored: Value = response.json().await.expect("json");
    let font = stored["hash"].as_str().expect("hash").to_string();

    let exported = || async {
        let root = app.dir.path().join("blobs");
        let archive = refthing_core::export::export_board(&app.state.pools, &root, board)
            .await
            .expect("export");
        let file = std::fs::File::open(&archive).expect("archive");
        let zip = zip::ZipArchive::new(file).expect("zip");
        zip.file_names().any(|name| name.contains(&font))
    };
    assert!(!exported().await, "no note is set in it yet");
    let swept = refthing_core::db::blobs::unreferenced_hashes(&app.state.pools.read)
        .await
        .expect("sweep set");
    assert!(!swept.contains(&font), "an added font is kept unused");

    // Notes in a built-in font (a plain name) are there too.
    for content in [
        serde_json::json!({ "text": "a", "style": { "font": "serif" } }),
        serde_json::json!({ "text": "b", "style": { "font": {
            "family": "Face",
            "files": [{ "hash": font, "weight": [400, 400], "italic": false }],
        } } }),
    ] {
        sqlx::query(
            "INSERT INTO notes (id, board_id, width, height, content_json) VALUES (?, ?, 1, 1, ?)",
        )
        .bind(Uuid::now_v7())
        .bind(board)
        .bind(content.to_string())
        .execute(&app.state.pools.write)
        .await
        .expect("note");
    }
    assert!(exported().await, "the font is in the export");
}

/// A committed fixture (0.3 s of a 440 Hz tone, refthing-core's).
fn media_fixture(name: &str) -> Vec<u8> {
    std::fs::read(
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../refthing-core/tests/fixtures/media")
            .join(name),
    )
    .expect("fixture")
}

async fn blob_levels(app: &TestApp, board: Uuid, hash: &str) -> Value {
    let snapshot: Value = reqwest::get(format!("{}/api/boards/{board}", app.base))
        .await
        .expect("snapshot")
        .json()
        .await
        .expect("json");
    snapshot["blobs"]
        .as_array()
        .expect("blobs")
        .iter()
        .find(|blob| blob["hash"] == hash)
        .expect("blob")["levels"]
        .clone()
}

/// Audio gets `RefThing`'s own waveform tile — decoded natively, so no ffmpeg
/// is needed — whatever the container: a `WebM` holding only Opus is audio,
/// not a video. Audio filed before that (as a video, with ffmpeg's old
/// waveform) is retyped and redrawn at startup.
#[tokio::test]
async fn audio_gets_a_waveform_without_ffmpeg_and_old_ones_are_redrawn() {
    use refthing_core::pipeline::waveform::WAVEFORM_REV;
    use refthing_server::jobs::media_poster::{queue_waveforms, retype_audio};

    let app = spawn_app().await;
    let board = boards::create(&app.state.pools.write, "b")
        .await
        .expect("board")
        .id;
    let flac = ingest(&app, board, "tone.flac", media_fixture("tone.flac")).await;
    let webm = ingest(&app, board, "voice.weba", media_fixture("tone.weba")).await;
    jobs_settled(&app).await;

    for (ingested, mime) in [(&flac, "audio/x-flac"), (&webm, "audio/webm")] {
        assert_eq!(ingested["mime_type"], mime);
        let stored = item(&app, board, ingested["item_id"].as_str().expect("id")).await;
        assert_eq!(stored["type"], "audio", "{mime}");
        let hash = ingested["blob_hash"].as_str().expect("hash");
        let levels = blob_levels(&app, board, hash).await;
        assert_eq!(levels["thumb"]["rev"], WAVEFORM_REV, "{mime}: {levels}");
        let response = reqwest::get(format!("{}/blob/{hash}/medium", app.base))
            .await
            .expect("poster");
        assert_eq!(response.status(), 200);
        let poster = image::load_from_memory(&response.bytes().await.expect("bytes"))
            .expect("the poster is an image");
        assert_eq!(poster.width() / poster.height(), 4, "the tile's shape");
    }

    // An older install filed the WebM as a video with ffmpeg's waveform.
    let hash = webm["blob_hash"].as_str().expect("hash");
    let pools = &app.state.pools;
    sqlx::query("UPDATE blobs SET mime_type = 'video/webm' WHERE hash = ?")
        .bind(hash)
        .execute(&pools.write)
        .await
        .expect("legacy blob");
    sqlx::query("UPDATE items SET type = 'video', height = 270 WHERE blob_id = ?")
        .bind(hash)
        .execute(&pools.write)
        .await
        .expect("legacy item");
    sqlx::query("UPDATE blob_derivatives SET rev = 0 WHERE blob_hash = ?")
        .bind(hash)
        .execute(&pools.write)
        .await
        .expect("legacy poster");

    // Startup: it's audio again, at the waveform's proportions, and only its
    // waveform is redrawn.
    assert_eq!(
        retype_audio(pools, &app.state.blob_store)
            .await
            .expect("retype"),
        1
    );
    assert_eq!(
        queue_waveforms(pools, &app.state.jobs)
            .await
            .expect("queue"),
        1
    );
    jobs_settled(&app).await;
    let stored = item(&app, board, webm["item_id"].as_str().expect("id")).await;
    assert_eq!(stored["type"], "audio");
    assert_eq!(stored["height"].as_f64(), Some(120.0));
    let levels = blob_levels(&app, board, hash).await;
    assert_eq!(levels["thumb"]["rev"], WAVEFORM_REV);
    assert_eq!(
        queue_waveforms(pools, &app.state.jobs)
            .await
            .expect("queue"),
        0
    );
}

/// A phone's portrait clip (a landscape frame shown a quarter turn) and a
/// clip of wide pixels land at the size they are SHOWN at, with posters of
/// that shape; one placed by an older install at its stored frame is
/// reshaped at startup and its poster drawn again.
#[tokio::test]
#[allow(clippy::too_many_lines)]
async fn videos_are_the_shape_they_are_shown_at() {
    use refthing_server::jobs::media_poster::{VIDEO_POSTER_REV, refit_videos};
    if !ffmpeg_available() {
        eprintln!("ffmpeg not installed: skipping video shape test");
        return;
    }
    let app = spawn_app().await;
    let board = boards::create(&app.state.pools.write, "b")
        .await
        .expect("board")
        .id;
    let scratch = app.dir.path().join("fixtures");
    std::fs::create_dir_all(&scratch).expect("fixtures dir");
    let source = "testsrc=duration=2:size=320x180:rate=10";
    ffmpeg(
        &scratch,
        &["-f", "lavfi", "-i", source, "-pix_fmt", "yuv420p"],
        "plain.mp4",
    );
    let plain = scratch.join("plain.mp4");
    let plain = plain.to_str().expect("path");
    let rotated = ffmpeg(
        &scratch,
        &["-display_rotation", "90", "-i", plain, "-c", "copy"],
        "rotated.mp4",
    );
    let wide = ffmpeg(
        &scratch,
        &[
            "-f",
            "lavfi",
            "-i",
            "testsrc=duration=2:size=320x240:rate=10",
            "-vf",
            "setsar=4/3",
            "-pix_fmt",
            "yuv420p",
        ],
        "wide.mp4",
    );
    let rotated = ingest(&app, board, "portrait.mp4", rotated).await;
    let wide = ingest(&app, board, "wide.mp4", wide).await;
    jobs_settled(&app).await;

    let aspect = |item: &Value| {
        item["width"].as_f64().expect("width") / item["height"].as_f64().expect("height")
    };
    let base = app.base.clone();
    let poster_aspect = |hash: String| {
        let url = format!("{base}/blob/{hash}/medium");
        async move {
            let response = reqwest::get(url).await.expect("poster");
            let poster = image::load_from_memory(&response.bytes().await.expect("bytes"))
                .expect("the poster is an image");
            f64::from(poster.width()) / f64::from(poster.height())
        }
    };
    for (ingested, shown) in [(&rotated, 180.0 / 320.0), (&wide, 427.0 / 240.0)] {
        let id = ingested["item_id"].as_str().expect("id");
        let stored = item(&app, board, id).await;
        assert!((aspect(&stored) - shown).abs() < 0.01, "{stored}");
        let hash = ingested["blob_hash"].as_str().expect("hash").to_string();
        let levels = blob_levels(&app, board, &hash).await;
        assert_eq!(levels["thumb"]["rev"], VIDEO_POSTER_REV, "{levels}");
        let drawn = poster_aspect(hash).await;
        assert!((drawn - shown).abs() < 0.02, "poster {drawn} vs {shown}");
    }

    // An older install: the portrait clip at its stored frame, landscape.
    let hash = rotated["blob_hash"].as_str().expect("hash").to_string();
    let id = rotated["item_id"].as_str().expect("id");
    let pools = &app.state.pools;
    sqlx::query("UPDATE blobs SET width = 320, height = 180 WHERE hash = ?")
        .bind(&hash)
        .execute(&pools.write)
        .await
        .expect("legacy blob");
    sqlx::query("UPDATE items SET x = 0, y = 0, width = 640, height = 360 WHERE blob_id = ?")
        .bind(&hash)
        .execute(&pools.write)
        .await
        .expect("legacy item");
    sqlx::query("UPDATE blob_derivatives SET rev = 0 WHERE blob_hash = ?")
        .bind(&hash)
        .execute(&pools.write)
        .await
        .expect("legacy poster");
    // A second item of the same clip, resized on purpose: left alone.
    sqlx::query(
        "INSERT INTO items (id, board_id, type, blob_id, x, y, width, height) \
         VALUES (?, ?, 'video', ?, 0, 0, 500, 500)",
    )
    .bind(Uuid::now_v7())
    .bind(board)
    .bind(&hash)
    .execute(&pools.write)
    .await
    .expect("square item");

    assert_eq!(
        refit_videos(pools, &app.state.blob_store, &app.state.jobs)
            .await
            .expect("refit"),
        1
    );
    jobs_settled(&app).await;
    let stored = item(&app, board, id).await;
    // Turned round its centre (320, 180), the long edge kept.
    assert_eq!(
        (
            stored["x"].as_f64(),
            stored["y"].as_f64(),
            stored["width"].as_f64(),
            stored["height"].as_f64()
        ),
        (Some(140.0), Some(-140.0), Some(360.0), Some(640.0))
    );
    let levels = blob_levels(&app, board, &hash).await;
    assert_eq!(levels["thumb"]["rev"], VIDEO_POSTER_REV);
    // Nothing left to do on the next start.
    assert_eq!(
        refit_videos(pools, &app.state.blob_store, &app.state.jobs)
            .await
            .expect("refit"),
        0
    );
}

/// A portrait phone clip placed sideways by an older install — its box the
/// stored landscape frame, while its poster had already recorded the file
/// upright, so the refit saw nothing to change — is set upright at startup,
/// round its centre, the long edge kept. A square clip, a box turned a
/// quarter round by hand and a box resized on purpose are left alone.
#[tokio::test]
async fn sideways_videos_are_set_upright_at_startup() {
    use refthing_server::jobs::media_poster::upright_videos;
    let app = spawn_app().await;
    let board = boards::create(&app.state.pools.write, "b")
        .await
        .expect("board")
        .id;
    let pools = &app.state.pools;
    let portrait = "a".repeat(64);
    let square = "b".repeat(64);
    for (hash, width, height) in [(&portrait, 1080, 1920), (&square, 720, 720)] {
        sqlx::query(
            "INSERT INTO blobs (hash, original_filename, mime_type, byte_size, width, height) \
             VALUES (?, 'IMG_0353.MOV', 'video/quicktime', 1, ?, ?)",
        )
        .bind(hash)
        .bind(width)
        .bind(height)
        .execute(&pools.write)
        .await
        .expect("blob");
    }
    let (write, read) = (&pools.write, &pools.read);
    let place = |hash: String, width: f64, height: f64, rotation: f64| async move {
        let id = Uuid::now_v7();
        sqlx::query(
            "INSERT INTO items (id, board_id, type, blob_id, x, y, width, height, rotation) \
             VALUES (?, ?, 'video', ?, 0, 0, ?, ?, ?)",
        )
        .bind(id)
        .bind(board)
        .bind(hash)
        .bind(width)
        .bind(height)
        .bind(rotation)
        .execute(write)
        .await
        .expect("item");
        id
    };
    let sideways = place(portrait.clone(), 4742.0, 2668.0, 0.0).await;
    let by_hand = place(portrait.clone(), 4742.0, 2668.0, 90.0).await;
    let resized = place(portrait.clone(), 500.0, 500.0, 0.0).await;
    let square_box = place(square.clone(), 720.0, 720.0, 0.0).await;

    assert_eq!(upright_videos(pools).await.expect("upright"), 1);
    let boxed = |id: Uuid| async move {
        sqlx::query_as::<_, (f64, f64, f64, f64)>(
            "SELECT x, y, width, height FROM items WHERE id = ?",
        )
        .bind(id)
        .fetch_one(read)
        .await
        .expect("box")
    };
    let (x, y, width, height) = boxed(sideways).await;
    let close = |a: f64, b: f64| (a - b).abs() < 1e-6;
    assert!(
        close(width, 4742.0 * 1080.0 / 1920.0) && close(height, 4742.0),
        "{width} x {height}"
    );
    assert!(
        close(x + width / 2.0, 2371.0) && close(y + height / 2.0, 1334.0),
        "centre kept"
    );
    assert_eq!(boxed(by_hand).await, (0.0, 0.0, 4742.0, 2668.0));
    assert_eq!(boxed(resized).await, (0.0, 0.0, 500.0, 500.0));
    assert_eq!(boxed(square_box).await, (0.0, 0.0, 720.0, 720.0));
    // Nothing left to do on the next start.
    assert_eq!(upright_videos(pools).await.expect("upright"), 0);
}

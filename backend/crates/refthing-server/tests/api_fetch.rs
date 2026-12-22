//! `POST /api/boards/{id}/items:fetch`: a picture dragged in from a browser
//! arrives as its address and the server downloads it. A local axum server
//! stands in for the web site; the loopback rule is switched off for it
//! (`AppConfig::fetch_loopback`), and one test keeps it on to see the
//! download refused.

use std::sync::Arc;

use axum::Router;
use axum::http::header;
use axum::routing::get;
use refthing_core::db::boards;
use refthing_core::pipeline::ResizePool;
use refthing_core::storage::BlobStore;
use refthing_core::{AppConfig, db};
use refthing_server::events;
use refthing_server::jobs::JobQueue;
use refthing_server::state::AppState;
use serde_json::{Value, json};
use uuid::Uuid;

/// Minimal valid 1x1 PNG.
const PNG_1X1: &[u8] = &[
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
    0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
    0x42, 0x60, 0x82,
];

struct TestApp {
    base_url: String,
    state: AppState,
    client: reqwest::Client,
    _dir: tempfile::TempDir,
}

async fn spawn_app(fetch_loopback: bool) -> TestApp {
    let dir = tempfile::tempdir().expect("temp dir");
    let data_dir = dir.path().to_path_buf();
    let config = AppConfig {
        host: "127.0.0.1".to_string(),
        port: 0,
        data_dir: data_dir.clone(),
        fetch_loopback,
        ..AppConfig::default()
    };
    let pools = db::connect(&data_dir.join("refthing.db"))
        .await
        .expect("connect");
    let state = AppState {
        config: Arc::new(config),
        auth_token: Arc::from("test-token"),
        jobs: JobQueue::new(pools.write.clone()),
        pools,
        blob_store: Arc::new(BlobStore::new(data_dir)),
        hub: events::BroadcastHub::new(),
        resize_pool: Arc::new(ResizePool::new()),
        vst: refthing_server::services::vst::Vst::disabled(),
    };
    let app = refthing_server::router::build_router(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("local addr");
    tokio::spawn(async move {
        axum::serve(listener, app).await.expect("serve");
    });
    TestApp {
        base_url: format!("http://{addr}"),
        state,
        client: reqwest::Client::new(),
        _dir: dir,
    }
}

/// The "web site": a picture, a page, a redirect to the picture, and a
/// redirect to the link-local metadata address.
async fn spawn_site() -> String {
    let site = Router::new()
        .route(
            "/pictures/cat",
            get(|| async { ([(header::CONTENT_TYPE, "image/png")], PNG_1X1) }),
        )
        .route(
            "/named",
            get(|| async {
                (
                    [
                        (header::CONTENT_TYPE, "application/octet-stream"),
                        (
                            header::CONTENT_DISPOSITION,
                            "attachment; filename=\"kitten.png\"",
                        ),
                    ],
                    PNG_1X1,
                )
            }),
        )
        .route(
            "/page",
            get(|| async { ([(header::CONTENT_TYPE, "text/html")], "<html></html>") }),
        )
        .route(
            "/binary",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "application/octet-stream")],
                    vec![0u8, 1, 2, 3, 4, 5, 6, 7],
                )
            }),
        )
        .route(
            "/moved",
            get(|| async { axum::response::Redirect::temporary("/pictures/cat") }),
        )
        .route(
            "/inward",
            get(|| async {
                axum::response::Redirect::temporary("http://169.254.169.254/latest/meta-data")
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind site");
    let addr = listener.local_addr().expect("site addr");
    tokio::spawn(async move {
        axum::serve(listener, site).await.expect("serve site");
    });
    format!("http://{addr}")
}

async fn make_board(app: &TestApp) -> Uuid {
    boards::create(&app.state.pools.write, "board")
        .await
        .expect("create board")
        .id
}

async fn fetch(app: &TestApp, board_id: Uuid, body: Value) -> reqwest::Response {
    app.client
        .post(format!(
            "{}/api/boards/{board_id}/items:fetch",
            app.base_url
        ))
        .json(&body)
        .send()
        .await
        .expect("fetch")
}

#[tokio::test]
async fn a_dragged_address_becomes_an_item() {
    let app = spawn_app(true).await;
    let site = spawn_site().await;
    let board_id = make_board(&app).await;

    let response = fetch(
        &app,
        board_id,
        json!({
            "urls": [
                format!("{site}/pictures/cat"),
                format!("{site}/named"),
                format!("{site}/moved"),
                format!("{site}/page"),
                format!("{site}/binary"),
                format!("{site}/missing.png"),
            ],
            "x": 100.0,
            "y": 50.0
        }),
    )
    .await;
    assert_eq!(response.status(), reqwest::StatusCode::ACCEPTED);
    let body: Value = response.json().await.expect("body");

    let items = body["items"].as_array().expect("items");
    assert_eq!(items.len(), 3, "{body}");
    assert_eq!(items[0]["mime_type"], "image/png");
    assert_eq!(items[0]["item"]["type"], "image");
    assert_eq!(items[0]["item"]["x"], 100.0);
    assert_eq!(items[0]["item"]["y"], 50.0);
    // Later files cascade from the first.
    assert_eq!(items[1]["item"]["x"], 124.0);
    // The same bytes three times: one blob.
    assert_eq!(items[1]["blob_hash"], items[0]["blob_hash"]);
    assert_eq!(items[2]["blob_hash"], items[0]["blob_hash"]);
    // The first download named the blob: the address's last segment, with
    // the extension its type has.
    assert_eq!(items[0]["blob"]["original_filename"], "cat.png");

    let failed = body["failed"].as_array().expect("failed");
    assert_eq!(failed.len(), 3, "{body}");
    assert_eq!(failed[0]["url"], format!("{site}/page"));
    assert!(
        failed[0]["reason"]
            .as_str()
            .unwrap()
            .contains("page, not a picture")
    );
    assert!(
        failed[1]["reason"]
            .as_str()
            .unwrap()
            .contains("isn't a picture")
    );
    assert!(failed[2]["reason"].as_str().unwrap().contains("404"));
    assert_eq!(body["seq"], 3);
}

#[tokio::test]
async fn a_download_never_reaches_this_computer() {
    let app = spawn_app(false).await;
    let site = spawn_site().await;
    let board_id = make_board(&app).await;

    let response = fetch(
        &app,
        board_id,
        json!({ "urls": [
            format!("{site}/pictures/cat"),
            format!("http://localhost:{}/pictures/cat", site.rsplit(':').next().unwrap()),
            "file:///C:/Windows/win.ini",
            "http://169.254.169.254/latest/meta-data",
        ] }),
    )
    .await;
    assert_eq!(response.status(), reqwest::StatusCode::ACCEPTED);
    let body: Value = response.json().await.expect("body");
    assert_eq!(body["items"].as_array().unwrap().len(), 0, "{body}");
    let reasons: Vec<&str> = body["failed"]
        .as_array()
        .unwrap()
        .iter()
        .map(|failure| failure["reason"].as_str().unwrap())
        .collect();
    assert_eq!(reasons.len(), 4);
    assert!(reasons[0].contains("this computer"), "{reasons:?}");
    // `localhost` is a name: it resolves, and every address it has is
    // refused, so the connection never opens.
    assert!(reasons[1].contains("couldn't reach"), "{reasons:?}");
    assert!(reasons[2].contains("http and https"), "{reasons:?}");
    assert!(reasons[3].contains("this computer"), "{reasons:?}");
}

#[tokio::test]
async fn a_redirect_is_checked_like_the_address() {
    // A redirect can't lead anywhere a first address couldn't: here, to the
    // link-local address cloud machines keep their secrets at.
    let app = spawn_app(true).await;
    let site = spawn_site().await;
    let board_id = make_board(&app).await;
    let response = fetch(
        &app,
        board_id,
        json!({ "urls": [format!("{site}/inward")] }),
    )
    .await;
    let body: Value = response.json().await.expect("body");
    assert_eq!(body["items"].as_array().unwrap().len(), 0, "{body}");
    assert_eq!(body["failed"].as_array().unwrap().len(), 1, "{body}");
    assert!(
        body["failed"][0]["reason"]
            .as_str()
            .unwrap()
            .contains("redirected"),
        "{body}"
    );
}

#[tokio::test]
async fn requests_are_bounded() {
    let app = spawn_app(true).await;
    let board_id = make_board(&app).await;
    let none = fetch(&app, board_id, json!({ "urls": [] })).await;
    assert_eq!(none.status(), reqwest::StatusCode::BAD_REQUEST);
    let urls: Vec<String> = (0..17)
        .map(|n| format!("https://example.com/{n}.png"))
        .collect();
    let many = fetch(&app, board_id, json!({ "urls": urls })).await;
    assert_eq!(many.status(), reqwest::StatusCode::BAD_REQUEST);
    let missing = fetch(
        &app,
        Uuid::now_v7(),
        json!({ "urls": ["https://example.com/a.png"] }),
    )
    .await;
    assert_eq!(missing.status(), reqwest::StatusCode::NOT_FOUND);
}

/// A YouTube video looked up: its thumbnail stored (the best one there is)
/// and its title, from a stand-in for YouTube on this machine.
#[tokio::test]
async fn a_youtube_video_is_looked_up() {
    let site = Router::new()
        .route(
            "/vi/{id}/{name}",
            get(|axum::extract::Path((id, name)): axum::extract::Path<(String, String)>| async move {
                // Not HD: no maxres thumbnail, as YouTube answers.
                if id == "abcdefghijk" && name == "mqdefault.jpg" {
                    Ok(([(header::CONTENT_TYPE, "image/png")], PNG_1X1))
                } else {
                    Err(axum::http::StatusCode::NOT_FOUND)
                }
            }),
        )
        .route(
            "/oembed",
            get(|| async {
                axum::Json(json!({ "title": "A clip", "author_name": "Someone", "type": "video" }))
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind site");
    let addr = listener.local_addr().expect("site addr");
    tokio::spawn(async move {
        axum::serve(listener, site).await.expect("serve site");
    });

    let mut app = spawn_app(true).await;
    let mut config = (*app.state.config).clone();
    config.youtube_base = Some(format!("http://{addr}"));
    app.state.config = Arc::new(config);
    let router = refthing_server::router::build_router(app.state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let base = format!("http://{}", listener.local_addr().expect("addr"));
    tokio::spawn(async move {
        axum::serve(listener, router).await.expect("serve");
    });

    let resolve = |id: &'static str| {
        let client = app.client.clone();
        let url = format!("{base}/api/youtube:resolve");
        async move {
            client
                .post(url)
                .json(&json!({ "id": id }))
                .send()
                .await
                .expect("resolve")
        }
    };
    let found = resolve("abcdefghijk").await;
    assert_eq!(found.status(), reqwest::StatusCode::OK);
    let body: Value = found.json().await.expect("body");
    assert_eq!(body["title"], "A clip");
    assert_eq!(body["author"], "Someone");
    assert_eq!(body["thumb"]["mime_type"], "image/png");
    assert_eq!(body["thumb"]["width"], 1);
    assert_eq!(
        body["thumb"]["original_filename"],
        "youtube-abcdefghijk.jpg"
    );

    // No thumbnail at all: the title still comes back.
    let thumbless: Value = resolve("zzzzzzzzzzz").await.json().await.expect("body");
    assert_eq!(thumbless["thumb"], Value::Null);
    assert_eq!(thumbless["title"], "A clip");

    // Anything but an id goes nowhere.
    assert_eq!(
        resolve("../../etc/pa").await.status(),
        reqwest::StatusCode::BAD_REQUEST
    );
}

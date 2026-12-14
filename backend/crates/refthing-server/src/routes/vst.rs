//! VST plugin routes (Phase 12): thin wrappers over `services::vst`.
//!
//! No request timeout on this group — a scan, or a slow plugin opening,
//! takes as long as it takes. Nothing here takes a file path: plugins are
//! named by the id the host's own scan gave them, a graph by its board, and
//! the folder that is opened is the one the host looks in.

use axum::extract::{Path, Query, State};
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE, ETAG, IF_NONE_MATCH};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::Value;
use uuid::Uuid;

use crate::auth::Principal;
use crate::error::AppResult;
use crate::services::vst::{self, AudioPatch, Frame, GraphStatus, Placement, SyncRequest};
use crate::state::AppState;

/// What a frame answer says of the editor it shows (JSON): its size, and
/// whether it is in the app's window or one of its own.
const EDITOR_HEADER: HeaderName = HeaderName::from_static("x-vst-editor");

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/vst", get(plugins))
        .route("/api/vst/scan", post(scan))
        .route("/api/vst/folder", post(open_folder))
        .route("/api/vst/audio", get(audio).put(set_audio))
        .route("/api/vst/graph", put(sync))
        .route("/api/vst/note", post(test_note))
        .route(
            "/api/vst/nodes/{item_id}/editor",
            post(open_editor).delete(close_editor),
        )
        .route("/api/vst/nodes/{item_id}/frame", get(editor_frame))
        .route(
            "/api/vst/nodes/{item_id}/place",
            put(place_editor).delete(park_editor),
        )
}

async fn plugins(_principal: Principal, State(state): State<AppState>) -> AppResult<Json<Value>> {
    Ok(Json(vst::plugins(&state).await?))
}

async fn scan(_principal: Principal, State(state): State<AppState>) -> AppResult<Json<Value>> {
    Ok(Json(vst::scan(&state).await?))
}

async fn open_folder(
    _principal: Principal,
    State(state): State<AppState>,
) -> AppResult<StatusCode> {
    vst::open_folder(&state).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn audio(_principal: Principal, State(state): State<AppState>) -> AppResult<Json<Value>> {
    Ok(Json(vst::audio(&state).await?))
}

async fn set_audio(
    _principal: Principal,
    State(state): State<AppState>,
    Json(patch): Json<AudioPatch>,
) -> AppResult<Json<Value>> {
    Ok(Json(vst::set_audio(&state, patch).await?))
}

async fn sync(
    _principal: Principal,
    State(state): State<AppState>,
    Json(request): Json<SyncRequest>,
) -> AppResult<Json<GraphStatus>> {
    Ok(Json(vst::sync(&state, request).await?))
}

async fn test_note(_principal: Principal, State(state): State<AppState>) -> AppResult<StatusCode> {
    vst::test_note(&state).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn open_editor(
    _principal: Principal,
    State(state): State<AppState>,
    Path(item_id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    Ok(Json(vst::open_editor(&state, item_id).await?))
}

async fn close_editor(
    _principal: Principal,
    State(state): State<AppState>,
    Path(item_id): Path<Uuid>,
) -> AppResult<StatusCode> {
    vst::close_editor(&state, item_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Debug, Deserialize)]
struct FrameQuery {
    /// Shrink the picture to this many pixels across.
    width: Option<u32>,
}

/// A picture of the plugin's editor: `200` with a JPEG and its `ETag`; `304`
/// when the picture named by `If-None-Match` is still what the editor shows;
/// `204` when there is none to give yet. Each says what it knows of the
/// editor in `X-Vst-Editor`.
async fn editor_frame(
    _principal: Principal,
    State(state): State<AppState>,
    Path(item_id): Path<Uuid>,
    Query(query): Query<FrameQuery>,
    headers: HeaderMap,
) -> AppResult<Response> {
    let after = headers
        .get(IF_NONE_MATCH)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.trim().trim_matches('"'));
    let frame = vst::editor_frame(&state, item_id, query.width, after).await?;
    let (mut response, editor) = match frame {
        Frame::Picture { jpeg, hash, editor } => {
            let mut response = (StatusCode::OK, jpeg).into_response();
            let headers = response.headers_mut();
            headers.insert(CONTENT_TYPE, HeaderValue::from_static("image/jpeg"));
            if let Ok(tag) = HeaderValue::from_str(&format!("\"{hash}\"")) {
                headers.insert(ETAG, tag);
            }
            (response, editor)
        }
        Frame::Unchanged { editor } => (StatusCode::NOT_MODIFIED.into_response(), editor),
        Frame::Nothing { editor } => (StatusCode::NO_CONTENT.into_response(), editor),
    };
    let headers = response.headers_mut();
    // Each picture is of this moment: never one a cache kept.
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if let Ok(editor) = HeaderValue::from_str(&editor.to_string()) {
        headers.insert(EDITOR_HEADER, editor);
    }
    Ok(response)
}

async fn place_editor(
    _principal: Principal,
    State(state): State<AppState>,
    Path(item_id): Path<Uuid>,
    Json(at): Json<Placement>,
) -> AppResult<Json<Value>> {
    Ok(Json(vst::place_editor(&state, item_id, at).await?))
}

async fn park_editor(
    _principal: Principal,
    State(state): State<AppState>,
    Path(item_id): Path<Uuid>,
) -> AppResult<StatusCode> {
    vst::park_editor(&state, item_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

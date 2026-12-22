//! Multipart ingest route. Composition contract (`routes/mod.rs`,
//! `router.rs`): 1 GiB `DefaultBodyLimit` and NO `TimeoutLayer` — slow
//! uploads must not be killed.
//!
//! The `items:ingest` segment is a full literal (matchit 0.8 only treats
//! `{...}` as parameters, and `:` carries no special meaning mid-segment in
//! axum 0.8), so this coexists with `/api/boards/{id}/items/{item_id}`.
//!
//! Covered by `tests/api_items_ingest.rs` — every test there builds this
//! router, so a matchit rejection of the literal would panic at router build.

use axum::extract::{Multipart, Path, State};
use axum::http::StatusCode;
use axum::routing::post;
use axum::{Json, Router};
use uuid::Uuid;

use crate::auth::Principal;
use crate::error::AppResult;
use crate::services::fetch_service::{self, FetchRequest, FetchResponse};
use crate::services::import_service::{self, ImportResponse};
use crate::services::ingest_service;
use crate::services::ingest_service::{IngestResponse, StoredBlob};
use crate::services::youtube::{self, ResolveRequest, Resolved};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/boards/{id}/items:ingest", post(ingest))
        // Addresses dragged from a browser: the server downloads them, which
        // can take a while — so here, with no timeout, not in the JSON API.
        .route("/api/boards/{id}/items:fetch", post(fetch))
        // A YouTube video's title and thumbnail, looked up the same way.
        .route("/api/youtube:resolve", post(resolve_youtube))
        // Board import (a PureRef .pur): same body limit, no timeout — a big
        // board is a big upload.
        .route("/api/boards:import", post(import))
        // A blob with no item: a 3D model's texture (the item's metadata
        // refers to it by hash).
        .route("/api/blobs", post(store_blob))
}

async fn store_blob(
    State(state): State<AppState>,
    _principal: Principal,
    multipart: Multipart,
) -> AppResult<(StatusCode, Json<StoredBlob>)> {
    let stored = ingest_service::store_blob(&state, multipart).await?;
    Ok((StatusCode::CREATED, Json(stored)))
}

async fn import(
    State(state): State<AppState>,
    _principal: Principal,
    multipart: Multipart,
) -> AppResult<(StatusCode, Json<ImportResponse>)> {
    let response = import_service::import_board(&state, multipart).await?;
    Ok((StatusCode::CREATED, Json(response)))
}

async fn ingest(
    State(state): State<AppState>,
    Path(board_id): Path<Uuid>,
    _principal: Principal,
    multipart: Multipart,
) -> AppResult<(StatusCode, Json<IngestResponse>)> {
    let response = ingest_service::ingest(&state, board_id, multipart).await?;
    Ok((StatusCode::ACCEPTED, Json(response)))
}

async fn fetch(
    State(state): State<AppState>,
    Path(board_id): Path<Uuid>,
    _principal: Principal,
    Json(request): Json<FetchRequest>,
) -> AppResult<(StatusCode, Json<FetchResponse>)> {
    let response = fetch_service::fetch(&state, board_id, request).await?;
    Ok((StatusCode::ACCEPTED, Json(response)))
}

async fn resolve_youtube(
    State(state): State<AppState>,
    _principal: Principal,
    Json(request): Json<ResolveRequest>,
) -> AppResult<Json<Resolved>> {
    Ok(Json(youtube::resolve(&state, request).await?))
}

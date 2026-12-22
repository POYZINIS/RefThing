//! YouTube videos on the board (a `youtube` item: `metadata.youtube` holds
//! the video's id, its clip's in and out points and its title). The board
//! makes the item itself; the server only looks the video up: its title
//! (YouTube's oEmbed) and its thumbnail, kept as a blob — the item's own,
//! so it draws offline, travels in a `.ref` and is collected with the item.
//!
//! Both lookups go out under the download rules of `fetch_service` (no
//! cookies, never this computer). Playing happens in the page, in a
//! `youtube-nocookie.com` embed (`docs/architecture.md`).

use serde::{Deserialize, Serialize};

use crate::dto;
use crate::error::{AppError, AppResult};
use crate::services::{board_service, fetch_service, ingest_service};
use crate::state::AppState;

/// Thumbnails, best first: `maxresdefault` and `hq720` exist only for HD
/// uploads; `mqdefault` (320×180) always does and, like them, is 16:9 —
/// `hqdefault` is 4:3 with black bars, the last resort.
const THUMBNAILS: [&str; 4] = ["maxresdefault", "hq720", "mqdefault", "hqdefault"];
/// The most an oEmbed answer may be.
const OEMBED_MAX: usize = 64 * 1024;

#[derive(Debug, Deserialize)]
pub struct ResolveRequest {
    /// The video's 11-character id.
    pub id: String,
}

/// What the board needs to make the item: the title, when YouTube said,
/// and the thumbnail blob, when one could be fetched (without either the
/// item is still made, and draws as a card).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Resolved {
    pub id: String,
    pub title: Option<String>,
    pub author: Option<String>,
    pub thumb: Option<dto::BlobInfo>,
}

/// Whether `id` is a YouTube video id: 11 of `A–Z a–z 0–9 - _`. (It goes
/// into the lookup addresses, so nothing else may.)
#[must_use]
pub fn valid_id(id: &str) -> bool {
    id.len() == 11
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

/// Handles `POST /api/youtube:resolve`.
///
/// # Errors
/// 400 for an id that isn't one. A lookup that fails just leaves its part
/// out of the answer.
pub async fn resolve(state: &AppState, request: ResolveRequest) -> AppResult<Resolved> {
    let id = request.id.trim().to_string();
    if !valid_id(&id) {
        return Err(AppError::BadRequest("not a YouTube video id".to_string()));
    }
    let base = state.config.youtube_base.as_deref();
    let loopback = state.config.fetch_loopback;
    let (thumb, about) = tokio::join!(
        thumbnail(state, &id, base, loopback),
        oembed(&id, base, loopback)
    );
    let thumb = match thumb {
        Some(hash) => board_service::blob_info(&state.pools.read, &hash).await?,
        None => None,
    };
    let (title, author) = about.unwrap_or_default();
    Ok(Resolved {
        id,
        title,
        author,
        thumb,
    })
}

/// The best thumbnail there is, stored and registered: its hash.
async fn thumbnail(
    state: &AppState,
    id: &str,
    base: Option<&str>,
    loopback: bool,
) -> Option<String> {
    let host = base.unwrap_or("https://i.ytimg.com");
    for name in THUMBNAILS {
        let url = format!("{host}/vi/{id}/{name}.jpg");
        let Ok((_, blob)) = fetch_service::download(state, &url, loopback).await else {
            continue;
        };
        if !blob.mime.starts_with("image/") {
            continue;
        }
        let filename = format!("youtube-{id}.jpg");
        if ingest_service::register_image(state, Some(&filename), &blob)
            .await
            .is_ok()
        {
            return Some(blob.hash);
        }
    }
    tracing::info!(%id, "no YouTube thumbnail (offline?)");
    None
}

/// The video's title and channel, from YouTube's oEmbed.
async fn oembed(
    id: &str,
    base: Option<&str>,
    loopback: bool,
) -> Option<(Option<String>, Option<String>)> {
    let host = base.unwrap_or("https://www.youtube.com");
    let url =
        format!("{host}/oembed?format=json&url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3D{id}");
    let answer = fetch_service::get_json(&url, loopback, OEMBED_MAX)
        .await
        .ok()?;
    let text = |key: &str| {
        answer[key]
            .as_str()
            .map(|value| value.chars().take(300).collect::<String>())
            .filter(|value| !value.trim().is_empty())
    };
    Some((text("title"), text("author_name")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_video_ids_pass() {
        assert!(valid_id("dQw4w9WgXcQ"));
        assert!(valid_id("a-b_c-d_e-f"));
        for bad in [
            "",
            "short",
            "dQw4w9WgXcQQ",
            "../../x/y.jp",
            "dQw4w9WgXc?",
            "dQw4w9 gXcQ",
        ] {
            assert!(!valid_id(bad), "{bad}");
        }
    }
}

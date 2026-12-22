//! Pictures dragged in from a web browser: a browser drag carries the
//! picture's address, not its bytes, so the server downloads it and lands it
//! exactly like a dropped file (`ingest_service::commit_file`).
//!
//! The address comes from a web page, so it is untrusted. What a download
//! may reach (`SECURITY.md` → "Dragged addresses"):
//!
//! - `http` / `https` only, with no user name or password in the address;
//! - never this computer itself (loopback), "no address" (unspecified),
//!   link-local (cloud metadata lives there), multicast or broadcast —
//!   checked for an address written in the URL, for every address a name
//!   resolves to (the resolver below drops the rest, so a name can't
//!   re-point between the check and the connection), and again on each of
//!   at most [`MAX_REDIRECTS`] redirects;
//! - no proxy (it would resolve names where these checks can't see), no
//!   cookies, a plain user agent;
//! - at most [`MAX_BYTES`], streamed straight into the blob store;
//! - only pictures, video and audio are kept; anything else is reported
//!   back as a failure and its bytes are left for the blob GC.
//!
//! The test harnesses serve their pictures locally and switch the loopback
//! rule off through `AppConfig::fetch_loopback`.

use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::pin::Pin;
use std::sync::{Arc, OnceLock};
use std::task::{Context, Poll};
use std::time::Duration;

use axum::body::Bytes;
use futures_util::Stream;
use refthing_core::db::boards;
use refthing_core::storage::BlobRef;
use reqwest::Url;
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, ReadBuf};
use uuid::Uuid;

use crate::error::{AppError, AppResult};
use crate::services::ingest_service::{self, IngestedItem, Landing};
use crate::state::AppState;

/// Addresses one request may carry (one drop rarely holds more than a few).
pub const MAX_URLS: usize = 16;
/// The largest download kept.
pub const MAX_BYTES: u64 = 256 * 1024 * 1024;
/// Redirects followed before giving up.
pub const MAX_REDIRECTS: usize = 5;
/// Where each further file lands, down and right of the last.
const CASCADE_STEP: f64 = 24.0;

/// `POST /api/boards/{id}/items:fetch` body.
#[derive(Debug, Deserialize)]
pub struct FetchRequest {
    pub urls: Vec<String>,
    /// Top-left of the first file; later ones cascade from it.
    pub x: Option<f64>,
    pub y: Option<f64>,
}

/// One address that did not become an item, and why, in words for a toast.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FetchFailure {
    pub url: String,
    pub reason: String,
}

/// 202 body: like an ingest's, plus the addresses that failed.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FetchResponse {
    pub seq: i64,
    pub items: Vec<IngestedItem>,
    pub failed: Vec<FetchFailure>,
}

/// Handles `POST /api/boards/{id}/items:fetch`: downloads every address
/// (side by side), then commits each picture as its own item, in order.
///
/// # Errors
/// 404 for an unknown board, 400 for no addresses or too many; a single
/// address that fails is reported in `failed`, not as an error.
pub async fn fetch(
    state: &AppState,
    board_id: Uuid,
    request: FetchRequest,
) -> AppResult<FetchResponse> {
    let board = boards::get(&state.pools.read, board_id)
        .await?
        .ok_or(AppError::NotFound("board"))?;
    if request.urls.is_empty() {
        return Err(AppError::BadRequest("no addresses".to_string()));
    }
    if request.urls.len() > MAX_URLS {
        return Err(AppError::BadRequest(format!(
            "at most {MAX_URLS} addresses at once"
        )));
    }

    let loopback = state.config.fetch_loopback;
    let downloads = futures_util::future::join_all(
        request
            .urls
            .iter()
            .map(|url| download_media(state, url, loopback)),
    )
    .await;

    let mut seq = board.seq;
    let mut items = Vec::new();
    let mut failed = Vec::new();
    let (x, y) = (request.x.unwrap_or(0.0), request.y.unwrap_or(0.0));
    for (url, outcome) in request.urls.iter().zip(downloads) {
        let (filename, blob) = match outcome {
            Ok(download) => download,
            Err(reason) => {
                failed.push(FetchFailure {
                    url: url.clone(),
                    reason,
                });
                continue;
            }
        };
        #[allow(clippy::cast_precision_loss)]
        let step = CASCADE_STEP * items.len() as f64;
        let landing = Landing {
            x: x + step,
            y: y + step,
            ..Landing::default()
        };
        let (new_seq, item) =
            ingest_service::commit_file(state, board_id, Some(filename), &blob, &landing).await?;
        seq = new_seq;
        items.push(item);
    }
    if !items.is_empty() {
        state.jobs.notify();
    }
    Ok(FetchResponse { seq, items, failed })
}

/// Downloads one address into the blob store and keeps it only when it is
/// a picture, a video or a sound. `Err` is a reason for the person.
async fn download_media(
    state: &AppState,
    url: &str,
    loopback: bool,
) -> Result<(String, BlobRef), String> {
    let (filename, blob) = download(state, url, loopback).await?;
    let stored = state.blob_store.path(&blob.hash);
    let mime = ingest_service::refined_mime(&stored, &blob.mime, Some(&filename)).await;
    if !is_media(&mime) {
        return Err("that address isn't a picture".to_string());
    }
    Ok((filename, blob))
}

/// Downloads `url` into the blob store under the rules at the top of this
/// file: the file name it should go by, and the stored blob. `Err` is a
/// reason for the person. Shared with other server-side downloads (a
/// video's thumbnail), which check the type themselves.
pub(crate) async fn download(
    state: &AppState,
    url: &str,
    loopback: bool,
) -> Result<(String, BlobRef), String> {
    let url = checked_url(url, loopback)?;
    let response = client(loopback)
        .get(url.clone())
        .send()
        .await
        .map_err(|error| describe(&error))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("the site answered {status}"));
    }
    if let Some(kind) = header(&response, reqwest::header::CONTENT_TYPE)
        && kind.trim().to_ascii_lowercase().starts_with("text/")
    {
        return Err("that address is a page, not a picture".to_string());
    }
    if response
        .content_length()
        .is_some_and(|size| size > MAX_BYTES)
    {
        return Err(too_large());
    }
    let named = header(&response, reqwest::header::CONTENT_DISPOSITION)
        .and_then(|value| disposition_filename(&value));
    let final_url = response.url().clone();
    let reader = CappedReader::new(Box::pin(response.bytes_stream()), MAX_BYTES);
    let blob = state.blob_store.put(reader).await.map_err(|error| {
        if error.kind() == io::ErrorKind::FileTooLarge {
            too_large()
        } else {
            format!("the download stopped: {error}")
        }
    })?;
    if blob.byte_size == 0 {
        return Err("the site sent nothing".to_string());
    }
    let filename = named
        .or_else(|| url_filename(&final_url))
        .unwrap_or_else(|| "picture".to_string());
    Ok((with_extension(filename, &blob.mime), blob))
}

/// A small JSON answer from `url` (at most `max_bytes`), under the same
/// address rules as a download. `Err` is a reason.
pub(crate) async fn get_json(
    url: &str,
    loopback: bool,
    max_bytes: usize,
) -> Result<serde_json::Value, String> {
    let url = checked_url(url, loopback)?;
    let mut response = client(loopback)
        .get(url)
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|error| describe(&error))?;
    if !response.status().is_success() {
        return Err(format!("the site answered {}", response.status()));
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|error| describe(&error))? {
        body.extend_from_slice(&chunk);
        if body.len() > max_bytes {
            return Err("the site's answer was too long".to_string());
        }
    }
    serde_json::from_slice(&body).map_err(|_| "the site's answer wasn't JSON".to_string())
}

fn too_large() -> String {
    format!("larger than {} MB", MAX_BYTES / (1024 * 1024))
}

fn header(response: &reqwest::Response, name: reqwest::header::HeaderName) -> Option<String> {
    response
        .headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string)
}

/// A download failure in words, without the address (the toast has it).
fn describe(error: &reqwest::Error) -> String {
    if error.is_timeout() {
        "the site took too long".to_string()
    } else if error.is_redirect() {
        "the site redirected somewhere RefThing won't go".to_string()
    } else if error.is_connect() {
        "couldn't reach the site".to_string()
    } else {
        "the download failed".to_string()
    }
}

#[must_use]
pub fn is_media(mime: &str) -> bool {
    mime.starts_with("image/") || mime.starts_with("video/") || mime.starts_with("audio/")
}

/// Parses `url` and applies the address rules (scheme, credentials, an
/// address written in the URL). Names are checked as they resolve.
///
/// # Errors
/// A reason for the person.
pub fn checked_url(url: &str, loopback: bool) -> Result<Url, String> {
    let parsed = Url::parse(url.trim()).map_err(|_| "not a web address".to_string())?;
    check(&parsed, loopback)?;
    Ok(parsed)
}

fn check(url: &Url, loopback: bool) -> Result<(), String> {
    if !matches!(url.scheme(), "http" | "https") {
        return Err("only http and https addresses are fetched".to_string());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("addresses with a password aren't fetched".to_string());
    }
    let Some(host) = url.host_str().filter(|host| !host.is_empty()) else {
        return Err("not a web address".to_string());
    };
    // An address written in the URL (IPv6 in brackets) never reaches the
    // resolver, so it is checked here; a name is checked as it resolves.
    let literal = host
        .strip_prefix('[')
        .and_then(|inner| inner.strip_suffix(']'))
        .unwrap_or(host)
        .parse::<IpAddr>();
    if literal.is_ok_and(|ip| !allowed_ip(ip, loopback)) {
        return Err("that address is on this computer or its local link".to_string());
    }
    Ok(())
}

/// Whether a download may connect to `ip`: never this computer (unless the
/// harness allows loopback), "no address", link-local, multicast or
/// broadcast. Private networks are allowed — a picture on a NAS is a
/// picture — since the page dragged from could already load them itself.
#[must_use]
pub fn allowed_ip(ip: IpAddr, loopback: bool) -> bool {
    match ip {
        IpAddr::V4(v4) => allowed_v4(v4, loopback),
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => allowed_v4(v4, loopback),
            None => allowed_v6(v6, loopback),
        },
    }
}

fn allowed_v4(ip: Ipv4Addr, loopback: bool) -> bool {
    let [first, ..] = ip.octets();
    !(first == 0
        || (ip.is_loopback() && !loopback)
        || ip.is_link_local()
        || ip.is_multicast()
        || ip.is_broadcast())
}

fn allowed_v6(ip: Ipv6Addr, loopback: bool) -> bool {
    let first = ip.segments()[0];
    !(ip.is_unspecified()
        || (ip.is_loopback() && !loopback)
        || (first & 0xffc0) == 0xfe80
        || ip.is_multicast())
}

/// The one HTTP client for each loopback rule (connections are pooled).
fn client(loopback: bool) -> &'static reqwest::Client {
    static STRICT: OnceLock<reqwest::Client> = OnceLock::new();
    static LOOPBACK: OnceLock<reqwest::Client> = OnceLock::new();
    let cell = if loopback { &LOOPBACK } else { &STRICT };
    cell.get_or_init(|| build_client(loopback))
}

fn build_client(loopback: bool) -> reqwest::Client {
    let redirects = reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= MAX_REDIRECTS {
            attempt.error("too many redirects")
        } else if let Err(reason) = check(attempt.url(), loopback) {
            attempt.error(reason)
        } else {
            attempt.follow()
        }
    });
    reqwest::Client::builder()
        .dns_resolver(Arc::new(PublicOnly { loopback }))
        .redirect(redirects)
        .no_proxy()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(120))
        .user_agent(concat!(
            "Mozilla/5.0 (compatible; RefThing/",
            env!("CARGO_PKG_VERSION"),
            ")"
        ))
        .default_headers(
            [(
                reqwest::header::ACCEPT,
                reqwest::header::HeaderValue::from_static(
                    "image/avif,image/webp,image/apng,image/*,video/*,audio/*;q=0.9,*/*;q=0.5",
                ),
            )]
            .into_iter()
            .collect(),
        )
        .build()
        .unwrap_or_else(|error| {
            tracing::warn!(%error, "fetch client fell back to defaults");
            reqwest::Client::new()
        })
}

/// Resolves names with the system resolver and keeps only the addresses
/// [`allowed_ip`] allows, so the connection can only go to one of those.
struct PublicOnly {
    loopback: bool,
}

impl Resolve for PublicOnly {
    fn resolve(&self, name: Name) -> Resolving {
        let loopback = self.loopback;
        Box::pin(async move {
            let found = tokio::net::lookup_host((name.as_str(), 0)).await?;
            let allowed: Vec<SocketAddr> = found
                .filter(|address| allowed_ip(address.ip(), loopback))
                .collect();
            if allowed.is_empty() {
                return Err(Box::new(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "the name points at this computer or its local link",
                ))
                    as Box<dyn std::error::Error + Send + Sync>);
            }
            let addresses: Addrs = Box::new(allowed.into_iter());
            Ok(addresses)
        })
    }
}

/// A download's chunks as [`AsyncRead`], failing once more than `cap`
/// bytes have arrived (a missing or lying Content-Length can't overfill).
struct CappedReader<S> {
    stream: Pin<Box<S>>,
    chunk: Bytes,
    offset: usize,
    read: u64,
    cap: u64,
}

impl<S> CappedReader<S> {
    fn new(stream: Pin<Box<S>>, cap: u64) -> Self {
        Self {
            stream,
            chunk: Bytes::new(),
            offset: 0,
            read: 0,
            cap,
        }
    }
}

impl<S, E> AsyncRead for CappedReader<S>
where
    S: Stream<Item = Result<Bytes, E>>,
    E: std::error::Error + Send + Sync + 'static,
{
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        loop {
            if this.offset < this.chunk.len() {
                let take = (this.chunk.len() - this.offset).min(buf.remaining());
                buf.put_slice(&this.chunk[this.offset..this.offset + take]);
                this.offset += take;
                return Poll::Ready(Ok(()));
            }
            match this.stream.as_mut().poll_next(cx) {
                Poll::Ready(Some(Ok(chunk))) => {
                    this.read += chunk.len() as u64;
                    if this.read > this.cap {
                        return Poll::Ready(Err(io::Error::new(
                            io::ErrorKind::FileTooLarge,
                            "download too large",
                        )));
                    }
                    this.chunk = chunk;
                    this.offset = 0;
                }
                Poll::Ready(Some(Err(error))) => return Poll::Ready(Err(io::Error::other(error))),
                Poll::Ready(None) => return Poll::Ready(Ok(())),
                Poll::Pending => return Poll::Pending,
            }
        }
    }
}

/// The file name a `Content-Disposition` header gives (`filename*=` in
/// UTF-8 first, then `filename=`), made safe.
#[must_use]
pub fn disposition_filename(value: &str) -> Option<String> {
    let mut plain = None;
    for part in value.split(';').map(str::trim) {
        let Some((key, raw)) = part.split_once('=') else {
            continue;
        };
        let key = key.trim().to_ascii_lowercase();
        let raw = raw.trim();
        if key == "filename*" {
            let encoded = raw
                .split_once("''")
                .map_or(raw, |(_charset, encoded)| encoded);
            if let Some(name) = safe_filename(&percent_decode(encoded)) {
                return Some(name);
            }
        } else if key == "filename" {
            plain = safe_filename(raw.trim_matches('"'));
        }
    }
    plain
}

/// The last path segment of an address, decoded and made safe.
#[must_use]
pub fn url_filename(url: &Url) -> Option<String> {
    let last = url
        .path_segments()?
        .rev()
        .find(|segment| !segment.is_empty())?;
    safe_filename(&percent_decode(last))
}

/// A name that is only a name: no folders, no control characters, no
/// leading dots, at most 120 characters.
fn safe_filename(name: &str) -> Option<String> {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
    let cleaned: String = base
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .collect();
    let cleaned = cleaned.trim().trim_start_matches('.').trim();
    if cleaned.is_empty() {
        return None;
    }
    Some(cleaned.chars().take(120).collect())
}

/// `%xx` decoding (invalid escapes stay as written; the result is UTF-8,
/// lossily).
fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%'
            && index + 2 < bytes.len()
            && let (Some(high), Some(low)) = (hex(bytes[index + 1]), hex(bytes[index + 2]))
        {
            out.push(high * 16 + low);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// `name`, with the extension its type usually has when it has none (an
/// address like `/photo?id=3` names a file `photo`).
#[must_use]
pub fn with_extension(name: String, mime: &str) -> String {
    let has_extension = name
        .rsplit_once('.')
        .is_some_and(|(stem, ext)| !stem.is_empty() && (1..=5).contains(&ext.len()));
    if has_extension {
        return name;
    }
    let extension = match mime {
        "image/jpeg" => "jpg",
        "image/png" => "png",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/avif" => "avif",
        "image/bmp" => "bmp",
        "image/svg+xml" => "svg",
        "image/tiff" => "tif",
        "video/mp4" => "mp4",
        "video/webm" => "webm",
        "video/quicktime" => "mov",
        "audio/mpeg" => "mp3",
        "audio/ogg" => "ogg",
        "audio/x-wav" | "audio/wav" => "wav",
        _ => return name,
    };
    format!("{name}.{extension}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_public_addresses_are_allowed() {
        let blocked = [
            "127.0.0.1",
            "127.8.9.10",
            "0.0.0.0",
            "169.254.169.254",
            "224.0.0.1",
            "255.255.255.255",
            "::1",
            "::",
            "fe80::1",
            "ff02::1",
            "::ffff:127.0.0.1",
            "::ffff:169.254.169.254",
        ];
        for ip in blocked {
            assert!(
                !allowed_ip(ip.parse().unwrap(), false),
                "{ip} must be refused"
            );
        }
        let allowed = [
            "93.184.216.34",
            "192.168.1.20",
            "10.0.0.5",
            "2606:4700::1111",
        ];
        for ip in allowed {
            assert!(
                allowed_ip(ip.parse().unwrap(), false),
                "{ip} must be allowed"
            );
        }
        assert!(allowed_ip("127.0.0.1".parse().unwrap(), true));
        assert!(allowed_ip("::1".parse().unwrap(), true));
        assert!(!allowed_ip("169.254.169.254".parse().unwrap(), true));
    }

    #[test]
    fn addresses_are_checked_before_any_request() {
        assert!(checked_url("https://example.com/a.png", false).is_ok());
        assert!(checked_url("http://192.168.0.2:8080/a.png", false).is_ok());
        for refused in [
            "file:///C:/secret.png",
            "ftp://example.com/a.png",
            "javascript:alert(1)",
            "https://user:pw@example.com/a.png",
            "http://127.0.0.1:7171/api/boards",
            "http://[::1]/a.png",
            "http://169.254.169.254/latest/meta-data",
            "http://0.0.0.0/a.png",
            "not a url",
        ] {
            assert!(
                checked_url(refused, false).is_err(),
                "{refused} must be refused"
            );
        }
        assert!(checked_url("http://127.0.0.1:9000/a.png", true).is_ok());
    }

    #[test]
    fn file_names_come_from_the_header_or_the_address() {
        assert_eq!(
            disposition_filename("attachment; filename=\"cat.png\"").as_deref(),
            Some("cat.png")
        );
        assert_eq!(
            disposition_filename("inline; filename=x.jpg; filename*=UTF-8''%E7%8C%AB.jpg")
                .as_deref(),
            Some("猫.jpg")
        );
        assert_eq!(
            disposition_filename("attachment; filename=\"../../evil.png\"").as_deref(),
            Some("evil.png")
        );
        assert_eq!(disposition_filename("inline"), None);

        let url = Url::parse("https://example.com/img/My%20Photo.webp?w=200").unwrap();
        assert_eq!(url_filename(&url).as_deref(), Some("My Photo.webp"));
        let bare = Url::parse("https://example.com/").unwrap();
        assert_eq!(url_filename(&bare), None);
        let dotted = Url::parse("https://example.com/..%2F.htaccess").unwrap();
        assert_eq!(url_filename(&dotted).as_deref(), Some("htaccess"));
    }

    #[test]
    fn a_name_without_an_extension_takes_its_types() {
        assert_eq!(with_extension("photo".into(), "image/jpeg"), "photo.jpg");
        assert_eq!(
            with_extension("photo.png".into(), "image/jpeg"),
            "photo.png"
        );
        assert_eq!(
            with_extension("v1.2.3-build".into(), "image/png"),
            "v1.2.3-build.png"
        );
        assert_eq!(
            with_extension("clip".into(), "application/x-unknown"),
            "clip"
        );
        assert_eq!(percent_decode("a%2"), "a%2");
        assert_eq!(percent_decode("100%"), "100%");
    }
}

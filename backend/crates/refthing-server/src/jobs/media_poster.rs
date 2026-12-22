//! Poster job for video and audio items (plan Phase 11: poster mode).
//!
//! Video: ffmpeg renders one frame. Audio: `RefThing`'s own waveform tile
//! (`refthing_core::pipeline::waveform`), from the file decoded natively —
//! WAV, AIFF, CAF, FLAC, MP3, Ogg Vorbis and Opus, AAC/M4A, ALAC,
//! Matroska/WebM — or, for codecs with no native decoder (WMA, AC-3, AMR …),
//! from the samples ffmpeg decodes. Either still goes through the image pyramid into
//! the usual thumb/small/medium derivatives, so the canvas draws media
//! posters exactly like images. `full` keeps serving the original media
//! bytes for live playback.
//!
//! Best-effort: a file nothing can read (or a video without ffmpeg) gets no
//! derivatives, and the client draws a card poster instead.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use anyhow::Context as _;
use async_trait::async_trait;
use refthing_core::db::Pools;
use refthing_core::pipeline::generate_poster_pyramid;
use refthing_core::pipeline::waveform::{
    Envelope, EnvelopeBuilder, WAVEFORM_REV, decode_envelope, render_tile,
};
use refthing_core::storage::BlobStore;
use tokio::io::AsyncReadExt;
use uuid::Uuid;

use super::pyramid::{
    PyramidPayload, broadcast_ready, commit_ready, mark_failed, mark_pending, probe_dimensions,
};
use super::{Job, JobContext, JobHandler, JobQueue};
use crate::item_types::tool;

/// The longest ffmpeg may take to hand over a file's samples.
const FFMPEG_DECODE_LIMIT: Duration = Duration::from_secs(180);
/// ffmpeg's samples for a waveform: mono at a low rate (plenty for a
/// [`refthing_core::pipeline::waveform::BARS`]-bar envelope).
const FFMPEG_RATE: &str = "8000";

/// Video posters drawn at the size the video is shown at (rotation and
/// pixel shape; 0.5.0). Earlier ones (rev 0) used the stored frame, and
/// are drawn again at startup ([`refit_videos`]).
pub const VIDEO_POSTER_REV: i64 = 1;

pub struct MediaPosterJob;

#[async_trait]
impl JobHandler for MediaPosterJob {
    async fn run(&self, ctx: &JobContext, job: &Job) -> anyhow::Result<()> {
        let payload: PyramidPayload =
            serde_json::from_value(job.payload.clone()).context("invalid poster payload")?;
        let original = ctx.blob_store.path(&payload.blob_hash);
        let still = ctx
            .deriv_root
            .join(format!("{}.poster.png", payload.blob_hash));
        if let Some(parent) = still.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        let (rendered, rev) = if payload.mime.starts_with("video/") {
            // The frame at the size it is shown at: ffmpeg turns a rotated
            // clip itself, but keeps non-square pixels — scaled here, so the
            // poster has the item's proportions (a 4:3 frame of wide pixels
            // is a 16:9 picture).
            let shown = crate::item_types::probe_video_size(&original).await;
            let scale = shown.map(|(width, height)| format!("scale={width}:{height},setsar=1"));
            let mut output = vec!["-frames:v", "1"];
            if let Some(filter) = &scale {
                output.extend(["-vf", filter.as_str()]);
            }
            // A second in avoids black lead-in frames; very short clips fall
            // back to their first frame.
            let frame = render(&original, &still, &["-ss", "1"], &output).await
                || render(&original, &still, &[], &output).await;
            (frame, VIDEO_POSTER_REV)
        } else {
            (draw_waveform(&original, &still).await, WAVEFORM_REV)
        };
        if !rendered {
            tracing::info!(hash = %payload.blob_hash, "no media poster (unreadable file, or ffmpeg needed and missing)");
            return Ok(());
        }

        mark_pending(ctx, &payload.blob_hash).await?;
        let blob_hash = payload.blob_hash.clone();
        let deriv_root = ctx.deriv_root.clone();
        let source = still.clone();
        let result = ctx
            .resize_pool
            .run(move || {
                let dims = probe_dimensions(&source)?;
                let records = generate_poster_pyramid(&source, &blob_hash, &deriv_root)?;
                Ok::<_, refthing_core::pipeline::PipelineError>((dims, records))
            })
            .await;
        let _ = tokio::fs::remove_file(&still).await;
        match result {
            Ok((dims, records)) => {
                let levels = commit_ready(ctx, &payload, dims, &records, rev).await?;
                broadcast_ready(ctx, &payload, &levels, rev).await;
                Ok(())
            }
            Err(error) => {
                mark_failed(ctx, &payload.blob_hash).await;
                Err(anyhow::Error::new(error).context("media poster pyramid failed"))
            }
        }
    }
}

/// The waveform tile as a PNG at `output`: decoded natively, else from
/// ffmpeg's samples. True on success.
async fn draw_waveform(input: &Path, output: &Path) -> bool {
    let source = input.to_path_buf();
    let native = tokio::task::spawn_blocking(move || decode_envelope(&source, None)).await;
    let envelope = match native {
        Ok(Ok(envelope)) => envelope,
        Ok(Err(reason)) => {
            tracing::debug!(%reason, "no native decoder; asking ffmpeg");
            let Some(envelope) = ffmpeg_envelope(input).await else {
                return false;
            };
            envelope
        }
        Err(_) => return false,
    };
    let output = output.to_path_buf();
    tokio::task::spawn_blocking(move || render_tile(&envelope).save(&output).is_ok())
        .await
        .unwrap_or(false)
}

/// The envelope from ffmpeg's decoded samples (mono 32-bit float, streamed
/// — an hour of audio is never held whole); `None` without ffmpeg or when
/// it can't read the file.
async fn ffmpeg_envelope(input: &Path) -> Option<Envelope> {
    let mut child = tokio::process::Command::new(tool("ffmpeg"))
        .args(["-v", "error", "-nostdin", "-i"])
        .arg(input)
        .args([
            "-vn",
            "-ac",
            "1",
            "-ar",
            FFMPEG_RATE,
            "-f",
            "f32le",
            "pipe:1",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let mut builder = EnvelopeBuilder::new(None);
    let read = async {
        let mut chunk = vec![0u8; 64 * 1024];
        let mut pending: Vec<u8> = Vec::new();
        let mut samples: Vec<f32> = Vec::new();
        loop {
            let count = stdout.read(&mut chunk).await?;
            if count == 0 {
                break;
            }
            pending.extend_from_slice(&chunk[..count]);
            let whole = pending.len() / 4 * 4;
            samples.clear();
            samples.extend(
                pending[..whole]
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .map(|bytes| f32::from_le_bytes(*bytes)),
            );
            builder.push_interleaved(&samples, 1);
            pending.drain(..whole);
        }
        Ok::<_, std::io::Error>(())
    };
    tokio::time::timeout(FFMPEG_DECODE_LIMIT, read)
        .await
        .ok()?
        .ok()?;
    let status = child.wait().await.ok()?;
    if !status.success() {
        return None;
    }
    builder.finish()
}

/// Run ffmpeg to write one PNG still; true on success.
async fn render(
    input: &Path,
    output: &PathBuf,
    before_input: &[&str],
    after_input: &[&str],
) -> bool {
    let run = tokio::process::Command::new(tool("ffmpeg"))
        .args(["-v", "error", "-y"])
        .args(before_input)
        .arg("-i")
        .arg(input)
        .args(after_input)
        .arg(output)
        .kill_on_drop(true)
        .status();
    matches!(
        tokio::time::timeout(Duration::from_secs(60), run).await,
        Ok(Ok(status)) if status.success()
    ) && tokio::fs::metadata(output)
        .await
        .is_ok_and(|meta| meta.len() > 0)
}

/// Audio filed before it was recognized — a `.weba` / `.mka` / `.wma` taken
/// for a video by its container, a `.caf` or `.ac3` left a file card —
/// becomes an audio item, keeping its place and width at the waveform's
/// proportions. Runs at startup; returns how many items changed.
///
/// # Errors
/// Database failures.
pub async fn retype_audio(pools: &Pools, blob_store: &BlobStore) -> Result<u64, sqlx::Error> {
    let candidates: Vec<(String, String, Option<String>)> = sqlx::query_as(
        "SELECT DISTINCT b.hash, b.mime_type, b.original_filename \
         FROM items i JOIN blobs b ON b.hash = i.blob_id WHERE i.type IN ('file', 'video')",
    )
    .fetch_all(&pools.read)
    .await?;
    let mut changed = 0;
    for (hash, mime, filename) in candidates {
        let path = blob_store.path(&hash);
        let refined =
            crate::services::ingest_service::refined_mime(&path, &mime, filename.as_deref()).await;
        if !refined.starts_with("audio/") {
            continue;
        }
        let mut tx = pools.write.begin().await?;
        sqlx::query("UPDATE blobs SET mime_type = ? WHERE hash = ?")
            .bind(&refined)
            .bind(&hash)
            .execute(&mut *tx)
            .await?;
        let items = sqlx::query(
            "UPDATE items SET type = 'audio', height = width / 4.0 \
             WHERE blob_id = ? AND type IN ('file', 'video')",
        )
        .bind(&hash)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        changed += items.rows_affected();
    }
    Ok(changed)
}

/// Videos probed before rotation and pixel shape were read (before 0.5.0)
/// were sized to their STORED frame: a phone's portrait clip landed as a
/// landscape box, its poster stretched across it. For each video whose
/// poster predates [`VIDEO_POSTER_REV`] (and has no poster job waiting):
/// probe it again; when it is shown at another size, record that size and
/// reshape the items still at the old proportions (keeping each one's
/// centre and longest edge — an item resized on purpose is left alone);
/// then queue its poster again. Without ffprobe nothing changes. Runs at
/// startup; returns how many items were reshaped.
///
/// # Errors
/// Database failures.
pub async fn refit_videos(
    pools: &Pools,
    blob_store: &BlobStore,
    jobs: &JobQueue,
) -> Result<u64, sqlx::Error> {
    /// An item of the video, its blob hash and type, and its recorded size.
    type Outdated = (Uuid, String, String, Option<i64>, Option<i64>);
    let outdated: Vec<Outdated> = sqlx::query_as(
        "SELECT MIN(i.id), b.hash, b.mime_type, b.width, b.height \
         FROM items i JOIN blobs b ON b.hash = i.blob_id \
         WHERE i.type = 'video' \
           AND NOT EXISTS (SELECT 1 FROM blob_derivatives d WHERE d.blob_hash = b.hash \
                           AND d.level = 'thumb' AND d.status = 'ready' AND d.rev >= ?) \
           AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.kind = 'media_poster' \
                           AND j.status IN ('pending', 'running') \
                           AND json_extract(j.payload_json, '$.blob_hash') = b.hash) \
         GROUP BY b.hash",
    )
    .bind(VIDEO_POSTER_REV)
    .fetch_all(&pools.read)
    .await?;
    let mut reshaped = 0;
    let mut queued = false;
    for (item_id, hash, mime, old_width, old_height) in outdated {
        let path = blob_store.path(&hash);
        let Some((width, height)) = crate::item_types::probe_video_size(&path).await else {
            continue;
        };
        let (width, height) = (i64::from(width), i64::from(height));
        if (old_width, old_height) != (Some(width), Some(height)) {
            let mut tx = pools.write.begin().await?;
            sqlx::query("UPDATE blobs SET width = ?, height = ? WHERE hash = ?")
                .bind(width)
                .bind(height)
                .bind(&hash)
                .execute(&mut *tx)
                .await?;
            if let (Some(old_width), Some(old_height)) = (old_width, old_height)
                && old_width > 0
                && old_height > 0
            {
                #[allow(clippy::cast_precision_loss)]
                let (old_aspect, aspect) = (
                    old_width as f64 / old_height as f64,
                    width as f64 / height as f64,
                );
                let items: Vec<(Uuid, f64, f64, f64, f64)> = sqlx::query_as(
                    "SELECT id, x, y, width, height FROM items \
                     WHERE blob_id = ? AND type = 'video' AND width > 0 AND height > 0",
                )
                .bind(&hash)
                .fetch_all(&mut *tx)
                .await?;
                for (id, x, y, box_width, box_height) in items {
                    if ((box_width / box_height) / old_aspect - 1.0).abs() > 0.01 {
                        continue;
                    }
                    let (fit_width, fit_height) = refit(box_width, box_height, aspect);
                    sqlx::query(
                        "UPDATE items SET x = ?, y = ?, width = ?, height = ? WHERE id = ?",
                    )
                    .bind(x + (box_width - fit_width) / 2.0)
                    .bind(y + (box_height - fit_height) / 2.0)
                    .bind(fit_width)
                    .bind(fit_height)
                    .bind(id)
                    .execute(&mut *tx)
                    .await?;
                    reshaped += 1;
                }
            }
            tx.commit().await?;
        }
        let payload = serde_json::to_value(PyramidPayload {
            blob_hash: hash,
            mime,
            item_id,
        })
        .unwrap_or_default();
        jobs.enqueue("media_poster", payload).await?;
        queued = true;
    }
    if queued {
        jobs.notify();
    }
    Ok(reshaped)
}

/// Video items whose box is their picture's shape turned a quarter round,
/// set upright. A clip shown rotated (a phone's portrait video is stored as
/// a landscape frame) was placed at its stored frame before 0.5.0 read the
/// rotation; its poster, which ffmpeg draws upright, had already recorded
/// the file the right way round, so [`refit_videos`] — which reshapes a box
/// when the recorded size changes — saw nothing to change. The blob's
/// recorded size is how the picture is shown; a box of the inverse shape is
/// that mistake (a square picture has no wrong way round, and a box the user
/// turned a quarter round already shows it upright). Database only, so it
/// runs at startup before the boards are served. Returns how many it set.
///
/// # Errors
/// Database failures.
pub async fn upright_videos(pools: &Pools) -> Result<u64, sqlx::Error> {
    type Placed = (Uuid, f64, f64, f64, f64, f64, i64, i64);
    let placed: Vec<Placed> = sqlx::query_as(
        "SELECT i.id, i.x, i.y, i.width, i.height, i.rotation, b.width, b.height \
         FROM items i JOIN blobs b ON b.hash = i.blob_id \
         WHERE i.type = 'video' AND i.width > 0 AND i.height > 0 \
           AND b.width > 0 AND b.height > 0",
    )
    .fetch_all(&pools.read)
    .await?;
    let mut upright = 0;
    let mut tx = pools.write.begin().await?;
    for (id, x, y, width, height, rotation, picture_width, picture_height) in placed {
        #[allow(clippy::cast_precision_loss)]
        let aspect = picture_width as f64 / picture_height as f64;
        let Some((fit_width, fit_height)) = turned_upright(width, height, rotation, aspect) else {
            continue;
        };
        sqlx::query("UPDATE items SET x = ?, y = ?, width = ?, height = ? WHERE id = ?")
            .bind(x + (width - fit_width) / 2.0)
            .bind(y + (height - fit_height) / 2.0)
            .bind(fit_width)
            .bind(fit_height)
            .bind(id)
            .execute(&mut *tx)
            .await?;
        upright += 1;
    }
    tx.commit().await?;
    Ok(upright)
}

/// The box a video's `width` × `height` box should be when it is its
/// picture's shape (`aspect`, width / height) turned a quarter round — the
/// longest edge kept — or None when it isn't that mistake.
#[must_use]
pub fn turned_upright(width: f64, height: f64, rotation: f64, aspect: f64) -> Option<(f64, f64)> {
    if width <= 0.0 || height <= 0.0 || !aspect.is_finite() || aspect <= 0.0 {
        return None;
    }
    // A square picture has no wrong way round.
    if (aspect - 1.0).abs() < 0.02 {
        return None;
    }
    // Turned a quarter round by the user: it shows upright already.
    if (rotation.rem_euclid(180.0) - 90.0).abs() < 1.0 {
        return None;
    }
    // The box's shape is the picture's, turned: width / height ≈ 1 / aspect.
    if ((width / height) * aspect - 1.0).abs() > 0.01 {
        return None;
    }
    Some(refit(width, height, aspect))
}

/// A box of `width` × `height` at `aspect` (width / height) instead, its
/// longest edge kept.
#[must_use]
pub fn refit(width: f64, height: f64, aspect: f64) -> (f64, f64) {
    let long = width.max(height);
    if aspect >= 1.0 {
        (long, long / aspect)
    } else {
        (long * aspect, long)
    }
}

/// Audio whose poster is missing, or was drawn by an older waveform renderer
/// (ffmpeg's, before 0.3.2), gets a poster job — one per stored file, unless
/// one is already waiting. Runs at startup; returns how many were queued.
///
/// # Errors
/// Database failures.
pub async fn queue_waveforms(pools: &Pools, jobs: &JobQueue) -> Result<usize, sqlx::Error> {
    let outdated: Vec<(Uuid, String, String)> = sqlx::query_as(
        "SELECT MIN(i.id), b.hash, b.mime_type FROM items i JOIN blobs b ON b.hash = i.blob_id \
         WHERE i.type = 'audio' \
           AND NOT EXISTS (SELECT 1 FROM blob_derivatives d WHERE d.blob_hash = b.hash \
                           AND d.level = 'thumb' AND d.status = 'ready' AND d.rev >= ?) \
           AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.kind = 'media_poster' \
                           AND j.status IN ('pending', 'running') \
                           AND json_extract(j.payload_json, '$.blob_hash') = b.hash) \
         GROUP BY b.hash",
    )
    .bind(WAVEFORM_REV)
    .fetch_all(&pools.read)
    .await?;
    for (item_id, blob_hash, mime) in &outdated {
        let payload = serde_json::to_value(PyramidPayload {
            blob_hash: blob_hash.clone(),
            mime: mime.clone(),
            item_id: *item_id,
        })
        .unwrap_or_default();
        jobs.enqueue("media_poster", payload).await?;
    }
    if !outdated.is_empty() {
        jobs.notify();
    }
    Ok(outdated.len())
}

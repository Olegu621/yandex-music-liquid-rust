use crate::crypto::decrypt_yandex_encraw_in_place;
use crate::models::{AudioQuality, DownloadEvent, OfflineTrack, Track};
use crate::storage::AppStorage;
use crate::yandex_api::YandexMusicClient;
use chrono::Utc;
use futures_util::StreamExt;
use id3::frame::{Picture, PictureType};
use id3::{Tag, TagLike, Version};
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::broadcast;

/// Offline track downloader in pure Rust:
/// Downloads, decrypts AES-128-CTR (`encraw`), embeds ID3v2 tags + album art (for MP3),
/// and registers the track in the offline library.
pub async fn download_track_offline(
    api: Arc<YandexMusicClient>,
    storage: Arc<AppStorage>,
    events_tx: broadcast::Sender<DownloadEvent>,
    track: Track,
    quality: AudioQuality,
) -> Result<OfflineTrack, String> {
    let tid = track.id.clone();
    let title = track.title.clone();

    let emit = |status: &str, progress: f32, codec: Option<String>, error: Option<String>| {
        let _ = events_tx.send(DownloadEvent {
            track_id: tid.clone(),
            title: title.clone(),
            status: status.to_string(),
            progress,
            codec,
            error,
        });
    };

    emit("queued", 0.02, None, None);

    let token = storage.get_token().await;
    let resolved = api
        .resolve_stream(token.as_deref(), &tid, quality)
        .await
        .map_err(|e| {
            emit("error", 0.0, None, Some(e.to_string()));
            e.to_string()
        })?;

    let codec_low = resolved.codec.to_ascii_lowercase();
    let ext = if codec_low.contains("mp4") {
        "m4a"
    } else if codec_low.contains("flac") {
        "flac"
    } else if codec_low.contains("aac") {
        "aac"
    } else {
        "mp3"
    };

    emit("downloading", 0.08, Some(resolved.codec.clone()), None);

    let resp = api
        .http()
        .get(&resolved.url)
        .send()
        .await
        .map_err(|e| {
            emit("error", 0.0, Some(resolved.codec.clone()), Some(e.to_string()));
            e.to_string()
        })?;

    if !resp.status().is_success() {
        let msg = format!("Download HTTP {}", resp.status());
        emit("error", 0.0, Some(resolved.codec.clone()), Some(msg.clone()));
        return Err(msg);
    }

    let total_len = resp.content_length().unwrap_or(0);
    let mut data = Vec::with_capacity(total_len.min(64 * 1024 * 1024) as usize);
    let mut stream = resp.bytes_stream();
    let mut last_emit = 0.08f32;

    while let Some(chunk_res) = stream.next().await {
        let chunk = chunk_res.map_err(|e| {
            emit("error", last_emit, Some(resolved.codec.clone()), Some(e.to_string()));
            e.to_string()
        })?;
        data.extend_from_slice(&chunk);
        if total_len > 0 {
            let p = 0.08 + 0.72 * ((data.len() as f32) / (total_len as f32)).min(1.0);
            if p - last_emit >= 0.06 {
                last_emit = p;
                emit("downloading", p, Some(resolved.codec.clone()), None);
            }
        }
    }

    if let Some(hex_key) = &resolved.encryption_key_hex {
        emit("decrypting", 0.84, Some(resolved.codec.clone()), None);
        decrypt_yandex_encraw_in_place(&mut data, hex_key).map_err(|e| {
            emit("error", 0.84, Some(resolved.codec.clone()), Some(e.to_string()));
            e.to_string()
        })?;
    }

    let artists_str = if track.artists.is_empty() {
        "Unknown Artist".to_string()
    } else {
        track
            .artists
            .iter()
            .map(|a| a.name.as_str())
            .collect::<Vec<_>>()
            .join(", ")
    };

    let safe_name = sanitize_filename(&format!("{} - {}", artists_str, track.title));
    let out_path: PathBuf = storage.music_dir.join(format!("{}.{}", safe_name, ext));

    tokio::fs::write(&out_path, &data).await.map_err(|e| {
        emit("error", 0.90, Some(resolved.codec.clone()), Some(e.to_string()));
        e.to_string()
    })?;

    // Embed ID3v2 tags + cover artwork for MP3 files (pure Rust, zero ffmpeg required)
    if ext == "mp3" {
        emit("tagging", 0.93, Some(resolved.codec.clone()), None);
        let cover_bytes = if let Some(uri) = &track.cover_uri {
            let cover_url = format!("https://{}", uri.replace("%%", "600x600"));
            api.http()
                .get(&cover_url)
                .send()
                .await
                .ok()
                .and_then(|r| if r.status().is_success() { Some(r) } else { None })
                .map(|r| r.bytes())
        } else {
            None
        };
        let cover_data = match cover_bytes {
            Some(fut) => fut.await.ok().map(|b| b.to_vec()),
            None => None,
        };
        let path_clone = out_path.clone();
        let track_clone = track.clone();
        let artists_clone = artists_str.clone();
        let _ = tokio::task::spawn_blocking(move || {
            let mut tag = Tag::read_from_path(&path_clone).unwrap_or_else(|_| Tag::new());
            tag.set_title(&track_clone.title);
            tag.set_artist(&artists_clone);
            if let Some(alb) = track_clone.albums.first() {
                tag.set_album(&alb.title);
                if let Some(y) = alb.year {
                    tag.set_year(y);
                }
                if let Some(g) = &alb.genre {
                    tag.set_genre(g);
                }
            }
            if let Some(img) = cover_data {
                tag.add_frame(Picture {
                    mime_type: "image/jpeg".to_string(),
                    picture_type: PictureType::CoverFront,
                    description: "Cover".to_string(),
                    data: img,
                });
            }
            let _ = tag.write_to_path(&path_clone, Version::Id3v23);
        })
        .await;
    }

    let size_bytes = std::fs::metadata(&out_path)
        .map(|m| m.len())
        .unwrap_or(data.len() as u64);

    let mut saved_track = track;
    saved_track.offline = true;

    let offline = OfflineTrack {
        track: saved_track,
        file_path: out_path.to_string_lossy().to_string(),
        codec: resolved.codec.clone(),
        bitrate_kbps: resolved.bitrate_kbps,
        size_bytes,
        downloaded_at: Utc::now().timestamp(),
    };

    storage.upsert_offline_track(offline.clone()).await;
    emit("done", 1.0, Some(resolved.codec), None);
    Ok(offline)
}

fn sanitize_filename(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\n' | '\r' => '_',
            _ => c,
        })
        .collect();
    cleaned.trim().chars().take(120).collect()
}

use crate::crypto::{sign_yandex_file_info, sign_yandex_legacy_download, sign_yandex_lyrics};
use crate::models::{
    AccountInfo, Album, AlbumDetail, Artist, ArtistDetail, AudioQuality, LyricLine,
    LyricsResponse, Playlist, ResolvedStream, SearchResults, Track, VibeBatch,
};
use chrono::Utc;
use reqwest::{header, Client};
use serde_json::Value;
use std::collections::HashSet;
use std::time::Duration;
use thiserror::Error;

const API_BASE: &str = "https://api.music.yandex.net";
const CLIENT_HEADER: &str = "YandexMusicDesktopAppWindows/5.86.0";

#[derive(Debug, Error)]
pub enum ApiError {
    #[error("Network error: {0}")]
    Http(#[from] reqwest::Error),
    #[error("API status {0}: {1}")]
    Status(u16, String),
    #[error("Parse error: {0}")]
    Parse(String),
    #[error("Authentication required")]
    AuthRequired,
}

pub struct YandexMusicClient {
    http: Client,
}

impl YandexMusicClient {
    pub fn new() -> Self {
        let http = Client::builder()
            .timeout(Duration::from_secs(20))
            .connect_timeout(Duration::from_secs(10))
            .user_agent("Yandex-Music-API")
            .build()
            .expect("Failed to construct reqwest client");
        Self { http }
    }

    pub fn http(&self) -> &Client {
        &self.http
    }

    fn build_headers(&self, token: Option<&str>) -> header::HeaderMap {
        let mut h = header::HeaderMap::new();
        h.insert("X-Yandex-Music-Client", CLIENT_HEADER.parse().unwrap());
        h.insert("X-Yandex-Music-Frontend", "new".parse().unwrap());
        h.insert("X-Yandex-Music-Without-Invocation-Info", "1".parse().unwrap());
        h.insert("Accept-Language", "ru".parse().unwrap());
        if let Some(tok) = token {
            if !tok.is_empty() {
                if let Ok(val) = format!("OAuth {}", tok).parse() {
                    h.insert(header::AUTHORIZATION, val);
                }
            }
        }
        h
    }

    async fn get_json(&self, path: &str, token: Option<&str>) -> Result<Value, ApiError> {
        let url = if path.starts_with("http") {
            path.to_string()
        } else {
            format!("{}{}", API_BASE, path)
        };
        let resp = self
            .http
            .get(&url)
            .headers(self.build_headers(token))
            .send()
            .await?;
        let status = resp.status();
        let text = resp.text().await?;
        if !status.is_success() {
            return Err(ApiError::Status(
                status.as_u16(),
                text.chars().take(200).collect(),
            ));
        }
        let val: Value =
            serde_json::from_str(&text).map_err(|e| ApiError::Parse(e.to_string()))?;
        Ok(unwrap_result(val))
    }

    async fn post_form(
        &self,
        path: &str,
        form: &[(&str, &str)],
        token: Option<&str>,
    ) -> Result<Value, ApiError> {
        let url = format!("{}{}", API_BASE, path);
        let resp = self
            .http
            .post(&url)
            .headers(self.build_headers(token))
            .form(form)
            .send()
            .await?;
        let status = resp.status();
        let text = resp.text().await?;
        if !status.is_success() {
            return Err(ApiError::Status(
                status.as_u16(),
                text.chars().take(200).collect(),
            ));
        }
        let val: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        Ok(unwrap_result(val))
    }

    async fn post_json(
        &self,
        path: &str,
        body: &Value,
        token: Option<&str>,
    ) -> Result<Value, ApiError> {
        let url = format!("{}{}", API_BASE, path);
        let resp = self
            .http
            .post(&url)
            .headers(self.build_headers(token))
            .json(body)
            .send()
            .await?;
        let status = resp.status();
        let text = resp.text().await?;
        if !status.is_success() {
            return Err(ApiError::Status(
                status.as_u16(),
                text.chars().take(200).collect(),
            ));
        }
        let val: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        Ok(unwrap_result(val))
    }

    pub async fn account_info(&self, token: Option<&str>) -> AccountInfo {
        let Some(tok) = token else {
            return AccountInfo::default();
        };
        if tok.is_empty() {
            return AccountInfo::default();
        }
        // Try /account/status first (richest metadata including Plus status & avatar)
        if let Ok(val) = self.get_json("/account/status", Some(tok)).await {
            let acc = val.get("account").unwrap_or(&val);
            let uid = acc.get("uid").and_then(|v| v.as_u64());
            if uid.is_some() {
                let login = acc.get("login").and_then(|v| v.as_str()).map(String::from);
                let display_name = acc
                    .get("displayName")
                    .or_else(|| acc.get("fullName"))
                    .or_else(|| acc.get("login"))
                    .and_then(|v| v.as_str())
                    .map(String::from);
                let email = val
                    .get("defaultEmail")
                    .and_then(|v| v.as_str())
                    .map(String::from);
                let has_plus = val
                    .pointer("/plus/hasPlus")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let avatar_url = acc
                    .get("uid")
                    .and_then(|v| v.as_u64())
                    .map(|_| "https://avatars.mds.yandex.net/get-yapic/0/0-0/islands-200".to_string());
                return AccountInfo {
                    authenticated: true,
                    uid,
                    login,
                    display_name,
                    email,
                    has_plus,
                    avatar_url,
                };
            }
        }
        // Fallback /account/about
        if let Ok(val) = self.get_json("/account/about", Some(tok)).await {
            if let Some(uid) = val.get("uid").and_then(|v| v.as_u64()) {
                return AccountInfo {
                    authenticated: true,
                    uid: Some(uid),
                    login: val.get("login").and_then(|v| v.as_str()).map(String::from),
                    display_name: val
                        .get("publicName")
                        .or_else(|| val.get("login"))
                        .and_then(|v| v.as_str())
                        .map(String::from),
                    email: None,
                    has_plus: val
                        .pointer("/hasOptions")
                        .and_then(|v| v.as_array())
                        .map(|arr| !arr.is_empty())
                        .unwrap_or(false),
                    avatar_url: None,
                };
            }
        }
        AccountInfo::default()
    }

    pub async fn get_chart(
        &self,
        token: Option<&str>,
        liked_ids: &HashSet<String>,
        offline_ids: &HashSet<String>,
    ) -> Result<(String, Vec<Track>), ApiError> {
        let val = self.get_json("/landing3/chart", token).await?;
        let chart = val.get("chart").unwrap_or(&val);
        let title = chart
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("Чарт Яндекс Музыки")
            .to_string();
        let mut tracks = Vec::new();
        if let Some(arr) = chart.get("tracks").and_then(|v| v.as_array()) {
            for (idx, item) in arr.iter().take(50).enumerate() {
                let tr_val = item.get("track").unwrap_or(item);
                if let Some(mut tr) = parse_track(tr_val) {
                    tr.chart_position = item
                        .pointer("/chart/position")
                        .and_then(|v| v.as_u64())
                        .map(|n| n as u32)
                        .or(Some((idx + 1) as u32));
                    tr.chart_progress = item
                        .pointer("/chart/progress")
                        .and_then(|v| v.as_str())
                        .map(String::from);
                    tr.liked = liked_ids.contains(&tr.id);
                    tr.offline = offline_ids.contains(&tr.id);
                    tracks.push(tr);
                }
            }
        }
        Ok((title, tracks))
    }

    pub async fn get_new_releases(&self, token: Option<&str>) -> Result<Vec<Album>, ApiError> {
        let val = self.get_json("/landing3/new-releases", token).await?;
        let ids: Vec<String> = val
            .get("newReleases")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .take(18)
                    .filter_map(|v| value_as_id(v))
                    .collect()
            })
            .unwrap_or_default();
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let joined = ids.join(",");
        let albums_val = self
            .post_form("/albums", &[("album-ids", joined.as_str())], token)
            .await?;
        let mut out = Vec::new();
        if let Some(arr) = albums_val.as_array() {
            for a in arr {
                if let Some(alb) = parse_album(a) {
                    out.push(alb);
                }
            }
        }
        Ok(out)
    }

    pub async fn get_personal_playlists(
        &self,
        token: Option<&str>,
    ) -> Result<Vec<Playlist>, ApiError> {
        let Some(tok) = token else {
            return Ok(Vec::new());
        };
        let val = self
            .get_json("/landing3?blocks=personalplaylists", Some(tok))
            .await?;
        let mut playlists = Vec::new();
        if let Some(blocks) = val.get("blocks").and_then(|v| v.as_array()) {
            for block in blocks {
                if let Some(entities) = block.get("entities").and_then(|v| v.as_array()) {
                    for ent in entities {
                        let data = ent.get("data").and_then(|d| d.get("data")).unwrap_or(ent);
                        if let Some(pl) = parse_playlist(data) {
                            if !pl.title.is_empty() {
                                playlists.push(pl);
                            }
                        }
                    }
                }
            }
        }
        Ok(playlists)
    }

    pub async fn get_my_vibe(
        &self,
        token: Option<&str>,
        mood: &str,
        energy: &str,
        diversity: &str,
        queue_last_id: Option<&str>,
        liked_ids: &HashSet<String>,
        offline_ids: &HashSet<String>,
    ) -> Result<VibeBatch, ApiError> {
        if let Some(tok) = token {
            // Apply optional wave tuning settings if non-default
            if mood != "all" || energy != "all" || diversity != "default" {
                let mut body = serde_json::Map::new();
                if mood != "all" && !mood.is_empty() {
                    body.insert("moodEnergy".to_string(), Value::String(mood.to_string()));
                } else if energy != "all" && !energy.is_empty() {
                    body.insert("moodEnergy".to_string(), Value::String(energy.to_string()));
                }
                if diversity != "default" && !diversity.is_empty() {
                    body.insert("diversity".to_string(), Value::String(diversity.to_string()));
                }
                if !body.is_empty() {
                    let _ = self
                        .post_json(
                            "/rotor/station/user:onyourwave/settings2",
                            &Value::Object(body),
                            Some(tok),
                        )
                        .await;
                }
            }

            let path = match queue_last_id {
                Some(q) if !q.is_empty() => format!(
                    "/rotor/station/user:onyourwave/tracks?settings2=true&queue={}",
                    urlencoding::encode(q)
                ),
                _ => "/rotor/station/user:onyourwave/tracks?settings2=true".to_string(),
            };
            if let Ok(val) = self.get_json(&path, Some(tok)).await {
                let batch_id = val
                    .get("batchId")
                    .and_then(|v| v.as_str())
                    .map(String::from);
                let mut tracks = Vec::new();
                if let Some(seq) = val.get("sequence").and_then(|v| v.as_array()) {
                    for item in seq {
                        let tr_val = item.get("track").unwrap_or(item);
                        if let Some(mut tr) = parse_track(tr_val) {
                            tr.liked = liked_ids.contains(&tr.id);
                            tr.offline = offline_ids.contains(&tr.id);
                            tracks.push(tr);
                        }
                    }
                }
                if !tracks.is_empty() {
                    return Ok(VibeBatch { batch_id, tracks });
                }
            }
        }

        // Guest fallback: energetic selection from live Yandex chart
        let (_, mut chart_tracks) = self.get_chart(token, liked_ids, offline_ids).await?;
        let offset = (Utc::now().timestamp() as usize) % chart_tracks.len().max(1);
        chart_tracks.rotate_left(offset);
        chart_tracks.truncate(15);
        Ok(VibeBatch {
            batch_id: None,
            tracks: chart_tracks,
        })
    }

    pub async fn send_vibe_feedback(
        &self,
        token: Option<&str>,
        batch_id: Option<&str>,
        feedback_type: &str,
        track_id: Option<&str>,
        played_seconds: f64,
    ) -> Result<(), ApiError> {
        let Some(tok) = token else {
            return Ok(());
        };
        let path = match batch_id {
            Some(b) if !b.is_empty() => format!(
                "/rotor/station/user:onyourwave/feedback?batch-id={}",
                urlencoding::encode(b)
            ),
            _ => "/rotor/station/user:onyourwave/feedback".to_string(),
        };
        let mut body = serde_json::json!({
            "type": feedback_type,
            "timestamp": Utc::now().to_rfc3339(),
        });
        if let Some(tid) = track_id {
            body["trackId"] = Value::String(tid.to_string());
        }
        if played_seconds > 0.0 {
            body["totalPlayedSeconds"] = serde_json::json!(played_seconds);
        }
        let _ = self.post_json(&path, &body, Some(tok)).await;
        Ok(())
    }

    pub async fn search(
        &self,
        token: Option<&str>,
        query: &str,
        page: u32,
        liked_ids: &HashSet<String>,
        offline_ids: &HashSet<String>,
    ) -> Result<SearchResults, ApiError> {
        let path = format!(
            "/search?type=all&text={}&page={}",
            urlencoding::encode(query),
            page
        );
        let val = self.get_json(&path, token).await?;

        let mut tracks = Vec::new();
        if let Some(arr) = val.pointer("/tracks/results").and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(mut tr) = parse_track(item) {
                    tr.liked = liked_ids.contains(&tr.id);
                    tr.offline = offline_ids.contains(&tr.id);
                    tracks.push(tr);
                }
            }
        }

        let mut albums = Vec::new();
        if let Some(arr) = val.pointer("/albums/results").and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(alb) = parse_album(item) {
                    albums.push(alb);
                }
            }
        }

        let mut artists = Vec::new();
        if let Some(arr) = val.pointer("/artists/results").and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(art) = parse_artist(item) {
                    artists.push(art);
                }
            }
        }

        let mut playlists = Vec::new();
        if let Some(arr) = val.pointer("/playlists/results").and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(pl) = parse_playlist(item) {
                    playlists.push(pl);
                }
            }
        }

        Ok(SearchResults {
            query: query.to_string(),
            tracks,
            albums,
            artists,
            playlists,
        })
    }

    pub async fn get_album(
        &self,
        token: Option<&str>,
        album_id: &str,
        liked_ids: &HashSet<String>,
        offline_ids: &HashSet<String>,
    ) -> Result<AlbumDetail, ApiError> {
        let path = format!("/albums/{}/with-tracks", album_id);
        let val = self.get_json(&path, token).await?;
        let album = parse_album(&val).unwrap_or_default();
        let mut tracks = Vec::new();
        if let Some(volumes) = val.get("volumes").and_then(|v| v.as_array()) {
            for vol in volumes {
                if let Some(arr) = vol.as_array() {
                    for item in arr {
                        if let Some(mut tr) = parse_track(item) {
                            if tr.cover_uri.is_none() {
                                tr.cover_uri = album.cover_uri.clone();
                            }
                            tr.liked = liked_ids.contains(&tr.id);
                            tr.offline = offline_ids.contains(&tr.id);
                            tracks.push(tr);
                        }
                    }
                }
            }
        }
        Ok(AlbumDetail { album, tracks })
    }

    pub async fn get_artist(
        &self,
        token: Option<&str>,
        artist_id: &str,
        liked_ids: &HashSet<String>,
        offline_ids: &HashSet<String>,
    ) -> Result<ArtistDetail, ApiError> {
        let path = format!("/artists/{}/brief-info", artist_id);
        let val = self.get_json(&path, token).await?;
        let artist = val
            .get("artist")
            .and_then(parse_artist)
            .unwrap_or_default();

        let mut popular_tracks = Vec::new();
        if let Some(arr) = val.get("popularTracks").and_then(|v| v.as_array()) {
            for item in arr {
                if let Some(mut tr) = parse_track(item) {
                    tr.liked = liked_ids.contains(&tr.id);
                    tr.offline = offline_ids.contains(&tr.id);
                    popular_tracks.push(tr);
                }
            }
        }

        let mut albums = Vec::new();
        if let Some(arr) = val.get("albums").and_then(|v| v.as_array()) {
            for item in arr.iter().take(24) {
                if let Some(alb) = parse_album(item) {
                    albums.push(alb);
                }
            }
        }

        let mut similar_artists = Vec::new();
        if let Some(arr) = val.get("similarArtists").and_then(|v| v.as_array()) {
            for item in arr.iter().take(12) {
                if let Some(art) = parse_artist(item) {
                    similar_artists.push(art);
                }
            }
        }

        Ok(ArtistDetail {
            artist,
            popular_tracks,
            albums,
            similar_artists,
        })
    }

    pub async fn get_user_liked_track_ids(
        &self,
        token: &str,
        uid: u64,
    ) -> Result<Vec<String>, ApiError> {
        let path = format!("/users/{}/likes/tracks", uid);
        let val = self.get_json(&path, Some(token)).await?;
        let lib = val.get("library").unwrap_or(&val);
        let ids: Vec<String> = lib
            .get("tracks")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| item.get("id").and_then(value_as_id))
                    .collect()
            })
            .unwrap_or_default();
        Ok(ids)
    }

    pub async fn get_tracks_by_ids(
        &self,
        token: Option<&str>,
        ids: &[String],
        liked_ids: &HashSet<String>,
        offline_ids: &HashSet<String>,
    ) -> Result<Vec<Track>, ApiError> {
        let mut out = Vec::new();
        for chunk in ids.chunks(60) {
            let joined = chunk.join(",");
            let val = self
                .post_form("/tracks", &[("track-ids", joined.as_str())], token)
                .await?;
            if let Some(arr) = val.as_array() {
                for item in arr {
                    if let Some(mut tr) = parse_track(item) {
                        tr.liked = liked_ids.contains(&tr.id);
                        tr.offline = offline_ids.contains(&tr.id);
                        out.push(tr);
                    }
                }
            }
        }
        Ok(out)
    }

    pub async fn get_user_playlists(
        &self,
        token: &str,
        uid: u64,
    ) -> Result<Vec<Playlist>, ApiError> {
        let path = format!("/users/{}/playlists/list", uid);
        let val = self.get_json(&path, Some(token)).await?;
        let mut out = Vec::new();
        if let Some(arr) = val.as_array() {
            for item in arr {
                if let Some(pl) = parse_playlist(item) {
                    out.push(pl);
                }
            }
        }
        Ok(out)
    }

    pub async fn get_playlist(
        &self,
        token: Option<&str>,
        uid: &str,
        kind: &str,
        liked_ids: &HashSet<String>,
        offline_ids: &HashSet<String>,
    ) -> Result<Playlist, ApiError> {
        let path = format!("/users/{}/playlists/{}", uid, kind);
        let val = self.get_json(&path, token).await?;
        let mut pl = parse_playlist(&val).unwrap_or_default();
        let mut tracks = Vec::new();
        if let Some(arr) = val.get("tracks").and_then(|v| v.as_array()) {
            for item in arr {
                let tr_val = item.get("track").unwrap_or(item);
                if let Some(mut tr) = parse_track(tr_val) {
                    tr.liked = liked_ids.contains(&tr.id);
                    tr.offline = offline_ids.contains(&tr.id);
                    tracks.push(tr);
                }
            }
        }
        pl.tracks = tracks;
        Ok(pl)
    }

    pub async fn like_track(&self, token: &str, uid: u64, track_id: &str) -> Result<(), ApiError> {
        let path = format!("/users/{}/likes/tracks/add-multiple", uid);
        let _ = self
            .post_form(&path, &[("track-ids", track_id)], Some(token))
            .await?;
        Ok(())
    }

    pub async fn unlike_track(
        &self,
        token: &str,
        uid: u64,
        track_id: &str,
    ) -> Result<(), ApiError> {
        let path = format!("/users/{}/likes/tracks/remove", uid);
        let _ = self
            .post_form(&path, &[("track-ids", track_id)], Some(token))
            .await?;
        Ok(())
    }

    /// Resolves audio stream URL & optional AES-128-CTR decryption key.
    /// 1) Authenticated: tries `/get-file-info` (supports lossless FLAC, high AAC/MP3 via `encraw`).
    /// 2) Fallback / Guest: uses `/tracks/{id}/download-info` XML + MD5 signing.
    pub async fn resolve_stream(
        &self,
        token: Option<&str>,
        track_id: &str,
        quality: AudioQuality,
    ) -> Result<ResolvedStream, ApiError> {
        if let Some(tok) = token {
            if !tok.is_empty() {
                if let Ok(stream) = self.resolve_file_info_encraw(tok, track_id, quality).await {
                    return Ok(stream);
                }
            }
        }
        self.resolve_legacy_download_info(token, track_id, quality)
            .await
    }

    async fn resolve_file_info_encraw(
        &self,
        token: &str,
        track_id: &str,
        quality: AudioQuality,
    ) -> Result<ResolvedStream, ApiError> {
        let ts = Utc::now().timestamp();
        let codecs = ["flac", "aac", "he-aac", "mp3", "flac-mp4", "aac-mp4", "he-aac-mp4"];
        let transports = "encraw";
        let q = quality.as_api_str();

        let sign = sign_yandex_file_info(ts, track_id, q, &codecs, transports)
            .map_err(|e| ApiError::Parse(e.to_string()))?;

        let path = format!(
            "/get-file-info?ts={}&trackId={}&quality={}&codecs={}&transports={}&sign={}",
            ts,
            urlencoding::encode(track_id),
            q,
            urlencoding::encode(&codecs.join(",")),
            transports,
            urlencoding::encode(&sign)
        );

        let val = self.get_json(&path, Some(token)).await?;
        let info = val.get("downloadInfo").unwrap_or(&val);
        let url = info
            .get("url")
            .and_then(|v| v.as_str())
            .ok_or_else(|| ApiError::Parse("Missing downloadInfo.url".into()))?
            .to_string();
        let codec = info
            .get("codec")
            .and_then(|v| v.as_str())
            .unwrap_or("mp3")
            .to_string();
        let bitrate = info
            .get("bitrate")
            .and_then(|v| v.as_u64())
            .unwrap_or(if codec.contains("flac") { 1000 } else { 320 }) as u32;
        let key = info.get("key").and_then(|v| v.as_str()).map(String::from);

        Ok(ResolvedStream {
            url,
            codec,
            bitrate_kbps: bitrate,
            encryption_key_hex: key,
            is_preview: false,
        })
    }

    async fn resolve_legacy_download_info(
        &self,
        token: Option<&str>,
        track_id: &str,
        quality: AudioQuality,
    ) -> Result<ResolvedStream, ApiError> {
        let path = format!("/tracks/{}/download-info", track_id);
        let val = self.get_json(&path, token).await?;
        let items = val
            .as_array()
            .ok_or_else(|| ApiError::Parse("download-info not an array".into()))?;
        if items.is_empty() {
            return Err(ApiError::Parse("No download-info entries available".into()));
        }

        // Choose best matching codec/bitrate entry
        let best = items
            .iter()
            .max_by_key(|item| {
                let bitrate = item
                    .get("bitrateInKbps")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0);
                let is_mp3 = item
                    .get("codec")
                    .and_then(|v| v.as_str())
                    .map(|c| c == "mp3")
                    .unwrap_or(false);
                let preview = item
                    .get("preview")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let target = match quality {
                    AudioQuality::Lq => 128u64,
                    AudioQuality::Nq => 192u64,
                    AudioQuality::Lossless => 320u64,
                };
                let full_bonus = if preview { 0 } else { 10_000 };
                let mp3_bonus = if is_mp3 { 500 } else { 0 };
                let dist = bitrate.abs_diff(target);
                full_bonus + mp3_bonus + (1000u64.saturating_sub(dist))
            })
            .unwrap();

        let dl_info_url = best
            .get("downloadInfoUrl")
            .and_then(|v| v.as_str())
            .ok_or_else(|| ApiError::Parse("Missing downloadInfoUrl".into()))?;
        let codec = best
            .get("codec")
            .and_then(|v| v.as_str())
            .unwrap_or("mp3")
            .to_string();
        let bitrate = best
            .get("bitrateInKbps")
            .and_then(|v| v.as_u64())
            .unwrap_or(192) as u32;
        let is_preview = best
            .get("preview")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let xml_resp = self
            .http
            .get(dl_info_url)
            .headers(self.build_headers(token))
            .send()
            .await?;
        let xml = xml_resp.text().await?;

        let host = extract_xml_tag(&xml, "host")
            .ok_or_else(|| ApiError::Parse("Missing <host> in download XML".into()))?;
        let xml_path = extract_xml_tag(&xml, "path")
            .ok_or_else(|| ApiError::Parse("Missing <path> in download XML".into()))?;
        let ts = extract_xml_tag(&xml, "ts")
            .ok_or_else(|| ApiError::Parse("Missing <ts> in download XML".into()))?;
        let s = extract_xml_tag(&xml, "s")
            .ok_or_else(|| ApiError::Parse("Missing <s> in download XML".into()))?;

        let sign = sign_yandex_legacy_download(&xml_path, &s);
        let direct_url = format!("https://{}/get-{}/{}/{}{}", host, codec, sign, ts, xml_path);

        Ok(ResolvedStream {
            url: direct_url,
            codec,
            bitrate_kbps: bitrate,
            encryption_key_hex: None,
            is_preview,
        })
    }

    pub async fn fetch_yandex_lyrics(
        &self,
        token: Option<&str>,
        track_id: &str,
    ) -> Result<LyricsResponse, ApiError> {
        let Some(tok) = token else {
            return Err(ApiError::AuthRequired);
        };
        let ts = Utc::now().timestamp();
        let sign = sign_yandex_lyrics(track_id, ts).map_err(|e| ApiError::Parse(e.to_string()))?;
        let path = format!(
            "/tracks/{}/lyrics?format=LRC&timeStamp={}&sign={}",
            track_id,
            ts,
            urlencoding::encode(&sign)
        );
        let val = self.get_json(&path, Some(tok)).await?;
        let dl_url = val
            .get("downloadUrl")
            .and_then(|v| v.as_str())
            .ok_or_else(|| ApiError::Parse("No downloadUrl for lyrics".into()))?;

        let raw_text = self.http.get(dl_url).send().await?.text().await?;
        let lines = parse_lrc(&raw_text);
        if !lines.is_empty() {
            Ok(LyricsResponse {
                synced: true,
                source: "Yandex Music LRC".to_string(),
                lines,
                plain: Some(raw_text),
            })
        } else {
            Ok(LyricsResponse {
                synced: false,
                source: "Yandex Music".to_string(),
                lines: Vec::new(),
                plain: Some(raw_text),
            })
        }
    }
}

pub fn parse_lrc(lrc: &str) -> Vec<LyricLine> {
    let mut out = Vec::new();
    for raw_line in lrc.lines() {
        let line = raw_line.trim();
        if !line.starts_with('[') {
            continue;
        }
        let Some(end_bracket) = line.find(']') else {
            continue;
        };
        let ts_str = &line[1..end_bracket];
        let text = line[end_bracket + 1..].trim();
        if let Some(ms) = parse_lrc_timestamp(ts_str) {
            out.push(LyricLine {
                time_ms: ms,
                text: text.to_string(),
            });
        }
    }
    out.sort_by_key(|l| l.time_ms);
    out
}

fn parse_lrc_timestamp(ts: &str) -> Option<u64> {
    let mut parts = ts.split(':');
    let mins: u64 = parts.next()?.trim().parse().ok()?;
    let sec_part = parts.next()?.trim();
    let mut sec_split = sec_part.split('.');
    let secs: u64 = sec_split.next()?.parse().ok()?;
    let frac_str = sec_split.next().unwrap_or("0");
    let ms: u64 = match frac_str.len() {
        0 => 0,
        1 => frac_str.parse::<u64>().ok()? * 100,
        2 => frac_str.parse::<u64>().ok()? * 10,
        _ => frac_str[..3].parse::<u64>().ok()?,
    };
    Some(mins * 60_000 + secs * 1_000 + ms)
}

fn unwrap_result(val: Value) -> Value {
    if let Some(res) = val.get("result") {
        res.clone()
    } else {
        val
    }
}

fn extract_xml_tag(xml: &str, tag: &str) -> Option<String> {
    let open = format!("<{}>", tag);
    let close = format!("</{}>", tag);
    let start = xml.find(&open)? + open.len();
    let end = xml[start..].find(&close)? + start;
    Some(xml[start..end].trim().to_string())
}

fn value_as_id(v: &Value) -> Option<String> {
    if let Some(s) = v.as_str() {
        Some(s.to_string())
    } else if let Some(n) = v.as_u64() {
        Some(n.to_string())
    } else if let Some(n) = v.as_i64() {
        Some(n.to_string())
    } else {
        None
    }
}

pub fn parse_artist(v: &Value) -> Option<Artist> {
    let id = v.get("id").and_then(value_as_id).unwrap_or_default();
    let name = v.get("name").and_then(|x| x.as_str())?.to_string();
    let cover_uri = v
        .pointer("/cover/uri")
        .or_else(|| v.get("coverUri"))
        .and_then(|x| x.as_str())
        .map(String::from);
    let genres = v
        .get("genres")
        .and_then(|x| x.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|g| g.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    Some(Artist {
        id,
        name,
        cover_uri,
        genres,
    })
}

pub fn parse_album(v: &Value) -> Option<Album> {
    let id = v.get("id").and_then(value_as_id)?;
    let title = v
        .get("title")
        .and_then(|x| x.as_str())
        .unwrap_or("Без названия")
        .to_string();
    let year = v.get("year").and_then(|x| x.as_i64()).map(|n| n as i32);
    let genre = v.get("genre").and_then(|x| x.as_str()).map(String::from);
    let cover_uri = v
        .get("coverUri")
        .or_else(|| v.pointer("/cover/uri"))
        .or_else(|| v.get("ogImage"))
        .and_then(|x| x.as_str())
        .map(String::from);
    let track_count = v
        .get("trackCount")
        .and_then(|x| x.as_u64())
        .map(|n| n as u32);
    let artists = v
        .get("artists")
        .and_then(|x| x.as_array())
        .map(|arr| arr.iter().filter_map(parse_artist).collect())
        .unwrap_or_default();
    let version = v.get("version").and_then(|x| x.as_str()).map(String::from);
    Some(Album {
        id,
        title,
        year,
        genre,
        cover_uri,
        track_count,
        artists,
        version,
    })
}

pub fn parse_track(v: &Value) -> Option<Track> {
    let id = v.get("id").and_then(value_as_id)?;
    let title = v
        .get("title")
        .and_then(|x| x.as_str())
        .unwrap_or("Unknown Track")
        .to_string();
    let version = v.get("version").and_then(|x| x.as_str()).map(String::from);
    let duration_ms = v.get("durationMs").and_then(|x| x.as_u64()).unwrap_or(0);
    let artists: Vec<Artist> = v
        .get("artists")
        .and_then(|x| x.as_array())
        .map(|arr| arr.iter().filter_map(parse_artist).collect())
        .unwrap_or_default();
    let albums: Vec<Album> = v
        .get("albums")
        .and_then(|x| x.as_array())
        .map(|arr| arr.iter().filter_map(parse_album).collect())
        .unwrap_or_default();
    let cover_uri = v
        .get("coverUri")
        .and_then(|x| x.as_str())
        .map(String::from)
        .or_else(|| albums.first().and_then(|a| a.cover_uri.clone()));
    let available = v.get("available").and_then(|x| x.as_bool()).unwrap_or(true);
    let explicit = v
        .get("contentWarning")
        .and_then(|x| x.as_str())
        .map(|s| s == "explicit")
        .unwrap_or(false)
        || v
            .get("disclaimers")
            .and_then(|x| x.as_array())
            .map(|a| a.iter().any(|d| d.as_str() == Some("explicit")))
            .unwrap_or(false);

    Some(Track {
        id,
        title,
        version,
        duration_ms,
        cover_uri,
        artists,
        albums,
        available,
        explicit,
        liked: false,
        offline: false,
        chart_position: None,
        chart_progress: None,
    })
}

pub fn parse_playlist(v: &Value) -> Option<Playlist> {
    let uid = v
        .get("uid")
        .or_else(|| v.pointer("/owner/uid"))
        .and_then(value_as_id)
        .unwrap_or_default();
    let kind = v.get("kind").and_then(value_as_id).unwrap_or_default();
    let title = v
        .get("title")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    if title.is_empty() && kind.is_empty() {
        return None;
    }
    let description = v
        .get("description")
        .and_then(|x| x.as_str())
        .map(String::from);
    let track_count = v
        .get("trackCount")
        .and_then(|x| x.as_u64())
        .unwrap_or(0) as u32;
    let cover_uri = v
        .pointer("/cover/uri")
        .or_else(|| v.pointer("/cover/itemsUri/0"))
        .or_else(|| v.get("ogImage"))
        .and_then(|x| x.as_str())
        .map(String::from);
    let owner_name = v
        .pointer("/owner/name")
        .or_else(|| v.pointer("/owner/login"))
        .and_then(|x| x.as_str())
        .map(String::from);
    let playlist_uuid = v
        .get("playlistUuid")
        .and_then(|x| x.as_str())
        .map(String::from);
    Some(Playlist {
        uid,
        kind,
        playlist_uuid,
        title,
        description,
        track_count,
        cover_uri,
        owner_name,
        tracks: Vec::new(),
    })
}

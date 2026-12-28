use crate::crypto::decrypt_yandex_encraw_in_place;
use crate::downloader::download_track_offline;
use crate::models::{
    AccountInfo, AppSettings, AudioQuality, CollectionData, ColorPalette, DownloadEvent, HomeFeed,
    LyricsResponse, StreamMetaResponse, Track,
};
use crate::musixmatch::fetch_musixmatch_lyrics;
use crate::palette::{extract_palette_from_bytes, PaletteCache};
use crate::storage::{normalize_oauth_token, AppStorage};
use crate::ui_assets;
use crate::yandex_api::{
    DevicePollResult, YandexMusicClient, OAUTH_AUTHORIZE_URL, OAUTH_DESKTOP_CLIENT_ID,
    OAUTH_REDIRECT_PREFIX,
};
use axum::body::Body;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::{broadcast, Mutex, RwLock};
use tower_http::cors::{Any, CorsLayer};

#[derive(Clone)]
pub struct CachedStreamMeta {
    pub file_path: PathBuf,
    pub codec: String,
    pub bitrate_kbps: u32,
    pub is_preview: bool,
}

pub struct AppState {
    pub api: Arc<YandexMusicClient>,
    pub storage: Arc<AppStorage>,
    pub palettes: Arc<PaletteCache>,
    pub events_tx: broadcast::Sender<DownloadEvent>,
    pub liked_ids: RwLock<HashSet<String>>,
    pub cached_account: RwLock<AccountInfo>,
    pub stream_cache: RwLock<HashMap<String, CachedStreamMeta>>,
    pub stream_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

impl AppState {
    pub fn new(data_dir: PathBuf, music_dir: PathBuf) -> Arc<Self> {
        let (events_tx, _) = broadcast::channel(128);
        let storage = Arc::new(AppStorage::new(data_dir, music_dir));
        let initial_acc = storage
            .get_cached_account_blocking();
        Arc::new(Self {
            api: Arc::new(YandexMusicClient::new()),
            storage,
            palettes: Arc::new(PaletteCache::new()),
            events_tx,
            liked_ids: RwLock::new(HashSet::new()),
            cached_account: RwLock::new(initial_acc),
            stream_cache: RwLock::new(HashMap::new()),
            stream_locks: Mutex::new(HashMap::new()),
        })
    }

    pub async fn invalidate_stream_cache(&self) {
        self.stream_cache.write().await.clear();
        let _ = self.storage.clear_stream_cache().await;
    }

    pub async fn authenticate_with_token(
        &self,
        raw_token: &str,
    ) -> Result<AccountInfo, (StatusCode, String)> {
        let clean = normalize_oauth_token(raw_token);
        if clean.is_empty() {
            return Err((
                StatusCode::BAD_REQUEST,
                "Пустой OAuth-токен Яндекса".to_string(),
            ));
        }
        // Validate candidate token BEFORE replacing any working stored credentials (OpenStation contract)
        match self.api.verify_account(&clean).await {
            Ok(acc) => {
                self.storage.set_auth(Some(clean.clone()), Some(acc.clone())).await;
                *self.cached_account.write().await = acc.clone();
                self.invalidate_stream_cache().await;
                if let Some(uid) = acc.uid {
                    if let Ok(ids) = self.api.get_user_liked_track_ids(&clean, uid).await {
                        *self.liked_ids.write().await = ids.into_iter().collect();
                    }
                }
                Ok(acc)
            }
            Err(e) if e.is_auth_rejected() => Err((
                StatusCode::UNAUTHORIZED,
                "Яндекс не принял OAuth-токен входа".to_string(),
            )),
            Err(e) => Err((
                StatusCode::BAD_GATEWAY,
                format!("Ошибка проверки аккаунта: {}", e),
            )),
        }
    }

    pub async fn refresh_account_and_likes(&self) -> AccountInfo {
        let Some(tok) = self.storage.get_token().await else {
            let def = AccountInfo::default();
            *self.cached_account.write().await = def.clone();
            self.liked_ids.write().await.clear();
            return def;
        };

        match self.api.verify_account(&tok).await {
            Ok(acc) => {
                self.storage.set_auth(Some(tok.clone()), Some(acc.clone())).await;
                *self.cached_account.write().await = acc.clone();
                if let Some(uid) = acc.uid {
                    if let Ok(ids) = self.api.get_user_liked_track_ids(&tok, uid).await {
                        *self.liked_ids.write().await = ids.into_iter().collect();
                    }
                }
                acc
            }
            Err(e) if e.is_auth_rejected() => {
                // Token explicitly rejected by Yandex: mark unauthenticated without wiping offline data
                let def = AccountInfo::default();
                *self.cached_account.write().await = def.clone();
                self.liked_ids.write().await.clear();
                def
            }
            Err(_) => {
                // Transient network / offline startup: preserve cached account info (OpenStation policy)
                let cached = self.storage.get_cached_account().await;
                if cached.authenticated {
                    *self.cached_account.write().await = cached.clone();
                    cached
                } else {
                    self.cached_account.read().await.clone()
                }
            }
        }
    }

    async fn maybe_restore_clean_covers(&self, tracks: &mut [Track]) {
        let acc = self.cached_account.read().await.clone();
        if acc.authenticated && !acc.has_plus && !tracks.is_empty() {
            self.api.restore_clean_covers(tracks).await;
        }
    }

    async fn offline_id_set(&self) -> HashSet<String> {
        self.storage
            .get_offline_tracks()
            .await
            .into_iter()
            .map(|o| o.track.id)
            .collect()
    }

    async fn effective_quality(&self) -> AudioQuality {
        let s = self.storage.get_settings().await;
        if s.auto_best_quality {
            AudioQuality::Lossless
        } else {
            s.quality
        }
    }

    async fn ensure_stream_cached(&self, track_id: &str) -> Result<CachedStreamMeta, String> {
        // 1. Offline track already saved?
        if let Some(off) = self.storage.find_offline_track(track_id).await {
            return Ok(CachedStreamMeta {
                file_path: PathBuf::from(off.file_path),
                codec: off.codec,
                bitrate_kbps: off.bitrate_kbps,
                is_preview: false,
            });
        }

        // 2. Already in stream cache?
        if let Some(meta) = self.stream_cache.read().await.get(track_id).cloned() {
            if meta.file_path.exists() {
                return Ok(meta);
            }
        }

        // Per-track lock to avoid duplicate concurrent downloads when MediaPlayer probes Range headers
        let track_lock = {
            let mut locks = self.stream_locks.lock().await;
            locks
                .entry(track_id.to_string())
                .or_insert_with(|| Arc::new(Mutex::new(())))
                .clone()
        };
        let _guard = track_lock.lock().await;

        // Double-check after acquiring lock
        if let Some(meta) = self.stream_cache.read().await.get(track_id).cloned() {
            if meta.file_path.exists() {
                return Ok(meta);
            }
        }

        let token = self.storage.get_token().await;
        let quality = self.effective_quality().await;
        let resolved = self
            .api
            .resolve_stream(token.as_deref(), track_id, quality)
            .await
            .map_err(|e| e.to_string())?;

        let resp = self
            .api
            .http()
            .get(&resolved.url)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            return Err(format!("Upstream stream HTTP {}", resp.status()));
        }

        let mut bytes = resp.bytes().await.map_err(|e| e.to_string())?.to_vec();
        if let Some(hex_key) = &resolved.encryption_key_hex {
            decrypt_yandex_encraw_in_place(&mut bytes, hex_key).map_err(|e| e.to_string())?;
        }

        let ext = codec_to_ext(&resolved.codec);
        let safe_tid: String = track_id
            .chars()
            .filter(|c| c.is_alphanumeric() || *c == '_' || *c == '-')
            .collect();
        let file_path = self
            .storage
            .stream_cache_dir
            .join(format!("{}.{}", safe_tid, ext));
        let tmp_path = file_path.with_extension(format!("{}.tmp", ext));
        tokio::fs::write(&tmp_path, &bytes)
            .await
            .map_err(|e| e.to_string())?;
        tokio::fs::rename(&tmp_path, &file_path)
            .await
            .map_err(|e| e.to_string())?;

        let meta = CachedStreamMeta {
            file_path,
            codec: resolved.codec,
            bitrate_kbps: resolved.bitrate_kbps,
            is_preview: resolved.is_preview,
        };

        // Keep cache bounded to ~25 recent tracks
        {
            let mut map = self.stream_cache.write().await;
            if map.len() >= 25 {
                if let Some((old_k, old_v)) = map.iter().next().map(|(k, v)| (k.clone(), v.clone()))
                {
                    let _ = std::fs::remove_file(&old_v.file_path);
                    map.remove(&old_k);
                }
            }
            map.insert(track_id.to_string(), meta.clone());
        }

        Ok(meta)
    }
}

pub fn build_router(state: Arc<AppState>) -> Router {
    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods(Any)
        .allow_headers(Any);

    Router::new()
        // Embedded Liquid Glass UI assets
        .route("/", get(serve_index))
        .route("/styles.css", get(serve_css))
        .route("/shader.js", get(serve_shader_js))
        .route("/app.js", get(serve_app_js))
        // Health & Bootstrap
        .route("/api/health", get(api_health))
        .route("/api/bootstrap", get(api_bootstrap))
        // Auth (OpenStation + YandexMusicMod-XLam: Desktop Passport OAuth, Device Code OAuth, Token)
        .route("/api/auth/config", get(api_auth_config))
        .route("/api/auth/device/start", post(api_device_auth_start))
        .route("/api/auth/device/poll", post(api_device_auth_poll))
        .route("/api/auth/token", post(api_set_token))
        .route("/api/auth/logout", post(api_logout))
        .route("/api/auth/export", get(api_export_token))
        // Music discovery & browsing
        .route("/api/home", get(api_home))
        .route("/api/vibe", get(api_vibe))
        .route("/api/vibe/feedback", post(api_vibe_feedback))
        .route("/api/search", get(api_search))
        .route("/api/collection", get(api_collection))
        .route("/api/album/:id", get(api_album))
        .route("/api/artist/:id", get(api_artist))
        .route("/api/playlist/:uid/:kind", get(api_playlist))
        // Likes
        .route("/api/likes/:id", post(api_like_track))
        .route("/api/likes/:id", delete(api_unlike_track))
        // Lyrics & Dynamic Color Palette
        .route("/api/lyrics", get(api_lyrics))
        .route("/api/palette", get(api_palette))
        // Settings & Cache
        .route("/api/settings", get(api_get_settings))
        .route("/api/settings", put(api_put_settings))
        .route("/api/cache/clear", post(api_clear_cache))
        // Offline Downloads
        .route("/api/downloads", get(api_get_downloads))
        .route("/api/downloads/track", post(api_download_track))
        .route("/api/downloads/batch", post(api_download_batch))
        .route("/api/downloads/:id", delete(api_delete_download))
        // Streaming audio & Cover cache
        .route("/api/stream-meta/:id", get(api_stream_meta))
        .route("/stream/:id", get(serve_stream))
        .route("/cover/:size/*uri", get(serve_cover))
        // WebSocket live events
        .route("/ws", get(ws_handler))
        .layer(cors)
        .with_state(state)
}

async fn serve_index() -> impl IntoResponse {
    (
        [(header::CACHE_CONTROL, "no-cache")],
        Html(ui_assets::INDEX_HTML),
    )
}

async fn serve_css() -> impl IntoResponse {
    (
        [
            (header::CONTENT_TYPE, "text/css; charset=utf-8"),
            (header::CACHE_CONTROL, "no-cache"),
        ],
        ui_assets::STYLES_CSS,
    )
}

async fn serve_shader_js() -> impl IntoResponse {
    (
        [
            (header::CONTENT_TYPE, "application/javascript; charset=utf-8"),
            (header::CACHE_CONTROL, "no-cache"),
        ],
        ui_assets::SHADER_JS,
    )
}

async fn serve_app_js() -> impl IntoResponse {
    (
        [
            (header::CONTENT_TYPE, "application/javascript; charset=utf-8"),
            (header::CACHE_CONTROL, "no-cache"),
        ],
        ui_assets::APP_JS,
    )
}

async fn api_health() -> impl IntoResponse {
    Json(json!({ "ok": true, "engine": "ym-liquid-rust", "version": env!("CARGO_PKG_VERSION") }))
}

async fn api_bootstrap(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let account = state.refresh_account_and_likes().await;
    let settings = state.storage.get_settings().await;
    let search_history = state.storage.get_search_history().await;
    let offline_tracks = state.storage.get_offline_tracks().await;
    let liked_ids: Vec<String> = state.liked_ids.read().await.iter().cloned().collect();

    Json(json!({
        "account": account,
        "settings": settings,
        "searchHistory": search_history,
        "offlineTracks": offline_tracks,
        "likedIds": liked_ids,
        "engine": {
            "name": "Яндекс Музыка · Rust Engine",
            "author": "Olegu621",
            "authorUrl": "https://github.com/Olegu621",
            "version": env!("CARGO_PKG_VERSION"),
            "rust": true,
        }
    }))
}

async fn api_auth_config() -> impl IntoResponse {
    Json(json!({
        "desktopClientId": OAUTH_DESKTOP_CLIENT_ID,
        "redirectPrefix": OAUTH_REDIRECT_PREFIX,
        "authorizeUrl": OAUTH_AUTHORIZE_URL,
    }))
}

async fn api_device_auth_start(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    match state.api.request_device_code().await {
        Ok(sess) => (
            StatusCode::OK,
            Json(json!({
                "ok": true,
                "device_code": sess.device_code,
                "user_code": sess.user_code,
                "verification_url": sess.verification_url,
                "interval": sess.interval,
                "expires_in": sess.expires_in,
            })),
        ),
        Err((status, reason, msg)) => (
            StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY),
            Json(json!({
                "ok": false,
                "reason": reason,
                "error": msg,
            })),
        ),
    }
}

#[derive(Deserialize)]
struct DevicePollPayload {
    device_code: String,
}

async fn api_device_auth_poll(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<DevicePollPayload>,
) -> impl IntoResponse {
    match state.api.poll_device_token(&payload.device_code).await {
        DevicePollResult::Pending => (
            StatusCode::OK,
            Json(json!({ "ok": true, "status": "pending", "error": "authorization_pending" })),
        ),
        DevicePollResult::SlowDown => (
            StatusCode::OK,
            Json(json!({ "ok": true, "status": "pending", "error": "slow_down" })),
        ),
        DevicePollResult::Denied(msg) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "reason": "denied", "error": msg })),
        ),
        DevicePollResult::Expired(msg) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "reason": "expired", "error": msg })),
        ),
        DevicePollResult::Error {
            reason,
            status,
            message,
        } => (
            StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY),
            Json(json!({ "ok": false, "reason": reason, "error": message })),
        ),
        DevicePollResult::Authorized(access_token) => {
            match state.authenticate_with_token(&access_token).await {
                Ok(account) => (
                    StatusCode::OK,
                    Json(json!({
                        "ok": true,
                        "status": "authorized",
                        "account": account,
                    })),
                ),
                Err((status, msg)) => (
                    status,
                    Json(json!({ "ok": false, "reason": "account_check", "error": msg })),
                ),
            }
        }
    }
}

#[derive(Deserialize)]
struct TokenPayload {
    token: String,
}

async fn api_set_token(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<TokenPayload>,
) -> impl IntoResponse {
    match state.authenticate_with_token(&payload.token).await {
        Ok(account) => (
            StatusCode::OK,
            Json(json!({ "ok": true, "account": account })),
        ),
        Err((status, msg)) => (status, Json(json!({ "ok": false, "error": msg }))),
    }
}

async fn api_logout(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    state.storage.set_auth(None, None).await;
    *state.cached_account.write().await = AccountInfo::default();
    state.liked_ids.write().await.clear();
    state.invalidate_stream_cache().await;
    Json(json!({ "ok": true }))
}

async fn api_export_token(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let token = state.storage.get_token().await;
    Json(json!({ "token": token }))
}

async fn api_home(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let token = state.storage.get_token().await;
    let liked = state.liked_ids.read().await.clone();
    let offline = state.offline_id_set().await;
    let settings = state.storage.get_settings().await;

    let (chart_res, releases_res, playlists_res, vibe_res) = tokio::join!(
        state.api.get_chart(token.as_deref(), &liked, &offline),
        state.api.get_new_releases(token.as_deref()),
        state.api.get_personal_playlists(token.as_deref()),
        state.api.get_my_vibe(
            token.as_deref(),
            &settings.vibe_mood,
            &settings.vibe_energy,
            &settings.vibe_diversity,
            None,
            None,
            &liked,
            &offline
        )
    );

    let (chart_title, mut chart_tracks) =
        chart_res.unwrap_or_else(|_| ("Чарт".to_string(), vec![]));
    let new_releases = releases_res.unwrap_or_default();
    let personal_playlists = playlists_res.unwrap_or_default();
    let (mut vibe_tracks, vibe_session_id, vibe_batch_id, vibe_promo_ban) = match vibe_res {
        Ok(b) => (b.tracks, b.session_id, b.batch_id, b.promo_ban),
        Err(_) => (vec![], None, None, false),
    };

    state.maybe_restore_clean_covers(&mut chart_tracks).await;
    state.maybe_restore_clean_covers(&mut vibe_tracks).await;

    Json(HomeFeed {
        chart_title,
        chart_tracks,
        new_releases,
        personal_playlists,
        vibe_tracks,
        vibe_session_id,
        vibe_batch_id,
        vibe_promo_ban,
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VibeQuery {
    mood: Option<String>,
    energy: Option<String>,
    diversity: Option<String>,
    session_id: Option<String>,
    last: Option<String>,
}

async fn api_vibe(
    State(state): State<Arc<AppState>>,
    Query(q): Query<VibeQuery>,
) -> impl IntoResponse {
    let token = state.storage.get_token().await;
    let liked = state.liked_ids.read().await.clone();
    let offline = state.offline_id_set().await;
    let settings = state.storage.get_settings().await;

    let mood = q.mood.unwrap_or(settings.vibe_mood);
    let energy = q.energy.unwrap_or(settings.vibe_energy);
    let diversity = q.diversity.unwrap_or(settings.vibe_diversity);

    match state
        .api
        .get_my_vibe(
            token.as_deref(),
            &mood,
            &energy,
            &diversity,
            q.session_id.as_deref(),
            q.last.as_deref(),
            &liked,
            &offline,
        )
        .await
    {
        Ok(mut batch) => {
            state.maybe_restore_clean_covers(&mut batch.tracks).await;
            (StatusCode::OK, Json(json!(batch)))
        }
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": e.to_string(), "tracks": [] })),
        ),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VibeFeedbackReq {
    session_id: Option<String>,
    batch_id: Option<String>,
    feedback_type: String,
    track_id: Option<String>,
    played_seconds: Option<f64>,
}

async fn api_vibe_feedback(
    State(state): State<Arc<AppState>>,
    Json(req): Json<VibeFeedbackReq>,
) -> impl IntoResponse {
    let token = state.storage.get_token().await;
    let _ = state
        .api
        .send_vibe_feedback(
            token.as_deref(),
            req.session_id.as_deref(),
            req.batch_id.as_deref(),
            &req.feedback_type,
            req.track_id.as_deref(),
            req.played_seconds.unwrap_or(0.0),
        )
        .await;
    Json(json!({ "ok": true }))
}

#[derive(Deserialize)]
struct SearchQuery {
    q: String,
    page: Option<u32>,
}

async fn api_search(
    State(state): State<Arc<AppState>>,
    Query(q): Query<SearchQuery>,
) -> impl IntoResponse {
    let text = q.q.trim();
    if text.is_empty() {
        return (
            StatusCode::OK,
            Json(json!({ "query": "", "tracks": [], "albums": [], "artists": [], "playlists": [] })),
        );
    }
    state.storage.push_search_history(text).await;
    let token = state.storage.get_token().await;
    let liked = state.liked_ids.read().await.clone();
    let offline = state.offline_id_set().await;

    match state
        .api
        .search(token.as_deref(), text, q.page.unwrap_or(0), &liked, &offline)
        .await
    {
        Ok(mut res) => {
            state.maybe_restore_clean_covers(&mut res.tracks).await;
            (StatusCode::OK, Json(json!(res)))
        }
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": e.to_string() })),
        ),
    }
}

async fn api_collection(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let token = state.storage.get_token().await;
    let mut acc = state.cached_account.read().await.clone();
    if token.is_some() && acc.uid.is_none() {
        acc = state.refresh_account_and_likes().await;
    }
    let offline_tracks = state.storage.get_offline_tracks().await;
    let offline_set: HashSet<String> = offline_tracks.iter().map(|o| o.track.id.clone()).collect();

    let mut liked_tracks = Vec::new();
    let mut playlists = Vec::new();

    if let (Some(tok), Some(uid)) = (token.as_deref(), acc.uid) {
        let (likes_res, pl_res) = tokio::join!(
            state.api.get_user_liked_track_ids(tok, uid),
            state.api.get_user_playlists(tok, uid)
        );
        if let Ok(ids) = likes_res {
            let liked_set: HashSet<String> = ids.iter().cloned().collect();
            *state.liked_ids.write().await = liked_set.clone();
            let top_ids: Vec<String> = ids.into_iter().take(250).collect();
            if !top_ids.is_empty() {
                if let Ok(tracks) = state
                    .api
                    .get_tracks_by_ids(Some(tok), &top_ids, &liked_set, &offline_set)
                    .await
                {
                    liked_tracks = tracks;
                }
            }
        }
        if liked_tracks.is_empty() {
            if let Ok(fallback) = state
                .api
                .get_user_liked_tracks_playlist_fallback(tok, uid, 150, &offline_set)
                .await
            {
                if !fallback.is_empty() {
                    let liked_set: HashSet<String> =
                        fallback.iter().map(|t| t.id.clone()).collect();
                    *state.liked_ids.write().await = liked_set;
                    liked_tracks = fallback;
                }
            }
        }
        if let Ok(pls) = pl_res {
            playlists = pls;
        }
    }

    state.maybe_restore_clean_covers(&mut liked_tracks).await;

    Json(CollectionData {
        liked_tracks,
        playlists,
        offline_tracks,
    })
}

async fn api_album(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let token = state.storage.get_token().await;
    let liked = state.liked_ids.read().await.clone();
    let offline = state.offline_id_set().await;
    match state
        .api
        .get_album(token.as_deref(), &id, &liked, &offline)
        .await
    {
        Ok(mut detail) => {
            state.maybe_restore_clean_covers(&mut detail.tracks).await;
            (StatusCode::OK, Json(json!(detail)))
        }
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": e.to_string() })),
        ),
    }
}

async fn api_artist(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let token = state.storage.get_token().await;
    let liked = state.liked_ids.read().await.clone();
    let offline = state.offline_id_set().await;
    match state
        .api
        .get_artist(token.as_deref(), &id, &liked, &offline)
        .await
    {
        Ok(mut detail) => {
            state
                .maybe_restore_clean_covers(&mut detail.popular_tracks)
                .await;
            (StatusCode::OK, Json(json!(detail)))
        }
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": e.to_string() })),
        ),
    }
}

async fn api_playlist(
    State(state): State<Arc<AppState>>,
    Path((uid, kind)): Path<(String, String)>,
) -> impl IntoResponse {
    let token = state.storage.get_token().await;
    let liked = state.liked_ids.read().await.clone();
    let offline = state.offline_id_set().await;
    match state
        .api
        .get_playlist(token.as_deref(), &uid, &kind, &liked, &offline)
        .await
    {
        Ok(mut pl) => {
            state.maybe_restore_clean_covers(&mut pl.tracks).await;
            (StatusCode::OK, Json(json!(pl)))
        }
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": e.to_string() })),
        ),
    }
}

async fn api_like_track(
    State(state): State<Arc<AppState>>,
    Path(track_id): Path<String>,
) -> impl IntoResponse {
    let token = state.storage.get_token().await;
    let uid = state.cached_account.read().await.uid;
    state.liked_ids.write().await.insert(track_id.clone());
    if let (Some(tok), Some(u)) = (token.as_deref(), uid) {
        if let Err(e) = state.api.like_track(tok, u, &track_id).await {
            return (
                StatusCode::BAD_GATEWAY,
                Json(json!({ "ok": false, "error": e.to_string() })),
            );
        }
    }
    (StatusCode::OK, Json(json!({ "ok": true, "liked": true })))
}

async fn api_unlike_track(
    State(state): State<Arc<AppState>>,
    Path(track_id): Path<String>,
) -> impl IntoResponse {
    let token = state.storage.get_token().await;
    let uid = state.cached_account.read().await.uid;
    state.liked_ids.write().await.remove(&track_id);
    if let (Some(tok), Some(u)) = (token.as_deref(), uid) {
        if let Err(e) = state.api.unlike_track(tok, u, &track_id).await {
            return (
                StatusCode::BAD_GATEWAY,
                Json(json!({ "ok": false, "error": e.to_string() })),
            );
        }
    }
    (StatusCode::OK, Json(json!({ "ok": true, "liked": false })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LyricsQuery {
    track_id: String,
    title: Option<String>,
    artist: Option<String>,
    duration: Option<u64>,
}

async fn api_lyrics(
    State(state): State<Arc<AppState>>,
    Query(q): Query<LyricsQuery>,
) -> impl IntoResponse {
    let token = state.storage.get_token().await;

    // 1. Try native Yandex Music LRC first when signed in
    if token.is_some() {
        if let Ok(ym_lyr) = state
            .api
            .fetch_yandex_lyrics(token.as_deref(), &q.track_id)
            .await
        {
            if !ym_lyr.lines.is_empty() || ym_lyr.plain.is_some() {
                return Json(ym_lyr);
            }
        }
    }

    // 2. Fallback to Musixmatch synced lyrics engine
    if let (Some(title), Some(artist)) = (q.title.as_deref(), q.artist.as_deref()) {
        let dur_sec = q.duration.map(|ms| ms / 1000);
        if let Some(mxm) = fetch_musixmatch_lyrics(state.api.http(), title, artist, dur_sec).await {
            return Json(mxm);
        }
    }

    Json(LyricsResponse::default())
}

#[derive(Deserialize)]
struct PaletteQuery {
    cover: String,
}

async fn api_palette(
    State(state): State<Arc<AppState>>,
    Query(q): Query<PaletteQuery>,
) -> impl IntoResponse {
    let key = q.cover.trim().to_string();
    if key.is_empty() {
        return Json(ColorPalette::default());
    }
    if let Some(cached) = state.palettes.get(&key).await {
        return Json(cached);
    }

    let url = if key.starts_with("http") {
        key.replace("%%", "200x200")
    } else {
        format!("https://{}", key.replace("%%", "200x200"))
    };

    let palette = match state.api.http().get(&url).send().await {
        Ok(resp) if resp.status().is_success() => match resp.bytes().await {
            Ok(bytes) => tokio::task::spawn_blocking(move || extract_palette_from_bytes(&bytes))
                .await
                .unwrap_or_default(),
            Err(_) => ColorPalette::default(),
        },
        _ => ColorPalette::default(),
    };

    state.palettes.insert(key, palette.clone()).await;
    Json(palette)
}

async fn api_get_settings(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(state.storage.get_settings().await)
}

async fn api_put_settings(
    State(state): State<Arc<AppState>>,
    Json(settings): Json<AppSettings>,
) -> impl IntoResponse {
    let prev = state.storage.get_settings().await;
    state.storage.save_settings(settings.clone()).await;
    if prev.quality != settings.quality || prev.auto_best_quality != settings.auto_best_quality {
        state.invalidate_stream_cache().await;
    }
    Json(settings)
}

async fn api_clear_cache(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let freed = state.storage.clear_stream_cache().await;
    state.stream_cache.write().await.clear();
    Json(json!({ "ok": true, "freedBytes": freed }))
}

async fn api_get_downloads(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    Json(state.storage.get_offline_tracks().await)
}

#[derive(Deserialize)]
struct DownloadTrackReq {
    track: Track,
    quality: Option<AudioQuality>,
}

async fn api_download_track(
    State(state): State<Arc<AppState>>,
    Json(req): Json<DownloadTrackReq>,
) -> impl IntoResponse {
    let quality = match req.quality {
        Some(q) => q,
        None => state.effective_quality().await,
    };
    let api = state.api.clone();
    let storage = state.storage.clone();
    let tx = state.events_tx.clone();
    let track = req.track;
    let tid = track.id.clone();

    tokio::spawn(async move {
        let _ = download_track_offline(api, storage, tx, track, quality).await;
    });

    Json(json!({ "ok": true, "queued": tid }))
}

#[derive(Deserialize)]
struct DownloadBatchReq {
    tracks: Vec<Track>,
    quality: Option<AudioQuality>,
}

async fn api_download_batch(
    State(state): State<Arc<AppState>>,
    Json(req): Json<DownloadBatchReq>,
) -> impl IntoResponse {
    let quality = match req.quality {
        Some(q) => q,
        None => state.effective_quality().await,
    };
    let count = req.tracks.len();
    let api = state.api.clone();
    let storage = state.storage.clone();
    let tx = state.events_tx.clone();

    tokio::spawn(async move {
        for track in req.tracks {
            let _ = download_track_offline(
                api.clone(),
                storage.clone(),
                tx.clone(),
                track,
                quality,
            )
            .await;
        }
    });

    Json(json!({ "ok": true, "count": count }))
}

async fn api_delete_download(
    State(state): State<Arc<AppState>>,
    Path(track_id): Path<String>,
) -> impl IntoResponse {
    let removed = state.storage.delete_offline_track(&track_id).await;
    Json(json!({ "ok": removed }))
}

async fn api_stream_meta(
    State(state): State<Arc<AppState>>,
    Path(track_id): Path<String>,
) -> impl IntoResponse {
    let offline = state.storage.find_offline_track(&track_id).await.is_some();
    match state.ensure_stream_cached(&track_id).await {
        Ok(meta) => (
            StatusCode::OK,
            Json(json!(StreamMetaResponse {
                track_id: track_id.clone(),
                stream_url: format!("/stream/{}", track_id),
                codec: meta.codec,
                bitrate_kbps: meta.bitrate_kbps,
                is_preview: meta.is_preview,
                offline,
            })),
        ),
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": e })),
        ),
    }
}

/// High-performance local audio streaming endpoint with HTTP Range (206 Partial Content) support.
/// Serves decrypted AES-128-CTR FLAC / AAC / MP3 audio to Android MediaPlayer or HTML5 Audio.
async fn serve_stream(
    State(state): State<Arc<AppState>>,
    Path(track_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let meta = match state.ensure_stream_cached(&track_id).await {
        Ok(m) => m,
        Err(e) => {
            return (StatusCode::BAD_GATEWAY, format!("Stream error: {}", e)).into_response();
        }
    };

    let data = match tokio::fs::read(&meta.file_path).await {
        Ok(d) => d,
        Err(e) => {
            return (StatusCode::INTERNAL_SERVER_ERROR, format!("Read error: {}", e))
                .into_response();
        }
    };

    let total = data.len();
    let content_type = codec_to_mime(&meta.codec);

    if let Some(range_val) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        if let Some((start, end)) = parse_range_header(range_val, total) {
            let chunk = data[start..=end].to_vec();
            let content_range = format!("bytes {}-{}/{}", start, end, total);
            return Response::builder()
                .status(StatusCode::PARTIAL_CONTENT)
                .header(header::CONTENT_TYPE, content_type)
                .header(header::ACCEPT_RANGES, "bytes")
                .header(header::CONTENT_RANGE, content_range)
                .header(header::CONTENT_LENGTH, chunk.len().to_string())
                .body(Body::from(chunk))
                .unwrap();
        }
    }

    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, total.to_string())
        .body(Body::from(data))
        .unwrap()
}

fn parse_range_header(range: &str, total: usize) -> Option<(usize, usize)> {
    if total == 0 {
        return None;
    }
    let spec = range.strip_prefix("bytes=")?;
    let first = spec.split(',').next()?.trim();
    let mut parts = first.split('-');
    let start_s = parts.next()?.trim();
    let end_s = parts.next()?.trim();

    if start_s.is_empty() {
        // Suffix bytes: bytes=-500
        let suffix: usize = end_s.parse().ok()?;
        let start = total.saturating_sub(suffix);
        Some((start, total - 1))
    } else {
        let start: usize = start_s.parse().ok()?;
        if start >= total {
            return None;
        }
        let end = if end_s.is_empty() {
            total - 1
        } else {
            end_s.parse::<usize>().ok()?.min(total - 1)
        };
        if start <= end {
            Some((start, end))
        } else {
            None
        }
    }
}

async fn serve_cover(
    State(state): State<Arc<AppState>>,
    Path((size, uri)): Path<(String, String)>,
) -> Response {
    let clean_size = match size.as_str() {
        "100x100" | "200x200" | "400x400" | "600x600" | "1000x1000" => size.as_str(),
        _ => "400x400",
    };
    let clean_uri = uri.trim_start_matches('/');
    let hash_name = format!(
        "{}_{:x}.jpg",
        clean_size,
        simple_hash(clean_uri.as_bytes())
    );
    let cache_path = state.storage.cover_cache_dir.join(hash_name);

    if let Ok(cached) = tokio::fs::read(&cache_path).await {
        return Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "image/jpeg")
            .header(header::CACHE_CONTROL, "public, max-age=604800")
            .body(Body::from(cached))
            .unwrap();
    }

    let target_url = if clean_uri.starts_with("http") {
        clean_uri.replace("%%", clean_size)
    } else {
        format!("https://{}", clean_uri.replace("%%", clean_size))
    };

    if let Ok(resp) = state.api.http().get(&target_url).send().await {
        if resp.status().is_success() {
            if let Ok(bytes) = resp.bytes().await {
                let _ = tokio::fs::write(&cache_path, &bytes).await;
                return Response::builder()
                    .status(StatusCode::OK)
                    .header(header::CONTENT_TYPE, "image/jpeg")
                    .header(header::CACHE_CONTROL, "public, max-age=604800")
                    .body(Body::from(bytes))
                    .unwrap();
            }
        }
    }

    StatusCode::NOT_FOUND.into_response()
}

async fn ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    ws.on_upgrade(|socket| handle_ws(socket, state))
}

async fn handle_ws(mut socket: WebSocket, state: Arc<AppState>) {
    let mut rx = state.events_tx.subscribe();
    while let Ok(ev) = rx.recv().await {
        if let Ok(txt) = serde_json::to_string(&json!({ "type": "download", "payload": ev })) {
            if socket.send(Message::Text(txt)).await.is_err() {
                break;
            }
        }
    }
}

fn codec_to_ext(codec: &str) -> &'static str {
    let c = codec.to_ascii_lowercase();
    if c.contains("mp4") {
        "m4a"
    } else if c.contains("flac") {
        "flac"
    } else if c.contains("aac") {
        "aac"
    } else {
        "mp3"
    }
}

fn codec_to_mime(codec: &str) -> &'static str {
    let c = codec.to_ascii_lowercase();
    if c.contains("mp4") {
        "audio/mp4"
    } else if c.contains("flac") {
        "audio/flac"
    } else if c.contains("aac") {
        "audio/aac"
    } else {
        "audio/mpeg"
    }
}

fn simple_hash(bytes: &[u8]) -> u64 {
    let mut h = 14695981039346656037u64;
    for b in bytes {
        h ^= *b as u64;
        h = h.wrapping_mul(1099511628211);
    }
    h
}

#[derive(Serialize)]
pub struct StartedServer {
    pub port: u16,
    pub base_url: String,
}

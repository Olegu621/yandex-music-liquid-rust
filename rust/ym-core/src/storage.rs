use crate::models::{
    AccountInfo, AppSettings, CacheStats, CollectionData, HomeFeed, LyricsResponse, OfflineTrack,
    PlaybackSnapshot, Track,
};
use serde::{Deserialize, Serialize};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;
use tokio::sync::{Mutex, RwLock};

/// Android supplies a Keystore-backed codec. Desktop sessions stay in RAM.
pub trait CredentialVault: Send + Sync {
    fn seal(&self, clear: &str) -> io::Result<String>;
    fn open(&self, encrypted: &str) -> io::Result<String>;
}

fn profile_dir(root: &Path, uid: Option<u64>) -> PathBuf {
    root.join("profiles")
        .join(uid.map(|v| v.to_string()).unwrap_or_else(|| "guest".into()))
}

fn atomic_write(path: &Path, bytes: &[u8]) -> io::Result<()> {
    use std::io::Write;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension(format!("{}.tmp", rand::random::<u64>()));
    let mut opts = std::fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.create_new(true).write(true).open(&tmp)?;
    let result = (|| {
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(tmp);
    }
    result
}

pub fn cover_cache_filename(size: &str, uri: &str) -> String {
    let clean_uri = uri.trim_start_matches('/');
    let mut h: u64 = 14695981039346656037;
    for &b in clean_uri.as_bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(1099511628211);
    }
    format!("{}_{:x}.jpg", size, h)
}

pub fn sanitize_id_filename(id: &str) -> String {
    id.chars()
        .filter(|c| c.is_alphanumeric() || *c == '_' || *c == '-')
        .take(64)
        .collect()
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct AuthStore {
    oauth_token: Option<String>,
    #[serde(default)]
    account: Option<AccountInfo>,
}

/// Normalizes raw user/OAuth input into a bare Yandex OAuth access token.
/// Mirrors OpenStation's `YandexMusicApi.normalizeOAuthToken`:
/// - trims whitespace and surrounding quotes
/// - extracts `access_token=...` from redirect URLs (e.g. `music-application://desktop/oauth#access_token=...`)
/// - strips case-insensitive `OAuth ` / `Bearer ` prefixes
pub fn normalize_oauth_token(raw: &str) -> String {
    let mut s = raw
        .trim()
        .trim_matches(|c| c == '"' || c == '\'')
        .trim()
        .to_string();
    if s.is_empty() {
        return String::new();
    }
    if let Some(pos) = s.find("access_token=") {
        let rest = &s[pos + "access_token=".len()..];
        let end = rest
            .find(|c: char| c == '&' || c == '#' || c.is_whitespace())
            .unwrap_or(rest.len());
        let extracted = &rest[..end];
        s = urlencoding::decode(extracted)
            .map(|c| c.into_owned())
            .unwrap_or_else(|_| extracted.to_string())
            .trim()
            .to_string();
    }
    let lower = s.to_ascii_lowercase();
    if lower.starts_with("oauth ") {
        s = s[6..].trim().to_string();
    } else if lower.starts_with("bearer ") {
        s = s[7..].trim().to_string();
    }
    s.trim_matches(|c| c == '"' || c == '\'').trim().to_string()
}

pub struct AppStorage {
    pub data_dir: PathBuf,
    pub music_dir: PathBuf,
    pub cover_cache_dir: PathBuf,
    pub offline_covers_dir: PathBuf,
    pub stream_cache_dir: PathBuf,
    pub lyrics_cache_dir: PathBuf,
    vault: Option<Arc<dyn CredentialVault>>,
    // Acquire before taking a snapshot, through committing and publishing it.
    writer: Mutex<()>,
    token: RwLock<Option<String>>,
    cached_account: RwLock<AccountInfo>,
    settings: RwLock<AppSettings>,
    offline_tracks: RwLock<Vec<OfflineTrack>>,
    search_history: RwLock<Vec<String>>,
    listening_history: RwLock<Vec<Track>>,
    playback_state: RwLock<Option<PlaybackSnapshot>>,
}

impl AppStorage {
    pub fn new(data_dir: PathBuf, music_dir: PathBuf) -> Self {
        Self::with_vault(data_dir, music_dir, None).expect("local storage")
    }

    pub fn with_vault(
        data_dir: PathBuf,
        music_dir: PathBuf,
        vault: Option<Arc<dyn CredentialVault>>,
    ) -> io::Result<Self> {
        let cover_cache_dir = data_dir.join("cache_covers");
        let offline_covers_dir = data_dir.join("offline_covers");
        let stream_cache_dir = data_dir.join("cache_streams");
        let lyrics_cache_dir = data_dir.join("cache_lyrics");
        let _ = std::fs::create_dir_all(&data_dir);
        let _ = std::fs::create_dir_all(&music_dir);
        let _ = std::fs::create_dir_all(&cover_cache_dir);
        let _ = std::fs::create_dir_all(&offline_covers_dir);
        let _ = std::fs::create_dir_all(&stream_cache_dir);
        let _ = std::fs::create_dir_all(&lyrics_cache_dir);

        // Clean leftover partial/temp files from interrupted downloads or kills
        cleanup_temp_files(&stream_cache_dir);
        cleanup_temp_files(&music_dir);

        let legacy = data_dir.join("auth.json");
        let secure = data_dir.join("session.enc");
        let mut auth_store = AuthStore::default();
        if let Some(codec) = &vault {
            if secure.exists() {
                let blob = std::fs::read_to_string(&secure)?;
                match codec
                    .open(&blob)
                    .ok()
                    .and_then(|v| serde_json::from_str(&v).ok())
                {
                    Some(session) => auth_store = session,
                    None => tracing::warn!("Stored session unavailable, please sign in again"),
                }
            } else if let Some(old) = Self::read_json::<AuthStore>(&legacy) {
                let sealed = codec.seal(&serde_json::to_string(&old)?)?;
                atomic_write(&secure, sealed.as_bytes())?;
                auth_store = old;
            }
        }
        // Never attribute the old shared history/collection to a particular UID.
        // Leave those ambiguous files intact, outside the new profile directories.
        for old in [legacy, data_dir.join("auth.tmp")] {
            if old.exists() {
                std::fs::remove_file(old)?;
            }
        }
        let token = auth_store
            .oauth_token
            .map(|t| normalize_oauth_token(&t))
            .filter(|t| !t.is_empty());
        let cached_account = if token.is_some() {
            auth_store.account.unwrap_or_default()
        } else {
            AccountInfo::default()
        };
        let settings =
            Self::read_json::<AppSettings>(&data_dir.join("settings.json")).unwrap_or_default();
        let mut offline_tracks =
            Self::read_json::<Vec<OfflineTrack>>(&data_dir.join("offline_tracks.json"))
                .unwrap_or_default();
        // Prune offline entries whose files no longer exist
        offline_tracks.retain(|t| Path::new(&t.file_path).exists());

        let dir = profile_dir(&data_dir, cached_account.uid);
        let search_history = Self::read_json(&dir.join("search_history.json")).unwrap_or_default();
        let listening_history = Self::read_json(&dir.join("history.json")).unwrap_or_default();
        let playback_state = Self::read_json(&dir.join("playback_state.json"));

        Ok(Self {
            vault,
            writer: Mutex::new(()),
            data_dir,
            music_dir,
            cover_cache_dir,
            offline_covers_dir,
            stream_cache_dir,
            lyrics_cache_dir,
            token: RwLock::new(token),
            cached_account: RwLock::new(cached_account),
            settings: RwLock::new(settings),
            offline_tracks: RwLock::new(offline_tracks),
            search_history: RwLock::new(search_history),
            listening_history: RwLock::new(listening_history),
            playback_state: RwLock::new(playback_state),
        })
    }

    fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> Option<T> {
        let text = std::fs::read_to_string(path).ok()?;
        serde_json::from_str(&text).ok()
    }

    async fn write_json_async<T: Serialize>(path: PathBuf, val: &T) -> io::Result<()> {
        let bytes = serde_json::to_vec(val)?;
        tokio::task::spawn_blocking(move || atomic_write(&path, &bytes)).await?
    }

    async fn profile_file(&self, name: &str) -> PathBuf {
        profile_dir(&self.data_dir, self.cached_account.read().await.uid).join(name)
    }

    pub async fn get_token(&self) -> Option<String> {
        self.token.read().await.clone()
    }

    pub async fn get_cached_account(&self) -> AccountInfo {
        self.cached_account.read().await.clone()
    }

    pub fn get_cached_account_blocking(&self) -> AccountInfo {
        self.cached_account
            .try_read()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    pub async fn set_auth(
        &self,
        token: Option<String>,
        account: Option<AccountInfo>,
    ) -> io::Result<()> {
        let _guard = self.writer.lock().await;
        let token = token
            .map(|t| normalize_oauth_token(&t))
            .filter(|t| !t.is_empty());
        let next = account
            .filter(|a| token.is_some() && a.authenticated)
            .unwrap_or_default();
        if token.is_some() && next.uid.is_none() {
            return Err(io::Error::other("Missing authenticated UID"));
        }
        if let Some(vault) = self.vault.clone() {
            let path = self.data_dir.join("session.enc");
            let session = AuthStore {
                oauth_token: token.clone(),
                account: Some(next.clone()),
            };
            tokio::task::spawn_blocking(move || {
                if session.oauth_token.is_none() {
                    return match std::fs::remove_file(path) {
                        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
                        r => r,
                    };
                }
                let blob = vault.seal(&serde_json::to_string(&session)?)?;
                atomic_write(&path, blob.as_bytes())
            })
            .await??;
        }
        if next.uid != self.cached_account.read().await.uid {
            let dir = profile_dir(&self.data_dir, next.uid);
            *self.search_history.write().await =
                Self::read_json(&dir.join("search_history.json")).unwrap_or_default();
            *self.listening_history.write().await =
                Self::read_json(&dir.join("history.json")).unwrap_or_default();
            *self.playback_state.write().await = Self::read_json(&dir.join("playback_state.json"));
        }
        *self.cached_account.write().await = next;
        *self.token.write().await = token;
        Ok(())
    }

    pub async fn get_settings(&self) -> AppSettings {
        self.settings.read().await.clone()
    }

    pub async fn save_settings(&self, new_settings: AppSettings) -> io::Result<()> {
        let _guard = self.writer.lock().await;
        Self::write_json_async(self.data_dir.join("settings.json"), &new_settings).await?;
        *self.settings.write().await = new_settings;
        Ok(())
    }

    pub async fn get_offline_tracks(&self) -> Vec<OfflineTrack> {
        self.offline_tracks.read().await.clone()
    }

    pub async fn find_offline_track(&self, track_id: &str) -> Option<OfflineTrack> {
        let found = self
            .offline_tracks
            .read()
            .await
            .iter()
            .find(|t| t.track.id == track_id)
            .cloned()?;
        if tokio::fs::try_exists(&found.file_path)
            .await
            .unwrap_or(false)
        {
            Some(found)
        } else {
            None
        }
    }

    pub async fn upsert_offline_track(&self, item: OfflineTrack) -> io::Result<()> {
        let _guard = self.writer.lock().await;
        let mut next = self.get_offline_tracks().await;
        next.retain(|t| t.track.id != item.track.id);
        next.insert(0, item);
        Self::write_json_async(self.data_dir.join("offline_tracks.json"), &next).await?;
        *self.offline_tracks.write().await = next;
        Ok(())
    }

    pub async fn delete_offline_track(&self, track_id: &str) -> io::Result<bool> {
        let _guard = self.writer.lock().await;
        let mut next = self.get_offline_tracks().await;
        let Some(i) = next.iter().position(|t| t.track.id == track_id) else {
            return Ok(false);
        };
        let path = next.remove(i).file_path;
        let shared = next.iter().any(|t| t.file_path == path);
        Self::write_json_async(self.data_dir.join("offline_tracks.json"), &next).await?;
        *self.offline_tracks.write().await = next;
        if !shared {
            remove_download(&path).await?;
        }
        Ok(true)
    }

    pub async fn delete_all_offline_tracks(&self) -> io::Result<usize> {
        let _guard = self.writer.lock().await;
        Self::write_json_async(
            self.data_dir.join("offline_tracks.json"),
            &Vec::<OfflineTrack>::new(),
        )
        .await?;
        let old = std::mem::take(&mut *self.offline_tracks.write().await);
        for t in &old {
            remove_download(&t.file_path).await?;
        }
        Ok(old.len())
    }

    pub async fn get_search_history(&self) -> Vec<String> {
        self.search_history.read().await.clone()
    }

    pub async fn push_search_history(&self, query: &str) -> io::Result<()> {
        let _guard = self.writer.lock().await;
        let mut next = self.search_history.read().await.clone();
        let q = query.trim();
        if q.len() < 2 {
            return Ok(());
        }
        next.retain(|x| !x.eq_ignore_ascii_case(q));
        next.insert(0, q.to_string());
        next.truncate(16);
        Self::write_json_async(self.profile_file("search_history.json").await, &next).await?;
        *self.search_history.write().await = next;
        Ok(())
    }

    pub async fn remove_search_history_item(&self, query: &str) -> io::Result<()> {
        let _guard = self.writer.lock().await;
        let mut next = self.search_history.read().await.clone();
        next.retain(|x| !x.eq_ignore_ascii_case(query.trim()));
        Self::write_json_async(self.profile_file("search_history.json").await, &next).await?;
        *self.search_history.write().await = next;
        Ok(())
    }

    pub async fn clear_search_history(&self) -> io::Result<()> {
        let _guard = self.writer.lock().await;
        let mut next = self.search_history.read().await.clone();
        next.clear();
        Self::write_json_async(self.profile_file("search_history.json").await, &next).await?;
        *self.search_history.write().await = next;
        Ok(())
    }

    pub async fn get_history(&self) -> Vec<Track> {
        self.listening_history.read().await.clone()
    }

    pub async fn push_history(&self, track: Track) -> io::Result<()> {
        let _guard = self.writer.lock().await;
        let mut next = self.listening_history.read().await.clone();
        if track.id.is_empty() {
            return Ok(());
        }
        next.retain(|x| x.id != track.id);
        next.insert(0, track);
        next.truncate(100);
        Self::write_json_async(self.profile_file("history.json").await, &next).await?;
        *self.listening_history.write().await = next;
        Ok(())
    }

    pub async fn clear_history(&self) -> io::Result<()> {
        let _guard = self.writer.lock().await;
        let mut next = self.listening_history.read().await.clone();
        next.clear();
        Self::write_json_async(self.profile_file("history.json").await, &next).await?;
        *self.listening_history.write().await = next;
        Ok(())
    }

    pub async fn get_playback_state(&self) -> Option<PlaybackSnapshot> {
        self.playback_state.read().await.clone()
    }

    pub async fn save_playback_state(&self, mut snap: PlaybackSnapshot) -> io::Result<()> {
        let _guard = self.writer.lock().await;
        if snap.queue.len() > 100 {
            let idx = (snap.queue_index.max(0) as usize).min(snap.queue.len() - 1);
            let end = (idx + 75).min(snap.queue.len()).max(100);
            let start = end.saturating_sub(100);
            snap.queue = snap.queue[start..end].to_vec();
            snap.queue_index = (idx.saturating_sub(start)) as i32;
        }
        // Skip redundant eMMC flash writes when playback state hasn't meaningfully changed
        {
            let cur = self.playback_state.read().await;
            if let Some(prev) = cur.as_ref() {
                if prev
                    .queue
                    .iter()
                    .map(|t| &t.id)
                    .eq(snap.queue.iter().map(|t| &t.id))
                    && prev.source_title == snap.source_title
                    && prev.is_vibe_mode == snap.is_vibe_mode
                    && prev.vibe_session_id == snap.vibe_session_id
                    && prev.vibe_batch_id == snap.vibe_batch_id
                    && prev.queue_index == snap.queue_index
                    && prev.queue.len() == snap.queue.len()
                    && prev.repeat == snap.repeat
                    && prev.shuffle == snap.shuffle
                    && prev.speed_idx == snap.speed_idx
                    && (prev.position_ms / 2000) == (snap.position_ms / 2000)
                {
                    return Ok(());
                }
            }
        }
        Self::write_json_async(self.profile_file("playback_state.json").await, &snap).await?;
        *self.playback_state.write().await = Some(snap);
        Ok(())
    }

    pub async fn cached_home(&self, uid: Option<u64>) -> Option<HomeFeed> {
        let path = profile_dir(&self.data_dir, uid).join("home.json");
        serde_json::from_slice(&tokio::fs::read(path).await.ok()?).ok()
    }

    pub async fn save_home(&self, uid: Option<u64>, mut feed: HomeFeed) -> io::Result<()> {
        // Only a preview. A radio session must always be negotiated afresh.
        feed.vibe_session_id = None;
        feed.vibe_batch_id = None;
        feed.vibe_tracks.truncate(8);
        let _guard = self.writer.lock().await;
        Self::write_json_async(profile_dir(&self.data_dir, uid).join("home.json"), &feed).await
    }

    pub async fn get_cached_collection(&self) -> Option<CollectionData> {
        let uid = self.cached_account.read().await.uid?;
        let path = profile_dir(&self.data_dir, Some(uid)).join("collection_cache.json");
        serde_json::from_slice(&tokio::fs::read(path).await.ok()?).ok()
    }

    pub async fn save_cached_collection(&self, col: &CollectionData) -> io::Result<()> {
        let _guard = self.writer.lock().await;
        if let Some(uid) = self.cached_account.read().await.uid {
            Self::write_json_async(
                profile_dir(&self.data_dir, Some(uid)).join("collection_cache.json"),
                col,
            )
            .await?;
        }
        Ok(())
    }

    pub async fn clear_stream_cache(&self) -> u64 {
        let dir = self.stream_cache_dir.clone();
        tokio::task::spawn_blocking(move || clear_dir_files(&dir))
            .await
            .unwrap_or(0)
    }

    pub async fn clear_cover_cache(&self) -> u64 {
        let dir = self.cover_cache_dir.clone();
        tokio::task::spawn_blocking(move || clear_dir_files(&dir))
            .await
            .unwrap_or(0)
    }

    pub async fn cache_stats(&self) -> CacheStats {
        let s_dir = self.stream_cache_dir.clone();
        let c_dir = self.cover_cache_dir.clone();
        let ((stream_bytes, stream_count), (cover_bytes, cover_count)) =
            tokio::task::spawn_blocking(move || (dir_size_count(&s_dir), dir_size_count(&c_dir)))
                .await
                .unwrap_or(((0, 0), (0, 0)));
        let offline = self.offline_tracks.read().await;
        let offline_bytes: u64 = offline.iter().map(|t| t.size_bytes).sum();
        let offline_count = offline.len();
        CacheStats {
            stream_bytes,
            stream_count,
            cover_bytes,
            cover_count,
            offline_bytes,
            offline_count,
        }
    }

    pub fn scan_existing_stream_cache(&self) -> Vec<(String, PathBuf, String, u64)> {
        let mut items = Vec::new();
        if let Ok(entries) = std::fs::read_dir(&self.stream_cache_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if !path.is_file() {
                    continue;
                }
                let Some(ext) = path.extension().and_then(|e| e.to_str()).map(String::from) else {
                    continue;
                };
                if !matches!(ext.as_str(), "mp3" | "flac" | "m4a" | "aac") {
                    continue;
                }
                let Some(stem) = path.file_stem().and_then(|s| s.to_str()).map(String::from) else {
                    continue;
                };
                let mtime = entry
                    .metadata()
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                items.push((stem, path, ext, mtime));
            }
        }
        items.sort_by_key(|x| x.3);
        items
    }

    pub async fn get_cached_lyrics(&self, track_id: &str) -> Option<LyricsResponse> {
        let safe = sanitize_id_filename(track_id);
        if safe.is_empty() {
            return None;
        }
        let path = self.lyrics_cache_dir.join(format!("{}.json", safe));
        let text = tokio::fs::read_to_string(path).await.ok()?;
        serde_json::from_str(&text).ok()
    }

    pub async fn save_cached_lyrics(&self, track_id: &str, lyrics: &LyricsResponse) {
        let safe = sanitize_id_filename(track_id);
        if safe.is_empty() {
            return;
        }
        if let Ok(json) = serde_json::to_string(lyrics) {
            let path = self.lyrics_cache_dir.join(format!("{}.json", safe));
            let _ = tokio::fs::write(path, json).await;
        }
    }

    pub async fn save_offline_cover(&self, cover_uri: &str, size: &str, bytes: &[u8]) {
        let clean = cover_uri
            .trim_start_matches("https://")
            .trim_start_matches("http://");
        let name = cover_cache_filename(size, clean);
        let path = self.offline_covers_dir.join(name);
        let _ = tokio::fs::write(path, bytes).await;
    }

    pub async fn read_any_cached_cover(
        &self,
        cover_uri: &str,
        preferred_size: &str,
    ) -> Option<Vec<u8>> {
        let clean = cover_uri
            .trim()
            .trim_start_matches("https://")
            .trim_start_matches("http://")
            .trim_start_matches('/');
        let sizes = [preferred_size, "600x600", "400x400", "200x200", "100x100"];
        for sz in sizes {
            let name = cover_cache_filename(sz, clean);
            if let Ok(b) = tokio::fs::read(self.offline_covers_dir.join(&name)).await {
                return Some(b);
            }
            if let Ok(b) = tokio::fs::read(self.cover_cache_dir.join(&name)).await {
                return Some(b);
            }
        }
        None
    }
}

async fn remove_download(path: &str) -> io::Result<()> {
    match tokio::fs::remove_file(path).await {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        r => r,
    }
}

fn cleanup_temp_files(dir: &Path) {
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                if name.ends_with(".tmp") || name.ends_with(".part") {
                    let _ = std::fs::remove_file(&p);
                }
            }
        }
    }
}

fn clear_dir_files(dir: &Path) -> u64 {
    let mut freed = 0u64;
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            if let Ok(meta) = entry.metadata() {
                freed += meta.len();
            }
            let _ = std::fs::remove_file(entry.path());
        }
    }
    freed
}

fn dir_size_count(dir: &Path) -> (u64, usize) {
    let mut bytes = 0u64;
    let mut count = 0usize;
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            if let Ok(meta) = entry.metadata() {
                if meta.is_file() {
                    bytes += meta.len();
                    if !matches!(
                        entry.path().extension().and_then(|e| e.to_str()),
                        Some("json" | "tmp")
                    ) {
                        count += 1;
                    }
                }
            }
        }
    }
    (bytes, count)
}

use crate::models::{AccountInfo, AppSettings, OfflineTrack};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tokio::sync::RwLock;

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
    pub stream_cache_dir: PathBuf,
    token: RwLock<Option<String>>,
    cached_account: RwLock<AccountInfo>,
    settings: RwLock<AppSettings>,
    offline_tracks: RwLock<Vec<OfflineTrack>>,
    search_history: RwLock<Vec<String>>,
}

impl AppStorage {
    pub fn new(data_dir: PathBuf, music_dir: PathBuf) -> Self {
        let cover_cache_dir = data_dir.join("cache_covers");
        let stream_cache_dir = data_dir.join("cache_streams");
        let _ = std::fs::create_dir_all(&data_dir);
        let _ = std::fs::create_dir_all(&music_dir);
        let _ = std::fs::create_dir_all(&cover_cache_dir);
        let _ = std::fs::create_dir_all(&stream_cache_dir);

        let auth_store = Self::read_json::<AuthStore>(&data_dir.join("auth.json"))
            .unwrap_or_default();
        let token = auth_store
            .oauth_token
            .map(|t| normalize_oauth_token(&t))
            .filter(|t| !t.is_empty());
        let cached_account = if token.is_some() {
            auth_store.account.unwrap_or_default()
        } else {
            AccountInfo::default()
        };
        let settings = Self::read_json::<AppSettings>(&data_dir.join("settings.json"))
            .unwrap_or_default();
        let mut offline_tracks =
            Self::read_json::<Vec<OfflineTrack>>(&data_dir.join("offline_tracks.json"))
                .unwrap_or_default();
        // Prune offline entries whose files no longer exist
        offline_tracks.retain(|t| Path::new(&t.file_path).exists());

        let search_history =
            Self::read_json::<Vec<String>>(&data_dir.join("search_history.json"))
                .unwrap_or_default();

        Self {
            data_dir,
            music_dir,
            cover_cache_dir,
            stream_cache_dir,
            token: RwLock::new(token),
            cached_account: RwLock::new(cached_account),
            settings: RwLock::new(settings),
            offline_tracks: RwLock::new(offline_tracks),
            search_history: RwLock::new(search_history),
        }
    }

    fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> Option<T> {
        let text = std::fs::read_to_string(path).ok()?;
        serde_json::from_str(&text).ok()
    }

    fn write_json<T: Serialize>(path: &Path, val: &T) {
        if let Ok(json) = serde_json::to_string_pretty(val) {
            let tmp = path.with_extension("tmp");
            if std::fs::write(&tmp, json).is_ok() {
                let _ = std::fs::rename(tmp, path);
            }
        }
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

    pub async fn set_auth(&self, token: Option<String>, account: Option<AccountInfo>) {
        let cleaned = token
            .map(|t| normalize_oauth_token(&t))
            .filter(|t| !t.is_empty());
        let stored_account = if cleaned.is_some() {
            account.unwrap_or_default()
        } else {
            AccountInfo::default()
        };
        *self.token.write().await = cleaned.clone();
        *self.cached_account.write().await = stored_account.clone();
        Self::write_json(
            &self.data_dir.join("auth.json"),
            &AuthStore {
                oauth_token: cleaned,
                account: if stored_account.authenticated {
                    Some(stored_account)
                } else {
                    None
                },
            },
        );
    }

    pub async fn set_token(&self, token: Option<String>) {
        let cur_acc = if token.is_some() {
            Some(self.cached_account.read().await.clone())
        } else {
            None
        };
        self.set_auth(token, cur_acc).await;
    }

    pub async fn get_settings(&self) -> AppSettings {
        self.settings.read().await.clone()
    }

    pub async fn save_settings(&self, new_settings: AppSettings) {
        *self.settings.write().await = new_settings.clone();
        Self::write_json(&self.data_dir.join("settings.json"), &new_settings);
    }

    pub async fn get_offline_tracks(&self) -> Vec<OfflineTrack> {
        self.offline_tracks.read().await.clone()
    }

    pub async fn find_offline_track(&self, track_id: &str) -> Option<OfflineTrack> {
        self.offline_tracks
            .read()
            .await
            .iter()
            .find(|t| t.track.id == track_id && Path::new(&t.file_path).exists())
            .cloned()
    }

    pub async fn upsert_offline_track(&self, item: OfflineTrack) {
        let mut list = self.offline_tracks.write().await;
        list.retain(|x| x.track.id != item.track.id);
        list.insert(0, item);
        Self::write_json(&self.data_dir.join("offline_tracks.json"), &*list);
    }

    pub async fn delete_offline_track(&self, track_id: &str) -> bool {
        let mut list = self.offline_tracks.write().await;
        if let Some(pos) = list.iter().position(|x| x.track.id == track_id) {
            let removed = list.remove(pos);
            let _ = std::fs::remove_file(&removed.file_path);
            Self::write_json(&self.data_dir.join("offline_tracks.json"), &*list);
            true
        } else {
            false
        }
    }

    pub async fn get_search_history(&self) -> Vec<String> {
        self.search_history.read().await.clone()
    }

    pub async fn push_search_history(&self, query: &str) {
        let q = query.trim();
        if q.len() < 2 {
            return;
        }
        let mut hist = self.search_history.write().await;
        hist.retain(|x| !x.eq_ignore_ascii_case(q));
        hist.insert(0, q.to_string());
        hist.truncate(12);
        Self::write_json(&self.data_dir.join("search_history.json"), &*hist);
    }

    pub async fn clear_stream_cache(&self) -> u64 {
        let mut freed = 0u64;
        if let Ok(entries) = std::fs::read_dir(&self.stream_cache_dir) {
            for entry in entries.flatten() {
                if let Ok(meta) = entry.metadata() {
                    freed += meta.len();
                }
                let _ = std::fs::remove_file(entry.path());
            }
        }
        freed
    }
}

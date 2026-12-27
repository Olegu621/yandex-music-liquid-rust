use crate::models::{AppSettings, OfflineTrack};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tokio::sync::RwLock;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct AuthStore {
    oauth_token: Option<String>,
}

pub struct AppStorage {
    pub data_dir: PathBuf,
    pub music_dir: PathBuf,
    pub cover_cache_dir: PathBuf,
    pub stream_cache_dir: PathBuf,
    token: RwLock<Option<String>>,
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

        let token = Self::read_json::<AuthStore>(&data_dir.join("auth.json"))
            .and_then(|a| a.oauth_token);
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

    pub async fn set_token(&self, token: Option<String>) {
        let cleaned = token
            .map(|t| t.trim().trim_start_matches("OAuth ").trim().to_string())
            .filter(|t| !t.is_empty());
        *self.token.write().await = cleaned.clone();
        Self::write_json(
            &self.data_dir.join("auth.json"),
            &AuthStore {
                oauth_token: cleaned,
            },
        );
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

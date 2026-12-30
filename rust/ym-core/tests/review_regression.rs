//! Regression checks for ym-core v1.0.4. No remote API, login or media needed.
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use ym_core::models::{AccountInfo, CollectionData, PlaybackSnapshot, Track};
use ym_core::server::{AppState, CachedStreamMeta};
use ym_core::storage::AppStorage;

struct Fixture(PathBuf);
impl Fixture {
    fn new(name: &str) -> Self {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root =
            std::env::temp_dir().join(format!("ym-review-{name}-{}-{stamp}", std::process::id()));
        std::fs::create_dir(&root).expect("fixture must be a new directory");
        Self(root)
    }
    fn data(&self) -> PathBuf {
        self.0.join("data")
    }
    fn music(&self) -> PathBuf {
        self.0.join("music")
    }
    fn open(&self) -> AppStorage {
        AppStorage::new(self.data(), self.music())
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn track(id: &str) -> Track {
    Track {
        id: id.into(),
        title: format!("Fixture {id}"),
        ..Track::default()
    }
}
fn ids(tracks: Vec<Track>) -> Vec<String> {
    tracks.into_iter().map(|t| t.id).collect()
}

#[tokio::test]
async fn paused_reorder_survives_restart() {
    let dir = Fixture::new("order");
    let store = dir.open();
    let mut snap = PlaybackSnapshot {
        queue: vec![track("A"), track("B"), track("C")],
        queue_index: 0,
        position_ms: 8000,
        ..Default::default()
    };
    store.save_playback_state(snap.clone()).await.unwrap();
    snap.queue.swap(1, 2);
    store.save_playback_state(snap).await.unwrap();
    let restored = dir.open().get_playback_state().await.unwrap();
    assert_eq!(ids(restored.queue), ["A", "C", "B"]);
}

#[tokio::test]
async fn guest_does_not_inherit_cached_likes() {
    let dir = Fixture::new("guest");
    let engine = ym_core::start_engine(dir.data(), dir.music(), 0)
        .await
        .unwrap();
    let store = &engine.state.storage;
    let account = AccountInfo {
        uid: Some(101),
        authenticated: true,
        ..Default::default()
    };
    store
        .set_auth(
            Some("synthetic-local-fixture".into()),
            Some(account.clone()),
        )
        .await
        .unwrap();
    *engine.state.cached_account.write().await = account;
    store
        .save_cached_collection(&CollectionData {
            liked_tracks: vec![track("old-like")],
            total_liked_count: 1,
            ..Default::default()
        })
        .await
        .unwrap();
    let base = engine.base_url;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    client
        .post(format!("{base}/api/auth/logout"))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    assert!(!store.get_cached_account().await.authenticated);
    assert!(store.get_token().await.is_none());
    let guest: CollectionData = client
        .get(format!("{base}/api/collection?cached=1"))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        guest.liked_tracks.is_empty(),
        "Guest received {:?}",
        ids(guest.liked_tracks)
    );
}

#[tokio::test]
async fn cached_preview_is_never_promoted_to_full_track() {
    let dir = Fixture::new("cache");
    let state = AppState::new(dir.data(), dir.music());
    let file = state.storage.stream_cache_dir.join("fixture.mp3");
    std::fs::write(&file, b"placeholder-bytes-only").unwrap();
    state
        .register_cached_stream(
            "fixture".into(),
            CachedStreamMeta {
                file_path: file,
                codec: "mp3".into(),
                bitrate_kbps: 128,
                is_preview: true,
            },
        )
        .await;
    drop(state);
    let restarted = AppState::new(dir.data(), dir.music());
    let cache = restarted.stream_cache.read().await;
    // Eviction of an unverified entry is also acceptable.
    if let Some(item) = cache.get("fixture") {
        assert_eq!((item.bitrate_kbps, item.is_preview), (128, true));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn concurrent_history_updates_survive_restart() {
    const TRIALS: usize = 20;
    let mut failed = 0;
    for _ in 0..TRIALS {
        let dir = Fixture::new("history");
        let store = Arc::new(dir.open());
        let mut tasks = Vec::new();
        for j in 0..8 {
            let st = store.clone();
            tasks.push(tokio::spawn(async move {
                st.push_history(track(&format!("id{j}"))).await.unwrap();
            }));
        }
        for task in tasks {
            task.await.unwrap();
        }
        let before = ids(store.get_history().await);
        assert_eq!(before.len(), 8);
        let after = ids(dir.open().get_history().await);
        if after != before {
            failed += 1;
        }
    }
    assert_eq!(failed, 0, "History mismatch in {failed}/{TRIALS} trials");
}

fn account(uid: u64) -> AccountInfo {
    AccountInfo {
        uid: Some(uid),
        authenticated: true,
        ..Default::default()
    }
}

#[tokio::test]
async fn switch_profiles_while_offline() {
    let dir = Fixture::new("profiles");
    let store = dir.open();
    store
        .set_auth(Some("local-one".into()), Some(account(1)))
        .await
        .unwrap();
    store.push_history(track("first")).await.unwrap();
    store.push_search_history("query1").await.unwrap();
    store
        .save_playback_state(PlaybackSnapshot {
            queue: vec![track("A")],
            ..Default::default()
        })
        .await
        .unwrap();
    store
        .save_cached_collection(&CollectionData {
            liked_tracks: vec![track("like1")],
            ..Default::default()
        })
        .await
        .unwrap();
    for uid in [None, Some(2)] {
        store
            .set_auth(uid.map(|_| "local-two".into()), uid.map(account))
            .await
            .unwrap();
        assert!(store.get_cached_collection().await.is_none());
        assert!(store.get_history().await.is_empty());
        assert!(store.get_search_history().await.is_empty());
        assert!(store.get_playback_state().await.is_none());
        store.push_history(track("other")).await.unwrap();
    }
    store
        .set_auth(Some("local-one".into()), Some(account(1)))
        .await
        .unwrap();
    assert_eq!(ids(store.get_history().await), ["first"]);
    assert_eq!(store.get_search_history().await, ["query1"]);
    assert_eq!(ids(store.get_playback_state().await.unwrap().queue), ["A"]);
    assert_eq!(
        ids(store.get_cached_collection().await.unwrap().liked_tracks),
        ["like1"]
    );
}

#[tokio::test]
async fn failed_save_never_publishes_an_uncommitted_snapshot() {
    let dir = Fixture::new("failed-write");
    let store = dir.open();
    std::fs::write(dir.data().join("profiles"), b"not a directory").unwrap();
    assert!(store.push_history(track("failed")).await.is_err());
    assert!(store.get_history().await.is_empty());
}

#[tokio::test]
async fn protected_session_migrates_and_signout_survives_restart() {
    // A fake opaque store tests the boundary, not the Android Keystore itself.
    #[derive(Default)]
    struct FakeVault(std::sync::Mutex<String>);
    impl ym_core::storage::CredentialVault for FakeVault {
        fn seal(&self, s: &str) -> std::io::Result<String> {
            *self.0.lock().unwrap() = s.to_owned();
            Ok("opaque".into())
        }
        fn open(&self, s: &str) -> std::io::Result<String> {
            assert_eq!(s, "opaque");
            Ok(self.0.lock().unwrap().clone())
        }
    }
    let dir = Fixture::new("migration");
    std::fs::create_dir_all(dir.data()).unwrap();
    let legacy = dir.data().join("auth.json");
    std::fs::write(
        &legacy,
        serde_json::to_vec(&serde_json::json!({"oauth_token":"test-only", "account":account(42)}))
            .unwrap(),
    )
    .unwrap();
    let vault = Arc::new(FakeVault::default());
    let open = || AppStorage::with_vault(dir.data(), dir.music(), Some(vault.clone())).unwrap();
    assert_eq!(open().get_cached_account().await.uid, Some(42));
    assert!(!legacy.exists());
    assert_eq!(
        std::fs::read_to_string(dir.data().join("session.enc")).unwrap(),
        "opaque"
    );
    let restarted = open();
    assert_eq!(restarted.get_token().await.as_deref(), Some("test-only"));
    restarted.set_auth(None, None).await.unwrap();
    assert_eq!(open().get_token().await, None);
}

#[tokio::test]
async fn web_assets_share_a_private_origin() {
    let dir = Fixture::new("assets");
    let engine = ym_core::start_engine(dir.data(), dir.music(), 0)
        .await
        .unwrap();
    let base = engine.base_url;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    for resource in [
        "",
        "styles.css",
        "app.js",
        "shader.js",
        "device-login.js",
        "effects.js",
        "glass/pill.png",
        "glass/round.png",
        "glass/panel.png",
        "api/bootstrap",
    ] {
        let response = client
            .get(format!("{base}/{resource}"))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200, "{resource}");
        assert_eq!(response.headers()["referrer-policy"], "no-referrer");
        assert!(!response.bytes().await.unwrap().is_empty());
    }
    for origin in ["null", "http://localhost:3000", "http://127.0.0.1:1"] {
        let response = client
            .post(format!("{base}/api/auth/logout"))
            .header("origin", origin)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 403);
    }
}

#[test]
fn track_covers_use_yandex_cdn_and_fall_back_to_album() {
    let mut raw = serde_json::json!({"id":"12","title":"Test","coverUri":"https://other.invalid/bad",
        "albums":[{"coverUri":"//avatars.mds.yandex.net/get-music-content/123/key/200x200"}]});
    for value in [
        "",
        "http://avatars.yandex.net.evil.invalid/x/%%",
        "https://avatars.yandex.net/../x",
    ] {
        raw["coverUri"] = value.into();
        let track = ym_core::yandex_api::parse_track(&raw).unwrap();
        assert_eq!(
            track.cover_uri.as_deref(),
            Some("avatars.mds.yandex.net/get-music-content/123/key/%%")
        );
    }
    raw["coverUri"] = "https://avatars.yandex.net/get-music-content/123/key/%25%25".into();
    assert_eq!(
        ym_core::yandex_api::parse_track(&raw)
            .unwrap()
            .cover_uri
            .as_deref(),
        Some("avatars.yandex.net/get-music-content/123/key/%%")
    );
}

#[tokio::test]
async fn home_preview_is_per_profile_and_drops_radio_session() {
    let f = Fixture::new("home");
    let store = f.open();
    let feed = ym_core::models::HomeFeed {
        chart_title: "A".into(),
        vibe_session_id: Some("session".into()),
        vibe_batch_id: Some("batch".into()),
        ..Default::default()
    };
    store.save_home(Some(10), feed).await.unwrap();
    assert!(store.cached_home(None).await.is_none());
    assert!(store.cached_home(Some(20)).await.is_none());
    let saved = store.cached_home(Some(10)).await.unwrap();
    assert_eq!(saved.chart_title, "A");
    assert!(saved.vibe_session_id.is_none() && saved.vibe_batch_id.is_none());
}

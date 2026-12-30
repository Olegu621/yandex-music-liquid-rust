pub mod crypto;
pub mod downloader;
pub mod models;
pub mod musixmatch;
pub mod palette;
pub mod server;
pub mod storage;
pub mod ui_assets;
pub mod yandex_api;

use server::{build_router, AppState};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::net::TcpListener;

pub struct EngineHandle {
    pub port: u16,
    pub base_url: String,
    pub state: Arc<AppState>,
}

/// Boots the local Rust HTTP + WebSocket + AES-CTR Audio Proxy engine on `127.0.0.1:<bind_port>`.
/// Pass `bind_port = 0` on Android to claim an ephemeral free localhost port automatically.
pub async fn start_engine(
    data_dir: PathBuf,
    music_dir: PathBuf,
    bind_port: u16,
) -> Result<EngineHandle, std::io::Error> {
    start_with_vault(data_dir, music_dir, bind_port, None).await
}

pub async fn start_with_vault(
    data_dir: PathBuf,
    music_dir: PathBuf,
    bind_port: u16,
    vault: Option<Arc<dyn storage::CredentialVault>>,
) -> std::io::Result<EngineHandle> {
    let storage = storage::AppStorage::with_vault(data_dir, music_dir, vault)?;
    let state = AppState::from_storage(storage);
    let addr = SocketAddr::from(([127, 0, 0, 1], bind_port));
    let listener = TcpListener::bind(addr).await?;
    let actual_port = listener.local_addr()?.port();

    // An unguessable, process-local capability for WebView and MediaPlayer.
    let prefix = format!("/{}/", hex::encode(rand::random::<[u8; 32]>()));
    let authority = format!("127.0.0.1:{actual_port}");
    let base_url = format!("http://{authority}{}", prefix.trim_end_matches('/'));
    let origin = format!("http://{authority}");
    let policy = format!(
        "default-src 'self'; connect-src 'self' ws://{authority}; img-src 'self' data: blob: https://avatars.yandex.net https://avatars.mds.yandex.net https://avatars.mds.yandex.ru; \
         style-src 'self' 'unsafe-inline'; frame-src 'none'; frame-ancestors 'none'; \
         base-uri 'none'; form-action 'none'"
    )
    .parse::<axum::http::HeaderValue>()
    .expect("valid policy");
    let app = axum::Router::new()
        .nest(&prefix, build_router(state.clone()))
        .layer(axum::middleware::from_fn(
            move |req: axum::extract::Request, next: axum::middleware::Next| {
                let host_ok = req
                    .headers()
                    .get("host")
                    .is_some_and(|v| v == authority.as_str());
                let trusted = req
                    .headers()
                    .get("origin")
                    .is_none_or(|v| v == origin.as_str());
                let policy = policy.clone();
                async move {
                    use axum::http::{HeaderValue, StatusCode};
                    use axum::response::IntoResponse;
                    if !host_ok || !trusted {
                        return StatusCode::FORBIDDEN.into_response();
                    }
                    let mut res = next.run(req).await;
                    let headers = res.headers_mut();
                    headers.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
                    headers.insert(
                        "x-content-type-options",
                        HeaderValue::from_static("nosniff"),
                    );
                    headers.insert("content-security-policy", policy);
                    if !headers.contains_key("cache-control") {
                        headers.insert("cache-control", HeaderValue::from_static("no-store"));
                    }
                    res
                }
            },
        ));
    tokio::spawn(async move {
        if let Err(err) = axum::serve(listener, app).await {
            tracing::error!("ym-core server error: {}", err);
        }
    });

    Ok(EngineHandle {
        port: actual_port,
        base_url,
        state,
    })
}

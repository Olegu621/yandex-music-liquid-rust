use jni::objects::{GlobalRef, JObject, JValue};
use jni::objects::{JClass, JString};
use jni::sys::{jint, jstring};
use std::io;
use ym_core::storage::CredentialVault;

struct AndroidVault(jni::JavaVM, GlobalRef);

impl AndroidVault {
    fn invoke(&self, method: &str, value: &str) -> io::Result<String> {
        let mut env = self.0.attach_current_thread().map_err(io::Error::other)?;
        let result = env.with_local_frame(8, |env| -> jni::errors::Result<String> {
            let input = env.new_string(value)?;
            let out = env
                .call_method(
                    self.1.as_obj(),
                    method,
                    "(Ljava/lang/String;)Ljava/lang/String;",
                    &[JValue::Object(&input)],
                )?
                .l()?;
            let text = JString::from(out);
            let result: String = env.get_string(&text)?.into();
            Ok(result)
        });
        if result.is_err() {
            let _ = env.exception_clear();
        }
        result.map_err(io::Error::other)
    }
}
impl CredentialVault for AndroidVault {
    fn seal(&self, s: &str) -> io::Result<String> {
        self.invoke("seal", s)
    }
    fn open(&self, s: &str) -> io::Result<String> {
        self.invoke("open", s)
    }
}

use jni::JNIEnv;
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};
use tokio::runtime::Runtime;
use ym_core::server::AppState;

struct AndroidEngine {
    runtime: Runtime,
    port: u16,
    base_url: String,
    state: Arc<AppState>,
}

static ENGINE: OnceLock<AndroidEngine> = OnceLock::new();

#[no_mangle]
pub extern "system" fn Java_ru_olegu621_yandexmusic_RustBridge_nativeStartEngine(
    mut env: JNIEnv,
    _class: JClass,
    data_dir: JString,
    music_dir: JString,
    vault: JObject,
) -> jint {
    android_logger::init_once(
        android_logger::Config::default()
            .with_max_level(log::LevelFilter::Info)
            .with_tag("YandexMusicRust"),
    );

    if let Some(existing) = ENGINE.get() {
        return existing.port as jint;
    }

    let data_str: String = match env.get_string(&data_dir) {
        Ok(s) => s.into(),
        Err(_) => return -1,
    };
    let music_str: String = match env.get_string(&music_dir) {
        Ok(s) => s.into(),
        Err(_) => return -2,
    };

    let rt = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .max_blocking_threads(4)
        .thread_stack_size(512 * 1024)
        .thread_name("ym-rust")
        .enable_all()
        .build()
    {
        Ok(r) => r,
        Err(e) => {
            log::error!("Failed to build Tokio runtime: {}", e);
            return -3;
        }
    };

    let (Ok(vm), Ok(reference)) = (env.get_java_vm(), env.new_global_ref(vault)) else {
        return -5;
    };
    let handle = match rt.block_on(ym_core::start_with_vault(
        PathBuf::from(data_str),
        PathBuf::from(music_str),
        0,
        Some(Arc::new(AndroidVault(vm, reference))),
    )) {
        Ok(h) => h,
        Err(e) => {
            log::error!("Failed to start Rust engine: {}", e);
            return -4;
        }
    };

    let port = handle.port;
    log::info!("Yandex Music Rust engine listening on 127.0.0.1:{}", port);

    let _ = ENGINE.set(AndroidEngine {
        runtime: rt,
        base_url: handle.base_url,
        port,
        state: handle.state,
    });

    port as jint
}

#[no_mangle]
pub extern "system" fn Java_ru_olegu621_yandexmusic_RustBridge_nativeBaseUrl(
    env: JNIEnv,
    _class: JClass,
) -> jstring {
    ENGINE
        .get()
        .and_then(|e| env.new_string(&e.base_url).ok())
        .map(JString::into_raw)
        .unwrap_or(std::ptr::null_mut())
}

#[no_mangle]
pub extern "system" fn Java_ru_olegu621_yandexmusic_RustBridge_nativeTrimMemory(
    _env: JNIEnv,
    _class: JClass,
) {
    if let Some(engine) = ENGINE.get() {
        let state = engine.state.clone();
        engine.runtime.spawn(async move {
            state.trim_ram_caches().await;
        });
    }
}

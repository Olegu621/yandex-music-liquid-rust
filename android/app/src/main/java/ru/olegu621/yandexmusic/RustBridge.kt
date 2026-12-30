package ru.olegu621.yandexmusic

object RustBridge {
    init {
        System.loadLibrary("ym_liquid")
    }

    external fun nativeStartEngine(dataDir: String, musicDir: String, vault: SessionVault): Int
    external fun nativeBaseUrl(): String?
    external fun nativeTrimMemory()
}

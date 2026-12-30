plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "ru.olegu621.yandexmusic"
    compileSdk = 34

    defaultConfig {
        applicationId = "ru.olegu621.yandexmusic"
        minSdk = 26
        targetSdk = 34
        versionCode = 105
        versionName = "1.0.5-rust"

        ndk {
            abiFilters += listOf("arm64-v8a", "armeabi-v7a")
        }
    }

    signingConfigs {
        create("release") {
            storeFile = System.getenv("YM_KEYSTORE")?.takeIf { it.isNotBlank() }?.let { rootProject.file(it) }
            storePassword = System.getenv("YM_KS_PASS")
            keyAlias = System.getenv("YM_KEY_ALIAS") ?: "ymrust"
            keyPassword = System.getenv("YM_KEY_PASS") ?: storePassword
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            isShrinkResources = false
            signingConfig = signingConfigs.getByName("release")
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
        debug {
            applicationIdSuffix = ".debug"
            versionNameSuffix = "-debug"
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    packaging {
        jniLibs {
            useLegacyPackaging = true
        }
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.media:media:1.7.0")
    implementation("androidx.webkit:webkit:1.12.1")
}

// Release tasks must not silently produce a debug-signed or unsigned package.
val requireReleaseCredentials by tasks.registering {
    doLast {
        val key = android.signingConfigs.getByName("release")
        check(key.storeFile?.isFile == true && !key.storePassword.isNullOrBlank() &&
            !key.keyPassword.isNullOrBlank() && !key.keyAlias.isNullOrBlank()) {
            "Release requires YM_KEYSTORE, YM_KS_PASS and a valid key alias."
        }
    }
}
tasks.configureEach {
    if (name == "preReleaseBuild") dependsOn(requireReleaseCredentials)
}

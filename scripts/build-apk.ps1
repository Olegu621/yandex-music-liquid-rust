param(
    [ValidateSet('Debug', 'Release')][string]$Variant = 'Debug',
    [switch]$OptimizeNative,
    [switch]$Offline,
    [switch]$Lint
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$android = Join-Path $root 'android'
$sdk = $env:ANDROID_HOME
if (-not $sdk) { $sdk = $env:ANDROID_SDK_ROOT }
if (-not $sdk -or -not (Test-Path -LiteralPath $sdk)) { throw 'Set ANDROID_HOME to the Android SDK path.' }
if (-not $env:JAVA_HOME -or -not (Test-Path -LiteralPath "$env:JAVA_HOME\bin\java.exe")) { throw 'Set JAVA_HOME to JDK 17.' }
$ndk = $env:ANDROID_NDK_HOME
if (-not $ndk) {
    $ndk = (Get-ChildItem -LiteralPath "$sdk\ndk" -Directory | Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1).FullName
}
$bin = Join-Path $ndk 'toolchains\llvm\prebuilt\windows-x86_64\bin'
if (-not (Test-Path -LiteralPath "$bin\llvm-ar.exe")) { throw 'Set ANDROID_NDK_HOME to an installed NDK.' }
if ($Variant -eq 'Release' -and (-not $env:YM_KEYSTORE -or -not $env:YM_KS_PASS)) { throw 'Set YM_KEYSTORE and YM_KS_PASS for Release.' }
$env:ANDROID_HOME = $sdk
$env:ANDROID_SDK_ROOT = $sdk
$env:PATH = "$env:USERPROFILE\.cargo\bin;$bin;$env:JAVA_HOME\bin;$env:PATH"
$env:CC_aarch64_linux_android = "$bin\aarch64-linux-android26-clang.cmd"
$env:CC_armv7_linux_androideabi = "$bin\armv7a-linux-androideabi26-clang.cmd"
$env:AR_aarch64_linux_android = "$bin\llvm-ar.exe"
$env:AR_armv7_linux_androideabi = "$bin\llvm-ar.exe"
$env:CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER = $env:CC_aarch64_linux_android
$env:CARGO_TARGET_ARMV7_LINUX_ANDROIDEABI_LINKER = $env:CC_armv7_linux_androideabi
$env:CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS = '-C link-arg=-Wl,-z,max-page-size=16384 -C link-arg=-Wl,-z,common-page-size=16384'
$target = Join-Path $root 'target'
$profile = $Variant.ToLowerInvariant()
$cargoArgs = @('build','--locked','--target-dir',$target,'-p','ym-android','--target','aarch64-linux-android','--target','armv7-linux-androideabi')
$gradleArgs = @('-p',$android,":app:assemble$Variant")
$nativeProfile = if ($Variant -eq 'Release' -or $OptimizeNative) { 'release' } else { 'debug' }
if ($nativeProfile -eq 'release') { $cargoArgs += '--release' }
if ($Offline) { $cargoArgs += '--offline'; $gradleArgs += '--offline' }
if ($Lint) { $gradleArgs += ":app:lint$Variant" }

Push-Location $root
try {
    & cargo @cargoArgs
    if ($LASTEXITCODE -ne 0) { throw 'Cargo build failed.' }
    $targets = @{ 'arm64-v8a' = 'aarch64-linux-android'; 'armeabi-v7a' = 'armv7-linux-androideabi' }
    foreach ($abi in $targets.Keys) {
        $lib = Join-Path $target "$($targets[$abi])\$nativeProfile\libym_liquid.so"
        if ($abi -eq 'arm64-v8a') {
            $segments = & "$bin\llvm-readelf.exe" -lW $lib
            if ($LASTEXITCODE -ne 0) { throw 'Could not read ELF headers.' }
            $loads = @($segments | Where-Object { $_ -match '^\s*LOAD\s' })
            if (-not $loads.Count) { throw 'Missing LOAD segments.' }
            foreach ($line in $loads) {
                if ([Convert]::ToUInt64(($line.Trim() -split '\s+')[-1], 16) -lt 16384) { throw '16 KB ELF alignment required.' }
            }
        }
        $dest = New-Item -ItemType Directory -Force -Path "$android\app\src\main\jniLibs\$abi"
        Copy-Item -LiteralPath $lib -Destination $dest.FullName -Force
    }
    & "$android\gradlew.bat" @gradleArgs
    if ($LASTEXITCODE -ne 0) { throw 'Gradle build failed.' }
    $out = Join-Path $root "YandexMusic-Rust-LiquidGlass-$profile.apk"
    Copy-Item -LiteralPath "$android\app\build\outputs\apk\$profile\app-$profile.apk" -Destination $out -Force
    Write-Host "APK: $out"
} finally {
    Pop-Location
}

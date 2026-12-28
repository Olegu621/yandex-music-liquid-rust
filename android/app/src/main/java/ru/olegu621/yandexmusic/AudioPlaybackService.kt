package ru.olegu621.yandexmusic

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaPlayer
import android.media.PlaybackParams
import android.media.audiofx.Equalizer
import android.media.audiofx.LoudnessEnhancer
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Binder
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.support.v4.media.MediaMetadataCompat
import android.support.v4.media.session.MediaSessionCompat
import android.support.v4.media.session.PlaybackStateCompat
import androidx.core.app.NotificationCompat
import androidx.media.app.NotificationCompat.MediaStyle
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.util.concurrent.Executors

class AudioPlaybackService : Service() {

    companion object {
        const val CHANNEL_ID = "ym_rust_playback"
        const val DL_CHANNEL_ID = "ym_rust_downloads"
        const val NOTIF_ID = 4201
        const val DL_NOTIF_ID = 4202
        const val EXTRA_OPEN_PLAYER = "open_player"

        const val ACTION_PLAY_PAUSE = "ru.olegu621.yandexmusic.PLAY_PAUSE"
        const val ACTION_NEXT = "ru.olegu621.yandexmusic.NEXT"
        const val ACTION_PREV = "ru.olegu621.yandexmusic.PREV"
        const val ACTION_LIKE = "ru.olegu621.yandexmusic.LIKE"
        const val ACTION_STOP = "ru.olegu621.yandexmusic.STOP"
    }

    data class QueueTrack(
        val id: String,
        val title: String,
        val artist: String,
        val album: String,
        val coverUrl: String,
        val durationMs: Long,
        var liked: Boolean
    )

    interface PlaybackListener {
        fun onStateChanged(
            playing: Boolean,
            buffering: Boolean,
            positionMs: Long,
            durationMs: Long,
            speed: Float
        )
        fun onTransportAction(action: String)
        fun onNativeTrackSwitch(trackId: String, queueIndex: Int, liked: Boolean)
        fun onNativeLikeChanged(trackId: String, liked: Boolean)
        fun onPlaybackError(message: String)
        fun onSleepTimerUpdate(remainingSec: Int)
    }

    inner class LocalBinder : Binder() {
        fun service(): AudioPlaybackService = this@AudioPlaybackService
    }

    private val binder = LocalBinder()
    private val mainHandler = Handler(Looper.getMainLooper())
    private val ioExecutor = Executors.newFixedThreadPool(2)

    private var listener: PlaybackListener? = null
    @Volatile
    private var uiActive: Boolean = false
    private var mediaPlayer: MediaPlayer? = null
    private var nextMediaPlayer: MediaPlayer? = null
    private var nextPreparedTrackId: String = ""
    private var nextPreparedIndex: Int = -1
    private var nextPreparedGen: Long = -1L

    private var equalizer: Equalizer? = null
    private var loudnessEnhancer: LoudnessEnhancer? = null
    private lateinit var mediaSession: MediaSessionCompat
    private lateinit var audioManager: AudioManager
    private var focusRequest: AudioFocusRequest? = null

    private var engineBaseUrl: String = ""
    private var queue: MutableList<QueueTrack> = mutableListOf()
    private var queueIndex: Int = -1
    private var repeatMode: String = "off"
    private var vibeMode: Boolean = false
    private var vibeSessionId: String = ""
    private var vibeSeed: String = ""
    @Volatile
    private var vibeRefilling: Boolean = false

    private var currentTrackId: String = ""
    private var currentTitle: String = "Яндекс Музыка"
    private var currentArtist: String = ""
    private var currentAlbum: String = ""
    private var currentArt: Bitmap? = null
    private var currentLiked: Boolean = false
    private var expectedDurationMs: Long = 0L
    private var isPrepared: Boolean = false
    private var isBuffering: Boolean = false
    private var playGeneration: Long = 0L
    private var consecutiveErrors: Int = 0

    private var pendingEqBands: IntArray = intArrayOf(0, 0, 0, 0, 0)
    private var eqEnabled: Boolean = true
    private var loudnessNormEnabled: Boolean = false
    private var playbackSpeed: Float = 1.0f
    private var crossfadeMs: Int = 0
    private var pausedByTransientFocus: Boolean = false

    // Native background download monitor (updates DL_NOTIF_ID even when screen is off & WebView paused)
    @Volatile
    private var dlMonitorRunning: Boolean = false
    private val dlMonitorRunnable: Runnable = object : Runnable {
        override fun run() {
            if (!dlMonitorRunning || engineBaseUrl.isEmpty()) return
            val base = engineBaseUrl
            ioExecutor.execute {
                try {
                    val conn = (URL("$base/api/downloads/active").openConnection() as HttpURLConnection).apply {
                        connectTimeout = 4000
                        readTimeout = 4000
                    }
                    val body = if (conn.responseCode in 200..299) {
                        conn.inputStream.bufferedReader().use { it.readText() }
                    } else ""
                    conn.disconnect()
                    if (body.isNotEmpty()) {
                        val obj = JSONObject(body)
                        val count = obj.optInt("count", 0)
                        val items = obj.optJSONArray("items")
                        val first = if (items != null && items.length() > 0) items.optJSONObject(0) else null
                        val title = first?.optString("title", "Трек") ?: ""
                        val pct = Math.round((first?.optDouble("progress", 0.0) ?: 0.0) * 100.0).toInt()
                        mainHandler.post {
                            updateDownloadNotification(count, title, pct)
                            if (count > 0 && dlMonitorRunning) {
                                mainHandler.postDelayed(this@AudioPlaybackService.dlMonitorRunnable, 1200L)
                            } else {
                                dlMonitorRunning = false
                            }
                        }
                        return@execute
                    }
                } catch (_: Exception) {}
                mainHandler.post { dlMonitorRunning = false }
            }
        }
    }

    // Native background sleep timer (immune to WebView pause on locked screen)
    private var sleepDeadlineElapsedMs: Long = 0L
    private val sleepCheckRunnable = object : Runnable {
        override fun run() {
            if (sleepDeadlineElapsedMs <= 0L) return
            val leftMs = sleepDeadlineElapsedMs - SystemClock.elapsedRealtime()
            if (leftMs <= 0L) {
                sleepDeadlineElapsedMs = 0L
                fadeOutAndPause()
                if (uiActive) listener?.onSleepTimerUpdate(0)
            } else {
                if (uiActive) listener?.onSleepTimerUpdate(((leftMs + 999) / 1000).toInt())
                mainHandler.postDelayed(this, 1000L)
            }
        }
    }

    private val noisyReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent?.action == AudioManager.ACTION_AUDIO_BECOMING_NOISY) {
                pausedByTransientFocus = false
                pause()
            }
        }
    }

    private val focusListener = AudioManager.OnAudioFocusChangeListener { change ->
        when (change) {
            AudioManager.AUDIOFOCUS_LOSS -> {
                pausedByTransientFocus = false
                pause()
            }
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> {
                if (isPrepared && mediaPlayer?.isPlaying == true) {
                    pausedByTransientFocus = true
                    pause()
                }
            }
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> {
                try { mediaPlayer?.setVolume(0.25f, 0.25f) } catch (_: Exception) {}
            }
            AudioManager.AUDIOFOCUS_GAIN -> {
                try { mediaPlayer?.setVolume(1.0f, 1.0f) } catch (_: Exception) {}
                if (pausedByTransientFocus) {
                    pausedByTransientFocus = false
                    resume()
                }
            }
        }
    }

    private var tickerRunning = false
    private val progressTicker = object : Runnable {
        override fun run() {
            val mp = mediaPlayer
            val active = isPrepared && (mp?.isPlaying == true) && uiActive && listener != null
            if (!active) {
                tickerRunning = false
                return
            }
            notifyState()
            mainHandler.postDelayed(this, 500L)
        }
    }

    private fun startProgressTicker() {
        if (tickerRunning) return
        if (!isPrepared || mediaPlayer?.isPlaying != true || !uiActive || listener == null) return
        tickerRunning = true
        mainHandler.postDelayed(progressTicker, 500L)
    }

    private fun stopProgressTicker() {
        tickerRunning = false
        mainHandler.removeCallbacks(progressTicker)
    }

    override fun onCreate() {
        super.onCreate()
        audioManager = getSystemService(Context.AUDIO_SERVICE) as AudioManager
        createChannels()

        mediaSession = MediaSessionCompat(this, "YandexMusicRustSession").apply {
            setCallback(object : MediaSessionCompat.Callback() {
                override fun onPlay() {
                    if (mediaPlayer == null && queue.isNotEmpty()) {
                        val idx = queueIndex.coerceIn(0, queue.lastIndex)
                        playQueueIndexNatively(idx)
                    } else {
                        resume()
                    }
                }
                override fun onPause() = pause()
                override fun onSkipToNext() = handleTransportCommand("next")
                override fun onSkipToPrevious() = handleTransportCommand("prev")
                override fun onSeekTo(pos: Long) = seekTo(pos)
                override fun onStop() = stopPlaybackAndNotification()
            })
            isActive = true
        }

        val noisyFilter = IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(noisyReceiver, noisyFilter, Context.RECEIVER_NOT_EXPORTED)
        } else {
            registerReceiver(noisyReceiver, noisyFilter)
        }
    }

    override fun onBind(intent: Intent?): IBinder = binder

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_PLAY_PAUSE -> togglePlayPause()
            ACTION_NEXT -> handleTransportCommand("next")
            ACTION_PREV -> handleTransportCommand("prev")
            ACTION_LIKE -> handleLikeToggleFromNotification()
            ACTION_STOP -> stopPlaybackAndNotification()
        }
        return START_NOT_STICKY
    }

    fun setListener(l: PlaybackListener?, active: Boolean) {
        listener = l
        uiActive = active && l != null
        if (!uiActive) {
            stopProgressTicker()
        } else {
            if (currentTrackId.isNotEmpty()) {
                l?.onNativeTrackSwitch(currentTrackId, queueIndex, currentLiked)
            }
            notifyState()
            if (sleepDeadlineElapsedMs > 0L) {
                val left = ((sleepDeadlineElapsedMs - SystemClock.elapsedRealtime()).coerceAtLeast(0L) + 999) / 1000
                l?.onSleepTimerUpdate(left.toInt())
            }
            startProgressTicker()
        }
    }

    fun setUiActive(active: Boolean) {
        setListener(listener, active)
    }

    fun isActivelyPlaying(): Boolean = isPrepared && (mediaPlayer?.isPlaying == true)

    fun startBackgroundDownloadMonitor(baseUrl: String) {
        if (baseUrl.isNotEmpty()) engineBaseUrl = baseUrl.trimEnd('/')
        if (dlMonitorRunning) return
        dlMonitorRunning = true
        mainHandler.removeCallbacks(dlMonitorRunnable)
        mainHandler.postDelayed(dlMonitorRunnable, 500L)
    }

    fun syncQueue(
        baseUrl: String,
        queueJson: String,
        index: Int,
        repeat: String,
        isVibe: Boolean,
        sessionId: String,
        seed: String
    ) {
        if (baseUrl.isNotEmpty()) engineBaseUrl = baseUrl.trimEnd('/')
        repeatMode = repeat
        vibeMode = isVibe
        vibeSessionId = sessionId
        vibeSeed = seed
        queueIndex = index
        try {
            val arr = JSONArray(queueJson)
            val parsed = ArrayList<QueueTrack>(arr.length())
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                parsed.add(
                    QueueTrack(
                        id = o.optString("id"),
                        title = o.optString("title", "Трек"),
                        artist = o.optString("artist", ""),
                        album = o.optString("album", ""),
                        coverUrl = o.optString("coverUrl", ""),
                        durationMs = o.optLong("durationMs", 0L),
                        liked = o.optBoolean("liked", false)
                    )
                )
            }
            queue = parsed
            if (queueIndex in queue.indices) {
                currentTrackId = queue[queueIndex].id
                currentLiked = queue[queueIndex].liked
                currentAlbum = queue[queueIndex].album
            }
            // Refresh gapless next player if queue order changed while playing
            if (isPrepared && mediaPlayer?.isPlaying == true) {
                scheduleGaplessNext(playGeneration)
            }
        } catch (_: Exception) {
        }
    }

    fun setCurrentTrackLiked(trackId: String, liked: Boolean) {
        for (q in queue) {
            if (q.id == trackId) q.liked = liked
        }
        if (trackId == currentTrackId) {
            currentLiked = liked
            if (mediaPlayer != null) updateMediaSessionAndNotification()
        }
    }

    fun setRepeatMode(repeat: String) {
        repeatMode = repeat
        if (repeatMode == "one") {
            releaseNextPlayer()
            try { mediaPlayer?.setNextMediaPlayer(null) } catch (_: Exception) {}
        } else if (isPrepared && mediaPlayer?.isPlaying == true) {
            scheduleGaplessNext(playGeneration)
        }
    }

    fun setCrossfadeMs(ms: Int) {
        crossfadeMs = ms.coerceIn(0, 6000)
        if (crossfadeMs > 0) {
            releaseNextPlayer()
            try { mediaPlayer?.setNextMediaPlayer(null) } catch (_: Exception) {}
        }
    }

    fun setSleepTimerMinutes(minutes: Int) {
        mainHandler.removeCallbacks(sleepCheckRunnable)
        if (minutes <= 0) {
            sleepDeadlineElapsedMs = 0L
            if (uiActive) listener?.onSleepTimerUpdate(0)
        } else {
            sleepDeadlineElapsedMs = SystemClock.elapsedRealtime() + minutes * 60_000L
            if (uiActive) listener?.onSleepTimerUpdate(minutes * 60)
            mainHandler.postDelayed(sleepCheckRunnable, 1000L)
        }
    }

    private fun fadeOutAndPause() {
        val mp = mediaPlayer ?: return
        if (!isPrepared || !mp.isPlaying) return
        val steps = 12
        var step = 0
        val fadeTask = object : Runnable {
            override fun run() {
                if (mediaPlayer !== mp || !isPrepared) return
                step++
                val vol = (1f - step.toFloat() / steps).coerceAtLeast(0f)
                try { mp.setVolume(vol, vol) } catch (_: Exception) {}
                if (step < steps) {
                    mainHandler.postDelayed(this, 100L)
                } else {
                    pause()
                    try { mp.setVolume(1f, 1f) } catch (_: Exception) {}
                }
            }
        }
        mainHandler.post(fadeTask)
    }

    private fun fadeInPlayer(mp: MediaPlayer) {
        if (crossfadeMs <= 0) return
        val durationMs = minOf(crossfadeMs / 2, 1200).coerceAtLeast(300)
        val steps = 10
        val stepDelay = (durationMs / steps).toLong().coerceAtLeast(30L)
        var step = 0
        try { mp.setVolume(0.15f, 0.15f) } catch (_: Exception) {}
        val task = object : Runnable {
            override fun run() {
                if (mediaPlayer !== mp || !isPrepared) return
                step++
                val vol = (0.15f + 0.85f * (step.toFloat() / steps)).coerceAtMost(1f)
                try { mp.setVolume(vol, vol) } catch (_: Exception) {}
                if (step < steps) mainHandler.postDelayed(this, stepDelay)
            }
        }
        mainHandler.postDelayed(task, stepDelay)
    }

    private fun handleTransportCommand(action: String) {
        if (uiActive && listener != null) {
            listener?.onTransportAction(action)
            return
        }
        when (action) {
            "ended" -> {
                if (repeatMode == "one" && mediaPlayer != null && isPrepared) {
                    restartCurrentTrack()
                    return
                }
                advanceNativeQueue(+1)
            }
            "next" -> advanceNativeQueue(+1)
            "prev" -> {
                val pos = if (isPrepared) (mediaPlayer?.currentPosition ?: 0) else 0
                if (pos > 3500) {
                    seekTo(0L)
                } else {
                    advanceNativeQueue(-1)
                }
            }
        }
    }

    private fun maybeRefillVibeNatively() {
        if (!vibeMode || vibeRefilling || engineBaseUrl.isEmpty()) return
        if (queueIndex < queue.size - 2) return
        vibeRefilling = true
        val base = engineBaseUrl
        val sid = vibeSessionId
        val seed = vibeSeed
        val recent = queue.subList(maxOf(0, queueIndex - 4), minOf(queue.size, queueIndex + 1))
            .joinToString(",") { it.id }

        ioExecutor.execute {
            try {
                val qs = StringBuilder("?")
                if (recent.isNotEmpty()) qs.append("last=").append(URLEncoder.encode(recent, "UTF-8")).append("&")
                if (sid.isNotEmpty()) qs.append("sessionId=").append(URLEncoder.encode(sid, "UTF-8")).append("&")
                if (seed.isNotEmpty()) qs.append("seed=").append(URLEncoder.encode(seed, "UTF-8")).append("&")
                val conn = (URL("$base/api/vibe$qs").openConnection() as HttpURLConnection).apply {
                    connectTimeout = 10000
                    readTimeout = 15000
                }
                val body = if (conn.responseCode in 200..299) {
                    conn.inputStream.bufferedReader().use { it.readText() }
                } else ""
                conn.disconnect()
                if (body.isNotEmpty()) {
                    val obj = JSONObject(body)
                    val newSid = obj.optString("sessionId", sid)
                    val tracks = obj.optJSONArray("tracks")
                    val fresh = mutableListOf<QueueTrack>()
                    if (tracks != null) {
                        for (i in 0 until tracks.length()) {
                            val t = tracks.optJSONObject(i) ?: continue
                            val id = t.optString("id")
                            if (id.isEmpty()) continue
                            val artistsArr = t.optJSONArray("artists")
                            val artistName = buildString {
                                if (artistsArr != null) {
                                    for (j in 0 until artistsArr.length()) {
                                        if (j > 0) append(", ")
                                        append(artistsArr.optJSONObject(j)?.optString("name", "") ?: "")
                                    }
                                }
                            }.ifEmpty { "Неизвестный исполнитель" }
                            val albumsArr = t.optJSONArray("albums")
                            val albumTitle = if (albumsArr != null && albumsArr.length() > 0) {
                                albumsArr.optJSONObject(0)?.optString("title", "") ?: ""
                            } else ""
                            val coverUri = t.optString("coverUri", "").replace(Regex("^https?://"), "")
                            val coverUrl = if (coverUri.isNotEmpty()) "$base/cover/600x600/$coverUri" else ""
                            fresh.add(
                                QueueTrack(
                                    id = id,
                                    title = t.optString("title", "Трек"),
                                    artist = artistName,
                                    album = albumTitle,
                                    coverUrl = coverUrl,
                                    durationMs = t.optLong("durationMs", 0L),
                                    liked = t.optBoolean("liked", false)
                                )
                            )
                        }
                    }
                    if (fresh.isNotEmpty()) {
                        mainHandler.post {
                            if (newSid.isNotEmpty()) vibeSessionId = newSid
                            val existing = queue.map { it.id }.toHashSet()
                            for (item in fresh) {
                                if (existing.add(item.id)) queue.add(item)
                            }
                        }
                    }
                }
            } catch (_: Exception) {
            } finally {
                vibeRefilling = false
            }
        }
    }

    private fun advanceNativeQueue(delta: Int) {
        if (queue.isEmpty()) return
        val nextIdx = when {
            delta > 0 -> {
                if (queueIndex + 1 < queue.size) queueIndex + 1
                else if (repeatMode == "all") 0
                else return
            }
            else -> {
                if (queueIndex > 0) queueIndex - 1
                else 0
            }
        }
        playQueueIndexNatively(nextIdx)
    }

    private fun playQueueIndexNatively(targetIdx: Int) {
        if (targetIdx !in queue.indices) return
        queueIndex = targetIdx
        val tr = queue[targetIdx]
        currentTrackId = tr.id
        currentLiked = tr.liked
        currentAlbum = tr.album
        val base = engineBaseUrl
        if (base.isEmpty()) return

        val gen = ++playGeneration
        releaseNextPlayer()
        isBuffering = true
        currentTitle = tr.title
        currentArtist = tr.artist
        currentArt = null
        expectedDurationMs = tr.durationMs
        updateMediaSessionAndNotification()
        maybeRefillVibeNatively()

        val net = detectNetworkHint()
        ioExecutor.execute {
            try {
                val metaUrl = URL("$base/api/stream-meta/${tr.id}?net=$net")
                val conn = (metaUrl.openConnection() as HttpURLConnection).apply {
                    connectTimeout = 10000
                    readTimeout = 15000
                }
                val body = if (conn.responseCode in 200..299) {
                    conn.inputStream.bufferedReader().use { it.readText() }
                } else ""
                conn.disconnect()
                if (body.isEmpty()) {
                    mainHandler.post {
                        if (gen == playGeneration && consecutiveErrors < 3) {
                            consecutiveErrors++
                            advanceNativeQueue(+1)
                        }
                    }
                    return@execute
                }
                val json = JSONObject(body)
                val streamRel = json.optString("streamUrl", "")
                if (streamRel.isEmpty()) return@execute
                val isPreview = json.optBoolean("isPreview", false)
                val dur = if (isPreview) 30_000L else tr.durationMs
                val fullStream = if (streamRel.startsWith("http")) streamRel else "$base$streamRel"

                if (targetIdx + 1 < queue.size) {
                    try {
                        val pfConn = (URL("$base/api/prefetch/${queue[targetIdx + 1].id}?net=$net")
                            .openConnection() as HttpURLConnection).apply {
                            requestMethod = "POST"
                            connectTimeout = 3000
                            readTimeout = 3000
                        }
                        pfConn.responseCode
                        pfConn.disconnect()
                    } catch (_: Exception) {}
                }

                mainHandler.post {
                    if (gen != playGeneration) return@post
                    playStreamInternal(tr.id, fullStream, tr.title, tr.artist, tr.album, tr.coverUrl, dur, tr.liked, gen)
                    if (uiActive) {
                        listener?.onNativeTrackSwitch(tr.id, queueIndex, tr.liked)
                    }
                }
            } catch (_: Exception) {
                mainHandler.post {
                    if (gen == playGeneration) {
                        isBuffering = false
                        notifyState()
                    }
                }
            }
        }
    }

    /**
     * Pre-prepares the next track in a secondary MediaPlayer and binds `setNextMediaPlayer`
     * for true 0.0ms gapless playback transitions (when crossfade == 0 and repeat != "one").
     */
    private fun scheduleGaplessNext(expectedGen: Long) {
        if (crossfadeMs > 0 || repeatMode == "one" || engineBaseUrl.isEmpty()) return
        val nextIdx = when {
            queueIndex + 1 < queue.size -> queueIndex + 1
            repeatMode == "all" && queue.size > 1 -> 0
            else -> return
        }
        val nextTrack = queue[nextIdx]
        if (nextPreparedTrackId == nextTrack.id && nextPreparedGen == expectedGen && nextMediaPlayer != null) {
            return
        }
        releaseNextPlayer()
        val base = engineBaseUrl
        val net = detectNetworkHint()

        mainHandler.postDelayed({
            if (expectedGen != playGeneration || !isPrepared || mediaPlayer == null) return@postDelayed
            ioExecutor.execute {
                try {
                    val conn = (URL("$base/api/stream-meta/${nextTrack.id}?net=$net")
                        .openConnection() as HttpURLConnection).apply {
                        connectTimeout = 8000
                        readTimeout = 10000
                    }
                    val body = if (conn.responseCode in 200..299) {
                        conn.inputStream.bufferedReader().use { it.readText() }
                    } else ""
                    conn.disconnect()
                    if (body.isEmpty()) return@execute
                    val rel = JSONObject(body).optString("streamUrl", "")
                    if (rel.isEmpty()) return@execute
                    val url = if (rel.startsWith("http")) rel else "$base$rel"

                    mainHandler.post {
                        if (expectedGen != playGeneration || !isPrepared || mediaPlayer == null) return@post
                        releaseNextPlayer()
                        val nmp = MediaPlayer().apply {
                            setWakeMode(applicationContext, PowerManager.PARTIAL_WAKE_LOCK)
                            setAudioAttributes(
                                AudioAttributes.Builder()
                                    .setUsage(AudioAttributes.USAGE_MEDIA)
                                    .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                                    .build()
                            )
                            setOnPreparedListener { readyNext ->
                                if (expectedGen != playGeneration || mediaPlayer == null || repeatMode == "one") {
                                    try { readyNext.release() } catch (_: Exception) {}
                                    return@setOnPreparedListener
                                }
                                try {
                                    mediaPlayer?.setNextMediaPlayer(readyNext)
                                    nextMediaPlayer = readyNext
                                    nextPreparedTrackId = nextTrack.id
                                    nextPreparedIndex = nextIdx
                                    nextPreparedGen = expectedGen
                                } catch (_: Exception) {
                                    try { readyNext.release() } catch (_: Exception) {}
                                }
                            }
                            setOnErrorListener { mpErr, _, _ ->
                                try { mpErr.release() } catch (_: Exception) {}
                                if (nextMediaPlayer === mpErr) {
                                    nextMediaPlayer = null
                                    nextPreparedTrackId = ""
                                }
                                true
                            }
                            try {
                                setDataSource(url)
                                prepareAsync()
                            } catch (_: Exception) {
                                try { release() } catch (_: Exception) {}
                            }
                        }
                        // Hold reference only after prepared or via nextMediaPlayer cleanup
                        if (nextMediaPlayer == null && nextPreparedTrackId.isEmpty()) {
                            nextMediaPlayer = nmp
                            nextPreparedTrackId = nextTrack.id
                            nextPreparedIndex = nextIdx
                            nextPreparedGen = expectedGen
                        }
                    }
                } catch (_: Exception) {}
            }
        }, 1600L)
    }

    private fun promoteGaplessNext(): Boolean {
        val nmp = nextMediaPlayer ?: return false
        val idx = nextPreparedIndex
        if (idx !in queue.indices || repeatMode == "one") {
            releaseNextPlayer()
            return false
        }
        val tr = queue[idx]
        val gen = ++playGeneration

        // Detach old player without touching the already-started gapless next player
        val oldMp = mediaPlayer
        nextMediaPlayer = null
        nextPreparedTrackId = ""
        nextPreparedIndex = -1
        nextPreparedGen = -1L

        try { oldMp?.release() } catch (_: Exception) {}

        mediaPlayer = nmp
        queueIndex = idx
        currentTrackId = tr.id
        currentTitle = tr.title
        currentArtist = tr.artist
        currentAlbum = tr.album
        currentLiked = tr.liked
        currentArt = null
        expectedDurationMs = tr.durationMs
        isPrepared = true
        isBuffering = false
        consecutiveErrors = 0

        nmp.setOnCompletionListener {
            if (gen != playGeneration) return@setOnCompletionListener
            onTrackCompleted(gen)
        }
        nmp.setOnErrorListener { _, what, extra ->
            if (gen != playGeneration) return@setOnErrorListener true
            isPrepared = false
            isBuffering = false
            stopProgressTicker()
            notifyState()
            if (uiActive && listener != null) {
                listener?.onPlaybackError("Ошибка аудио ($what/$extra)")
            } else if (consecutiveErrors < 3) {
                consecutiveErrors++
                advanceNativeQueue(+1)
            }
            true
        }

        attachAudioEffects(nmp.audioSessionId)
        applyPlaybackSpeed(nmp)
        updateMediaSessionAndNotification()
        notifyState()
        startProgressTicker()

        if (uiActive) {
            listener?.onNativeTrackSwitch(tr.id, queueIndex, tr.liked)
        }
        loadArtworkAsync(tr.coverUrl, gen)
        maybeRefillVibeNatively()
        scheduleGaplessNext(gen)
        return true
    }

    private fun onTrackCompleted(gen: Long) {
        if (gen != playGeneration) return
        // If gapless nextMediaPlayer was already chained and started by Android, promote it cleanly!
        if (nextMediaPlayer != null && nextPreparedGen == gen && repeatMode != "one") {
            if (promoteGaplessNext()) return
        }
        stopProgressTicker()
        updateMediaSessionAndNotification()
        notifyState()
        handleTransportCommand("ended")
    }

    private fun handleLikeToggleFromNotification() {
        val tid = currentTrackId
        if (tid.isEmpty()) return
        val targetLiked = !currentLiked
        if (uiActive && listener != null) {
            listener?.onTransportAction("like")
            return
        }
        val base = engineBaseUrl
        if (base.isEmpty()) return
        ioExecutor.execute {
            try {
                val conn = (URL("$base/api/likes/$tid").openConnection() as HttpURLConnection).apply {
                    requestMethod = if (targetLiked) "POST" else "DELETE"
                    connectTimeout = 8000
                    readTimeout = 8000
                }
                val ok = conn.responseCode in 200..299
                conn.disconnect()
                if (ok) {
                    mainHandler.post {
                        setCurrentTrackLiked(tid, targetLiked)
                        if (uiActive) listener?.onNativeLikeChanged(tid, targetLiked)
                    }
                }
            } catch (_: Exception) {}
        }
    }

    fun playStream(
        trackId: String,
        url: String,
        title: String,
        artist: String,
        album: String,
        coverUrl: String,
        durationMs: Long,
        liked: Boolean
    ) {
        val gen = ++playGeneration
        playStreamInternal(trackId, url, title, artist, album, coverUrl, durationMs, liked, gen)
    }

    private fun playStreamInternal(
        trackId: String,
        url: String,
        title: String,
        artist: String,
        album: String,
        coverUrl: String,
        durationMs: Long,
        liked: Boolean,
        gen: Long
    ) {
        currentTrackId = trackId
        currentTitle = title
        currentArtist = artist
        currentAlbum = album
        currentLiked = liked
        expectedDurationMs = durationMs
        currentArt = null
        isPrepared = false
        isBuffering = true
        pausedByTransientFocus = false

        requestAudioFocus()
        releasePlayer()

        val mp = MediaPlayer().apply {
            setWakeMode(applicationContext, PowerManager.PARTIAL_WAKE_LOCK)
            setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                    .build()
            )
            setOnPreparedListener { player ->
                if (gen != playGeneration) {
                    try { player.release() } catch (_: Exception) {}
                    return@setOnPreparedListener
                }
                isPrepared = true
                isBuffering = false
                consecutiveErrors = 0
                attachAudioEffects(player.audioSessionId)
                applyPlaybackSpeed(player)
                player.start()
                fadeInPlayer(player)
                updateMediaSessionAndNotification()
                notifyState()
                startProgressTicker()
                scheduleGaplessNext(gen)
            }
            setOnCompletionListener { onTrackCompleted(gen) }
            setOnErrorListener { _, what, extra ->
                if (gen != playGeneration) return@setOnErrorListener true
                isPrepared = false
                isBuffering = false
                stopProgressTicker()
                notifyState()
                if (uiActive && listener != null) {
                    listener?.onPlaybackError("Ошибка аудио ($what/$extra)")
                } else if (consecutiveErrors < 3) {
                    consecutiveErrors++
                    advanceNativeQueue(+1)
                }
                true
            }
            try {
                setDataSource(url)
                prepareAsync()
            } catch (_: Exception) {
                isPrepared = false
                isBuffering = false
                if (uiActive) listener?.onPlaybackError("Не удалось открыть аудиопоток")
            }
        }
        mediaPlayer = mp

        updateMediaSessionAndNotification()
        notifyState()
        loadArtworkAsync(coverUrl, gen)
    }

    private fun loadArtworkAsync(coverUrl: String, gen: Long) {
        if (coverUrl.isEmpty()) return
        ioExecutor.execute {
            val bmp = try {
                URL(coverUrl).openStream().use { BitmapFactory.decodeStream(it) }
            } catch (_: Exception) {
                null
            }
            mainHandler.post {
                if (gen != playGeneration) return@post
                currentArt = bmp
                updateMediaSessionAndNotification()
            }
        }
    }

    fun restartCurrentTrack() {
        val mp = mediaPlayer ?: return
        if (!isPrepared) return
        try {
            mp.seekTo(0)
            if (!mp.isPlaying) {
                requestAudioFocus()
                applyPlaybackSpeed(mp)
                mp.start()
            }
            updateMediaSessionAndNotification()
            notifyState()
            startProgressTicker()
        } catch (_: Exception) {}
    }

    fun togglePlayPause() {
        val mp = mediaPlayer
        if (mp == null) {
            if (queue.isNotEmpty()) playQueueIndexNatively(queueIndex.coerceIn(0, queue.lastIndex))
            return
        }
        if (!isPrepared) return
        if (mp.isPlaying) {
            pausedByTransientFocus = false
            pause()
        } else {
            resume()
        }
    }

    fun pause() {
        val mp = mediaPlayer ?: return
        if (isPrepared && mp.isPlaying) {
            mp.pause()
            stopProgressTicker()
            updateMediaSessionAndNotification()
            notifyState()
        }
    }

    fun resume() {
        val mp = mediaPlayer ?: return
        if (isPrepared && !mp.isPlaying) {
            requestAudioFocus()
            applyPlaybackSpeed(mp)
            mp.start()
            updateMediaSessionAndNotification()
            notifyState()
            startProgressTicker()
        }
    }

    fun seekTo(ms: Long) {
        val mp = mediaPlayer ?: return
        if (isPrepared) {
            mp.seekTo(ms.coerceAtLeast(0L).toInt())
            updateMediaSessionAndNotification()
            notifyState()
        }
    }

    fun setPlaybackSpeed(speed: Float) {
        playbackSpeed = speed.coerceIn(0.5f, 2.0f)
        val mp = mediaPlayer ?: return
        if (isPrepared) {
            applyPlaybackSpeed(mp)
            updateMediaSessionAndNotification()
            notifyState()
        }
    }

    fun stopPlaybackAndNotification() {
        pausedByTransientFocus = false
        setSleepTimerMinutes(0)
        pause()
        stopProgressTicker()
        releaseNextPlayer()
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_REMOVE)
            } else {
                @Suppress("DEPRECATION")
                stopForeground(true)
            }
        } catch (_: Exception) {}
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.cancel(NOTIF_ID)
        notifyState()
    }

    fun updateDownloadNotification(activeCount: Int, title: String, progressPct: Int) {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (activeCount <= 0) {
            nm.cancel(DL_NOTIF_ID)
            return
        }
        val notif = NotificationCompat.Builder(this, DL_CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setContentTitle("Скачивание ($activeCount)")
            .setContentText(title)
            .setProgress(100, progressPct.coerceIn(0, 100), progressPct <= 0)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .build()
        nm.notify(DL_NOTIF_ID, notif)
    }

    private fun applyPlaybackSpeed(mp: MediaPlayer) {
        try {
            val wasPlaying = mp.isPlaying
            val params: PlaybackParams = mp.playbackParams
            params.speed = playbackSpeed
            mp.playbackParams = params
            if (!wasPlaying && mp.isPlaying) {
                mp.pause()
            }
        } catch (_: Exception) {
        }
    }

    fun setEqualizerBands(bandsDb: IntArray) {
        pendingEqBands = bandsDb
        applyEqualizerBands()
    }

    fun setEqualizerEnabled(enabled: Boolean) {
        eqEnabled = enabled
        try { equalizer?.enabled = enabled } catch (_: Exception) {}
    }

    fun setLoudnessNorm(enabled: Boolean) {
        loudnessNormEnabled = enabled
        try {
            loudnessEnhancer?.apply {
                setTargetGain(if (enabled) 350 else 0)
                this.enabled = enabled
            }
        } catch (_: Exception) {}
    }

    private fun attachAudioEffects(sessionId: Int) {
        try {
            equalizer?.release()
            equalizer = Equalizer(0, sessionId).apply { enabled = eqEnabled }
            applyEqualizerBands()
        } catch (_: Exception) {
            equalizer = null
        }

        try {
            loudnessEnhancer?.release()
            loudnessEnhancer = LoudnessEnhancer(sessionId).apply {
                setTargetGain(if (loudnessNormEnabled) 350 else 0)
                enabled = loudnessNormEnabled
            }
        } catch (_: Exception) {
            loudnessEnhancer = null
        }
    }

    private fun applyEqualizerBands() {
        val eq = equalizer ?: return
        try {
            eq.enabled = eqEnabled
            val count = eq.numberOfBands.toInt()
            val range = eq.bandLevelRange
            val minMb = range[0].toInt()
            val maxMb = range[1].toInt()
            for (i in 0 until minOf(count, pendingEqBands.size)) {
                val mb = (pendingEqBands[i] * 100).coerceIn(minMb, maxMb).toShort()
                eq.setBandLevel(i.toShort(), mb)
            }
        } catch (_: Exception) {
        }
    }

    private fun detectNetworkHint(): String {
        return try {
            val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
            val net = cm.activeNetwork ?: return "offline"
            val caps = cm.getNetworkCapabilities(net) ?: return "offline"
            when {
                caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "wifi"
                caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
                else -> "wifi"
            }
        } catch (_: Exception) {
            "wifi"
        }
    }

    private fun requestAudioFocus() {
        val attrs = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
            .build()
        val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
            .setAudioAttributes(attrs)
            .setOnAudioFocusChangeListener(focusListener)
            .build()
        focusRequest = req
        audioManager.requestAudioFocus(req)
    }

    private fun notifyState() {
        if (!uiActive) return
        val l = listener ?: return
        val mp = mediaPlayer
        val playing = isPrepared && (mp?.isPlaying == true)
        val pos = if (isPrepared) (mp?.currentPosition?.toLong() ?: 0L) else 0L
        val dur = if (isPrepared) {
            val d = mp?.duration?.toLong() ?: 0L
            if (d > 0) d else expectedDurationMs
        } else {
            expectedDurationMs
        }
        l.onStateChanged(playing, isBuffering, pos, dur, playbackSpeed)
    }

    private fun updateMediaSessionAndNotification() {
        val playing = isPrepared && (mediaPlayer?.isPlaying == true)
        val pos = if (isPrepared) (mediaPlayer?.currentPosition?.toLong() ?: 0L) else 0L
        val dur = if (isPrepared && (mediaPlayer?.duration ?: 0) > 0) {
            mediaPlayer!!.duration.toLong()
        } else {
            expectedDurationMs
        }

        val pbState = PlaybackStateCompat.Builder()
            .setActions(
                PlaybackStateCompat.ACTION_PLAY or
                    PlaybackStateCompat.ACTION_PAUSE or
                    PlaybackStateCompat.ACTION_PLAY_PAUSE or
                    PlaybackStateCompat.ACTION_SKIP_TO_NEXT or
                    PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS or
                    PlaybackStateCompat.ACTION_SEEK_TO or
                    PlaybackStateCompat.ACTION_STOP
            )
            .setState(
                when {
                    isBuffering -> PlaybackStateCompat.STATE_BUFFERING
                    playing -> PlaybackStateCompat.STATE_PLAYING
                    else -> PlaybackStateCompat.STATE_PAUSED
                },
                pos,
                if (playing) playbackSpeed else 0.0f
            )
            .build()
        mediaSession.setPlaybackState(pbState)

        // Full AVRCP / Bluetooth Car Stereo & Smartwatch Metadata
        val meta = MediaMetadataCompat.Builder()
            .putString(MediaMetadataCompat.METADATA_KEY_TITLE, currentTitle)
            .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, currentArtist)
            .putString(MediaMetadataCompat.METADATA_KEY_ALBUM, currentAlbum)
            .putLong(MediaMetadataCompat.METADATA_KEY_DURATION, dur)
            .putLong(MediaMetadataCompat.METADATA_KEY_TRACK_NUMBER, (queueIndex + 1).coerceAtLeast(1).toLong())
            .putLong(MediaMetadataCompat.METADATA_KEY_NUM_TRACKS, queue.size.coerceAtLeast(1).toLong())
            .apply {
                currentArt?.let { putBitmap(MediaMetadataCompat.METADATA_KEY_ALBUM_ART, it) }
            }
            .build()
        mediaSession.setMetadata(meta)

        val notif = buildNotification(playing)
        try {
            startForeground(NOTIF_ID, notif)
        } catch (_: Exception) {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            nm.notify(NOTIF_ID, notif)
        }
    }

    private fun buildNotification(playing: Boolean): Notification {
        val tapIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(EXTRA_OPEN_PLAYER, true)
        }
        val openIntent = PendingIntent.getActivity(
            this,
            0,
            tapIntent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )

        fun actionPending(action: String, code: Int): PendingIntent {
            val i = Intent(this, AudioPlaybackService::class.java).apply { this.action = action }
            return PendingIntent.getService(
                this,
                code,
                i,
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
            )
        }

        val likeIcon = if (currentLiked) R.drawable.ic_heart_filled else R.drawable.ic_heart_outline
        val likeLabel = if (currentLiked) "Убрать лайк" else "Нравится"

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_music_note)
            .setContentTitle(currentTitle)
            .setContentText(currentArtist)
            .setLargeIcon(currentArt)
            .setContentIntent(openIntent)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(playing)
            .setOnlyAlertOnce(true)
            .addAction(likeIcon, likeLabel, actionPending(ACTION_LIKE, 4))
            .addAction(android.R.drawable.ic_media_previous, "Назад", actionPending(ACTION_PREV, 1))
            .addAction(
                if (playing) android.R.drawable.ic_media_pause else android.R.drawable.ic_media_play,
                if (playing) "Пауза" else "Играть",
                actionPending(ACTION_PLAY_PAUSE, 2)
            )
            .addAction(android.R.drawable.ic_media_next, "Далее", actionPending(ACTION_NEXT, 3))
            .addAction(R.drawable.ic_close, "Закрыть", actionPending(ACTION_STOP, 5))
            .setStyle(
                MediaStyle()
                    .setMediaSession(mediaSession.sessionToken)
                    .setShowActionsInCompactView(1, 2, 3)
            )
            .build()
    }

    private fun createChannels() {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val pb = NotificationChannel(
            CHANNEL_ID,
            "Яндекс Музыка",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "Управление воспроизведением на экране блокировки"
            setShowBadge(false)
        }
        val dl = NotificationChannel(
            DL_CHANNEL_ID,
            "Загрузки треков",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "Прогресс офлайн-загрузки треков"
            setShowBadge(false)
        }
        nm.createNotificationChannel(pb)
        nm.createNotificationChannel(dl)
    }

    private fun releaseNextPlayer() {
        try { nextMediaPlayer?.release() } catch (_: Exception) {}
        nextMediaPlayer = null
        nextPreparedTrackId = ""
        nextPreparedIndex = -1
        nextPreparedGen = -1L
    }

    private fun releasePlayer() {
        stopProgressTicker()
        releaseNextPlayer()
        try { loudnessEnhancer?.release() } catch (_: Exception) {}
        loudnessEnhancer = null
        try { equalizer?.release() } catch (_: Exception) {}
        equalizer = null
        try {
            mediaPlayer?.stop()
            mediaPlayer?.release()
        } catch (_: Exception) {}
        mediaPlayer = null
    }

    override fun onDestroy() {
        dlMonitorRunning = false
        mainHandler.removeCallbacks(dlMonitorRunnable)
        mainHandler.removeCallbacks(sleepCheckRunnable)
        stopProgressTicker()
        try { unregisterReceiver(noisyReceiver) } catch (_: Exception) {}
        focusRequest?.let { audioManager.abandonAudioFocusRequest(it) }
        releasePlayer()
        mediaSession.release()
        ioExecutor.shutdownNow()
        super.onDestroy()
    }
}

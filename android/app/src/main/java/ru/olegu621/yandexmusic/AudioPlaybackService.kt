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
import android.os.Binder
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.support.v4.media.MediaMetadataCompat
import android.support.v4.media.session.MediaSessionCompat
import android.support.v4.media.session.PlaybackStateCompat
import androidx.core.app.NotificationCompat
import androidx.media.app.NotificationCompat.MediaStyle
import java.net.URL
import java.util.concurrent.Executors

class AudioPlaybackService : Service() {

    companion object {
        const val CHANNEL_ID = "ym_rust_playback"
        const val NOTIF_ID = 4201
        const val ACTION_PLAY_PAUSE = "ru.olegu621.yandexmusic.PLAY_PAUSE"
        const val ACTION_NEXT = "ru.olegu621.yandexmusic.NEXT"
        const val ACTION_PREV = "ru.olegu621.yandexmusic.PREV"
    }

    interface PlaybackListener {
        fun onStateChanged(playing: Boolean, positionMs: Long, durationMs: Long)
        fun onTransportAction(action: String)
    }

    inner class LocalBinder : Binder() {
        fun service(): AudioPlaybackService = this@AudioPlaybackService
    }

    private val binder = LocalBinder()
    private val mainHandler = Handler(Looper.getMainLooper())
    private val ioExecutor = Executors.newSingleThreadExecutor()

    private var listener: PlaybackListener? = null
    private var mediaPlayer: MediaPlayer? = null
    private var equalizer: Equalizer? = null
    private lateinit var mediaSession: MediaSessionCompat
    private lateinit var audioManager: AudioManager
    private var focusRequest: AudioFocusRequest? = null

    private var currentTitle = "Яндекс Музыка"
    private var currentArtist = ""
    private var currentArt: Bitmap? = null
    private var expectedDurationMs: Long = 0L
    private var isPrepared = false
    private var pendingEqBands: IntArray = intArrayOf(0, 0, 0, 0, 0)
    private var playbackSpeed: Float = 1.0f

    private val noisyReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent?.action == AudioManager.ACTION_AUDIO_BECOMING_NOISY) {
                pause()
            }
        }
    }

    private val focusListener = AudioManager.OnAudioFocusChangeListener { change ->
        when (change) {
            AudioManager.AUDIOFOCUS_LOSS,
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> pause()
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> mediaPlayer?.setVolume(0.25f, 0.25f)
            AudioManager.AUDIOFOCUS_GAIN -> mediaPlayer?.setVolume(1.0f, 1.0f)
        }
    }

    private val progressTicker = object : Runnable {
        override fun run() {
            notifyState()
            mainHandler.postDelayed(this, 250)
        }
    }

    override fun onCreate() {
        super.onCreate()
        audioManager = getSystemService(Context.AUDIO_SERVICE) as AudioManager
        createChannel()

        mediaSession = MediaSessionCompat(this, "YandexMusicRustSession").apply {
            setCallback(object : MediaSessionCompat.Callback() {
                override fun onPlay() = resume()
                override fun onPause() = pause()
                override fun onSkipToNext() { listener?.onTransportAction("next") }
                override fun onSkipToPrevious() { listener?.onTransportAction("prev") }
                override fun onSeekTo(pos: Long) = seekTo(pos)
            })
            isActive = true
        }

        val noisyFilter = IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(noisyReceiver, noisyFilter, Context.RECEIVER_NOT_EXPORTED)
        } else {
            registerReceiver(noisyReceiver, noisyFilter)
        }

        mainHandler.post(progressTicker)
    }

    override fun onBind(intent: Intent?): IBinder = binder

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_PLAY_PAUSE -> togglePlayPause()
            ACTION_NEXT -> listener?.onTransportAction("next")
            ACTION_PREV -> listener?.onTransportAction("prev")
        }
        return START_NOT_STICKY
    }

    fun setListener(l: PlaybackListener?) {
        listener = l
        notifyState()
    }

    fun playStream(url: String, title: String, artist: String, coverUrl: String, durationMs: Long) {
        currentTitle = title
        currentArtist = artist
        expectedDurationMs = durationMs
        isPrepared = false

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
                isPrepared = true
                attachEqualizer(player.audioSessionId)
                applyPlaybackSpeed(player)
                player.start()
                updateMediaSessionAndNotification()
                notifyState()
            }
            setOnCompletionListener {
                updateMediaSessionAndNotification()
                listener?.onTransportAction("ended")
            }
            setOnErrorListener { _, _, _ ->
                isPrepared = false
                notifyState()
                true
            }
            try {
                setDataSource(url)
                prepareAsync()
            } catch (_: Exception) {
                isPrepared = false
            }
        }
        mediaPlayer = mp

        ioExecutor.execute {
            val bmp = try {
                URL(coverUrl).openStream().use { BitmapFactory.decodeStream(it) }
            } catch (_: Exception) {
                null
            }
            mainHandler.post {
                currentArt = bmp
                updateMediaSessionAndNotification()
            }
        }

        updateMediaSessionAndNotification()
    }

    fun togglePlayPause() {
        val mp = mediaPlayer ?: return
        if (!isPrepared) return
        if (mp.isPlaying) pause() else resume()
    }

    fun pause() {
        val mp = mediaPlayer ?: return
        if (isPrepared && mp.isPlaying) {
            mp.pause()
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
        }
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

    private fun attachEqualizer(sessionId: Int) {
        try {
            equalizer?.release()
            equalizer = Equalizer(0, sessionId).apply {
                enabled = true
            }
            applyEqualizerBands()
        } catch (_: Exception) {
            equalizer = null
        }
    }

    private fun applyEqualizerBands() {
        val eq = equalizer ?: return
        try {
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
        val mp = mediaPlayer
        val playing = isPrepared && (mp?.isPlaying == true)
        val pos = if (isPrepared) (mp?.currentPosition?.toLong() ?: 0L) else 0L
        val dur = if (isPrepared) {
            val d = mp?.duration?.toLong() ?: 0L
            if (d > 0) d else expectedDurationMs
        } else {
            expectedDurationMs
        }
        listener?.onStateChanged(playing, pos, dur)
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
                    PlaybackStateCompat.ACTION_SEEK_TO
            )
            .setState(
                if (playing) PlaybackStateCompat.STATE_PLAYING else PlaybackStateCompat.STATE_PAUSED,
                pos,
                if (playing) playbackSpeed else 0.0f
            )
            .build()
        mediaSession.setPlaybackState(pbState)

        val meta = MediaMetadataCompat.Builder()
            .putString(MediaMetadataCompat.METADATA_KEY_TITLE, currentTitle)
            .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, currentArtist)
            .putLong(MediaMetadataCompat.METADATA_KEY_DURATION, dur)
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
        val openIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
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

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_music_note)
            .setContentTitle(currentTitle)
            .setContentText(currentArtist)
            .setLargeIcon(currentArt)
            .setContentIntent(openIntent)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(playing)
            .addAction(android.R.drawable.ic_media_previous, "Назад", actionPending(ACTION_PREV, 1))
            .addAction(
                if (playing) android.R.drawable.ic_media_pause else android.R.drawable.ic_media_play,
                if (playing) "Пауза" else "Играть",
                actionPending(ACTION_PLAY_PAUSE, 2)
            )
            .addAction(android.R.drawable.ic_media_next, "Далее", actionPending(ACTION_NEXT, 3))
            .setStyle(
                MediaStyle()
                    .setMediaSession(mediaSession.sessionToken)
                    .setShowActionsInCompactView(0, 1, 2)
            )
            .build()
    }

    private fun createChannel() {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val ch = NotificationChannel(
            CHANNEL_ID,
            "Яндекс Музыка",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "Управление воспроизведением на экране блокировки"
            setShowBadge(false)
        }
        nm.createNotificationChannel(ch)
    }

    private fun releasePlayer() {
        try { equalizer?.release() } catch (_: Exception) {}
        equalizer = null
        try {
            mediaPlayer?.stop()
            mediaPlayer?.release()
        } catch (_: Exception) {}
        mediaPlayer = null
    }

    override fun onDestroy() {
        mainHandler.removeCallbacks(progressTicker)
        try { unregisterReceiver(noisyReceiver) } catch (_: Exception) {}
        focusRequest?.let { audioManager.abandonAudioFocusRequest(it) }
        releasePlayer()
        mediaSession.release()
        ioExecutor.shutdownNow()
        super.onDestroy()
    }
}

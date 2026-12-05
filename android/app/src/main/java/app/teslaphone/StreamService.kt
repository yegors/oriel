package app.teslaphone

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.Looper
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.IntentCompat
import org.json.JSONObject

/**
 * Foreground service that owns one streaming session: MediaProjection + signaling + WebRTC.
 * The session lives exactly as long as this service runs.
 */
class StreamService : Service() {

    companion object {
        private const val ACTION_START = "app.teslaphone.action.START"
        private const val ACTION_STOP = "app.teslaphone.action.STOP"
        private const val EXTRA_RESULT_CODE = "resultCode"
        private const val EXTRA_RESULT_DATA = "resultData"
        private const val EXTRA_CODE = "code"
        private const val EXTRA_HOST = "host"
        private const val CHANNEL_ID = "streaming"
        private const val NOTIFICATION_ID = 1
        private const val BYE_FLUSH_MS = 250L
        private const val STREAMING_NO_SIGNALING = "Streaming to Tesla screen (server link lost)"

        fun start(context: Context, resultCode: Int, resultData: Intent, code: String, host: String) {
            val intent = Intent(context, StreamService::class.java)
                .setAction(ACTION_START)
                .putExtra(EXTRA_RESULT_CODE, resultCode)
                .putExtra(EXTRA_RESULT_DATA, resultData)
                .putExtra(EXTRA_CODE, code)
                .putExtra(EXTRA_HOST, host)
            context.startForegroundService(intent)
        }

        fun stop(context: Context) {
            context.startService(Intent(context, StreamService::class.java).setAction(ACTION_STOP))
        }
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private lateinit var thread: HandlerThread
    private lateinit var handler: Handler

    /** Accessed on the main thread only. */
    private var current: Session? = null

    override fun onCreate() {
        super.onCreate()
        thread = HandlerThread("TeslaPhoneSession").also { it.start() }
        handler = Handler(thread.looper)
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START -> startSession(intent)
            ACTION_STOP -> {
                val s = current
                if (s != null) {
                    handler.post { s.end("Stopped", Phase.ENDED, sendBye = true) }
                } else {
                    stopSelf()
                }
            }
            else -> if (current == null) stopSelf()
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        // No delayed teardown here: quitSafely() drops messages that are not yet due.
        current?.let { s ->
            handler.post { s.end("Session ended", Phase.ENDED, sendBye = true, delayTeardown = false) }
        }
        current = null
        thread.quitSafely()
        super.onDestroy()
    }

    private fun startSession(intent: Intent) {
        val resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, 0)
        val data = IntentCompat.getParcelableExtra(intent, EXTRA_RESULT_DATA, Intent::class.java)
        val code = intent.getStringExtra(EXTRA_CODE)
        val host = intent.getStringExtra(EXTRA_HOST)
        if (data == null || code == null || host == null) {
            L.e("StreamService started without projection data")
            stopIfIdle()
            return
        }

        // 1) Foreground with mediaProjection|microphone FIRST (Android 14+ requirement).
        try {
            var types = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R &&
                checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
            ) {
                types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            }
            ServiceCompat.startForeground(this, NOTIFICATION_ID, buildNotification(), types)
        } catch (t: Throwable) {
            L.e("startForeground failed", t)
            SessionState.update(Phase.ERROR, "Could not start streaming service: ${t.message}")
            stopIfIdle()
            return
        }

        // A previous session (shouldn't happen: the UI blocks it) is torn down first.
        current?.let { old -> handler.post { old.end("Replaced by a new session", Phase.ENDED, sendBye = true) } }
        current = null

        // 2) Then the projection (the consent token is single-use on Android 14+).
        val mpm = getSystemService(MediaProjectionManager::class.java)
        val projection = try {
            mpm.getMediaProjection(resultCode, data)
        } catch (t: Throwable) {
            L.e("getMediaProjection failed", t)
            null
        }
        if (projection == null) {
            SessionState.update(Phase.ERROR, "Screen capture permission was not granted")
            stopIfIdle()
            return
        }

        val session = Session(projection, host, code)
        // 3) Callback registered before any VirtualDisplay is created (Android 14+ requirement).
        projection.registerCallback(session.projectionCallback, handler)
        current = session
        SessionState.update(Phase.CONNECTING, "Connecting to server…")
        handler.post { session.start() }
    }

    private fun stopIfIdle() {
        if (current == null) {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
            stopSelf()
        }
    }

    private fun buildNotification(): Notification {
        val nm = getSystemService(NotificationManager::class.java)
        if (nm.getNotificationChannel(CHANNEL_ID) == null) {
            nm.createNotificationChannel(
                NotificationChannel(CHANNEL_ID, getString(R.string.notif_channel), NotificationManager.IMPORTANCE_LOW),
            )
        }
        val openApp = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val stop = PendingIntent.getService(
            this,
            1,
            Intent(this, StreamService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_stream)
            .setContentTitle(getString(R.string.notif_title))
            .setContentText(getString(R.string.notif_text))
            .setContentIntent(openApp)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .addAction(0, getString(R.string.action_stop), stop)
            .build()
    }

    private fun deviceName(): String = "${Build.MANUFACTURER} ${Build.MODEL}".trim()

    /** One pairing/streaming session. All methods run on [handler]'s thread. */
    private inner class Session(
        private val projection: MediaProjection,
        private val host: String,
        private val code: String,
    ) : Signaling.Listener, WebRtcSession.Callbacks {

        private var signaling: Signaling? = null
        private var rtc: WebRtcSession? = null
        private var ending = false

        val projectionCallback = object : MediaProjection.Callback() {
            override fun onStop() {
                L.i("MediaProjection stopped")
                end("Screen sharing was stopped", Phase.ENDED, sendBye = true)
            }
        }

        fun start() {
            if (ending) return
            signaling = Signaling(host, code, deviceName(), handler, this).also { it.connect() }
        }

        /**
         * Ends the session. With [sendBye], `{"t":"bye"}` goes out on the data channel and on
         * signaling (if still up), and teardown is delayed briefly so the bye can actually leave.
         */
        fun end(message: String, phase: Phase, sendBye: Boolean, delayTeardown: Boolean = sendBye) {
            if (ending) return
            ending = true
            L.i("Ending session: $message")
            SessionState.inputEnabled = false
            SessionState.controlSink = null
            InputService.instance?.onSessionEnded()
            SessionState.update(phase, message)

            if (sendBye) {
                val bye = JSONObject().put("t", "bye")
                try {
                    rtc?.sendControl(bye)
                } catch (t: Throwable) {
                    L.w("Data channel bye failed", t)
                }
                signaling?.send(bye)
            }
            if (delayTeardown) handler.postDelayed({ teardown() }, BYE_FLUSH_MS) else teardown()
        }

        private fun teardown() {
            try {
                rtc?.close()
            } catch (t: Throwable) {
                L.e("WebRTC close failed", t)
            }
            rtc = null
            signaling?.close()
            signaling = null
            try {
                projection.unregisterCallback(projectionCallback)
                projection.stop()
            } catch (t: Throwable) {
                L.w("projection.stop failed", t)
            }

            mainHandler.post {
                if (current === this) {
                    current = null
                    ServiceCompat.stopForeground(this@StreamService, ServiceCompat.STOP_FOREGROUND_REMOVE)
                    stopSelf()
                }
            }
        }

        // --- Signaling.Listener

        override fun onOpen() {
            if (ending) return
            SessionState.update(Phase.CONNECTING, "Joining screen…")
        }

        override fun onMessage(msg: JSONObject) {
            if (ending) return
            when (msg.optString("t")) {
                "paired" -> {
                    if (rtc != null) return
                    SessionState.update(Phase.PAIRED, "Paired with screen, starting stream…")
                    val servers = WebRtcSession.parseIceServers(msg.optJSONArray("iceServers"))
                    val session = WebRtcSession(this@StreamService, handler, projection, this)
                    rtc = session
                    try {
                        session.start(servers)
                    } catch (t: Throwable) {
                        L.e("WebRTC start failed", t)
                        end("Could not start streaming: ${t.message}", Phase.ERROR, sendBye = true)
                    }
                }
                "answer" -> msg.optString("sdp").takeIf { it.isNotEmpty() }?.let { rtc?.onRemoteAnswer(it) }
                "ice" -> rtc?.onRemoteCandidate(msg.optJSONObject("candidate"))
                "bye" -> {
                    if (msg.optString("reason") == "signal-lost" && signalingLost()) return
                    end("Screen disconnected", Phase.ENDED, sendBye = false)
                }
            }
        }

        override fun onFailure(userMessage: String) {
            if (!signalingLost()) end(userMessage, Phase.ERROR, sendBye = false)
        }

        override fun onClosed() {
            if (!signalingLost()) end("Server closed the connection", Phase.ENDED, sendBye = false)
        }

        /**
         * PROTOCOL.md §3.1: once the PeerConnection has connected, the P2P link is the authority and
         * losing signaling only means no more ICE restarts. Returns true if the session survives.
         */
        private fun signalingLost(): Boolean {
            val r = rtc
            if (ending || r == null || !r.everConnected) return false
            signaling?.close()
            signaling = null
            r.onSignalingLost()
            if (SessionState.status.value.phase == Phase.STREAMING) {
                SessionState.update(Phase.STREAMING, STREAMING_NO_SIGNALING)
            }
            return true
        }

        // --- WebRtcSession.Callbacks

        override fun sendSignal(msg: JSONObject) {
            if (!ending) signaling?.send(msg)
        }

        override fun onStreaming() {
            if (ending) return
            val note = if (signaling != null) "Streaming to Tesla screen" else STREAMING_NO_SIGNALING
            SessionState.update(Phase.STREAMING, note)
        }

        override fun onPeerBye() {
            end("Screen disconnected", Phase.ENDED, sendBye = false)
        }

        override fun onReconnecting() {
            if (!ending) SessionState.update(Phase.RECONNECTING, "Connection unstable, reconnecting…")
        }

        override fun onFatal(message: String) {
            end(message, Phase.ERROR, sendBye = true)
        }

        override fun onControlChannel(open: Boolean) {
            if (ending) return
            if (open) {
                SessionState.controlSink = { json -> handler.post { if (!ending) rtc?.sendControl(json) } }
                SessionState.inputEnabled = true
                InputService.instance?.onSessionActive()
            } else {
                // Data channel closed after having been open: the session is over (§3.1).
                end("Screen disconnected", Phase.ENDED, sendBye = false)
            }
        }

        override fun onControlMessage(msg: JSONObject) {
            if (!SessionState.inputEnabled) return
            InputService.instance?.handleControl(msg)
        }
    }
}

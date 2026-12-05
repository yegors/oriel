package app.teslaphone

import android.content.Context
import android.hardware.display.DisplayManager
import android.media.projection.MediaProjection
import android.os.Handler
import android.util.Size
import android.view.Display
import org.json.JSONArray
import org.json.JSONObject
import org.webrtc.AddIceObserver
import org.webrtc.AudioSource
import org.webrtc.AudioTrack
import org.webrtc.CandidatePairChangeEvent
import org.webrtc.DataChannel
import org.webrtc.DefaultVideoDecoderFactory
import org.webrtc.DefaultVideoEncoderFactory
import org.webrtc.EglBase
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.MediaStreamTrack
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpCapabilities
import org.webrtc.RtpParameters
import org.webrtc.RtpReceiver
import org.webrtc.RtpSender
import org.webrtc.RtpTransceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.SurfaceTextureHelper
import org.webrtc.VideoSource
import org.webrtc.VideoTrack
import org.webrtc.audio.JavaAudioDeviceModule
import java.nio.ByteBuffer
import java.nio.charset.StandardCharsets

/**
 * One WebRTC peer connection to the screen. The phone is always the offerer.
 * All public methods and all internal state are confined to [handler]'s thread.
 */
class WebRtcSession(
    private val context: Context,
    private val handler: Handler,
    private val projection: MediaProjection,
    private val callbacks: Callbacks,
) {
    interface Callbacks {
        fun sendSignal(msg: JSONObject)
        fun onStreaming()
        fun onReconnecting()
        fun onFatal(message: String)
        /** Control channel opened (true) or closed after having been open (false). */
        fun onControlChannel(open: Boolean)
        /** Screen sent {"t":"bye"} on the data channel. */
        fun onPeerBye()
        /** Called on a WebRTC thread (low latency path for input). */
        fun onControlMessage(msg: JSONObject)
    }

    companion object {
        /** VirtualDisplay produces frames at the panel rate (up to 120 Hz); the encoder caps it. */
        const val FPS = 60
        const val MAX_LONG_EDGE = 1920
        const val VIDEO_MAX_BITRATE_BPS = 10_000_000
        /** Start high instead of WebRTC's ~300 kbps ramp-up; BWE still backs off on weak links. */
        const val VIDEO_START_BITRATE_BPS = 5_000_000
        const val VIDEO_MIN_BITRATE_BPS = 1_000_000
        const val AUDIO_MAX_BITRATE_BPS = 128_000
        private const val ICE_DISCONNECT_GRACE_MS = 5_000L
        private const val ICE_RESTART_RETRY_MS = 10_000L
        /** Recovery window while signaling is up (ICE restarts possible). */
        private const val ICE_GIVE_UP_MS = 30_000L
        /** Recovery window once signaling is gone (no ICE restart possible). */
        private const val ICE_GIVE_UP_NO_SIGNALING_MS = 10_000L
        private const val INITIAL_CONNECT_TIMEOUT_MS = 30_000L
        /*
         * Video and audio deliberately use DIFFERENT stream ids, so the receiver does not lip-sync
         * them. Lip-sync can only delay the earlier stream to match the later one, and the source
         * skew (e.g. YouTube delaying video to match the phone's own audio output latency) can't be
         * corrected that way. Each stream plays as early as possible; the screen applies a
         * user-tunable A/V offset instead (docs/DECISIONS.md D14).
         */
        private const val VIDEO_STREAM_ID = "phone-video"
        private const val AUDIO_STREAM_ID = "phone-audio"

        @Volatile
        private var factoryInitialized = false

        private fun ensureInitialized(context: Context) {
            if (factoryInitialized) return
            synchronized(this) {
                if (factoryInitialized) return
                PeerConnectionFactory.initialize(
                    PeerConnectionFactory.InitializationOptions.builder(context.applicationContext)
                        .createInitializationOptions(),
                )
                factoryInitialized = true
            }
        }

        fun parseIceServers(arr: JSONArray?): List<PeerConnection.IceServer> {
            val out = ArrayList<PeerConnection.IceServer>()
            if (arr != null) {
                for (i in 0 until arr.length()) {
                    val o = arr.optJSONObject(i) ?: continue
                    val urls = when (val u = o.opt("urls")) {
                        is String -> listOf(u)
                        is JSONArray -> (0 until u.length()).mapNotNull { idx ->
                            u.optString(idx).takeIf { it.isNotEmpty() }
                        }
                        else -> emptyList()
                    }.filter { it.isNotBlank() }
                    if (urls.isEmpty()) continue
                    val b = PeerConnection.IceServer.builder(urls)
                    if (o.has("username") && !o.isNull("username")) b.setUsername(o.getString("username"))
                    if (o.has("credential") && !o.isNull("credential")) b.setPassword(o.getString("credential"))
                    out += b.createIceServer()
                }
            }
            if (out.isEmpty()) {
                out += PeerConnection.IceServer.builder("stun:stun.cloudflare.com:3478").createIceServer()
            }
            return out
        }
    }

    private var closed = false

    private var eglBase: EglBase? = null
    private var playbackAudio: PlaybackAudio? = null
    private var adm: JavaAudioDeviceModule? = null
    private var factory: PeerConnectionFactory? = null
    private var surfaceTextureHelper: SurfaceTextureHelper? = null
    private var capturer: ProjectionScreenCapturer? = null
    private var videoSource: VideoSource? = null
    private var audioSource: AudioSource? = null
    private var videoTrack: VideoTrack? = null
    private var audioTrack: AudioTrack? = null
    private var pc: PeerConnection? = null
    private var videoSender: RtpSender? = null
    private var audioSender: RtpSender? = null
    private var dataChannel: DataChannel? = null

    private val pendingRemoteCandidates = ArrayList<IceCandidate>()
    private var pendingIceRestart = false
    /** True once ICE has connected at least once; from then on the P2P link is the authority. */
    var everConnected = false
        private set

    /** False once the signaling socket is gone: ICE restarts are no longer possible. */
    private var signalingUp = true
    private var controlWasOpen = false
    private var iceConnected = false
    private var troubleSince = 0L

    private var captureSize: Size = Size(0, 0)
    private var lastDisplay: Triple<Int, Int, Int>? = null

    // ---------------------------------------------------------------------------------------------
    // Lifecycle

    fun start(iceServers: List<PeerConnection.IceServer>) {
        ensureInitialized(context)

        val egl = EglBase.create()
        eglBase = egl

        val audio = PlaybackAudio(context, projection)
        playbackAudio = audio
        val module = audio.createAudioDeviceModule()
        adm = module

        val f = PeerConnectionFactory.builder()
            .setOptions(PeerConnectionFactory.Options())
            .setAudioDeviceModule(module)
            .setVideoEncoderFactory(DefaultVideoEncoderFactory(egl.eglBaseContext, true, true))
            .setVideoDecoderFactory(DefaultVideoDecoderFactory(egl.eglBaseContext))
            .createPeerConnectionFactory()
        factory = f

        // --- Video: screen capture
        val display = DisplayUtil.realSize(context)
        captureSize = DisplayUtil.captureSize(display.width, display.height, MAX_LONG_EDGE)
        lastDisplay = Triple(display.width, display.height, DisplayUtil.rotationDegrees(context))
        val sth = SurfaceTextureHelper.create("TeslaPhoneCapture", egl.eglBaseContext, true)
        surfaceTextureHelper = sth
        // isScreencast = false on purpose: libwebrtc's screencast mode prefers resolution over
        // frame rate (drops to a few fps under congestion) and uses screenshare rate control.
        // We want realtime motion (video playback, scrolling), so treat it like a camera.
        val vs = f.createVideoSource(/* isScreencast = */ false, /* alignTimestamps = */ false)
        videoSource = vs
        val cap = ProjectionScreenCapturer(projection, DisplayUtil.densityDpi(context))
        capturer = cap
        cap.initialize(sth, context.applicationContext, vs.capturerObserver)
        cap.startCapture(captureSize.width, captureSize.height, FPS)
        val vt = f.createVideoTrack("screen0", vs)
        videoTrack = vt

        // --- Audio: internal playback (no voice processing; it would wreck music)
        val audioConstraints = MediaConstraints().apply {
            for (k in listOf(
                "googEchoCancellation",
                "googAutoGainControl",
                "googNoiseSuppression",
                "googHighpassFilter",
                "googTypingNoiseDetection",
            )) {
                mandatory.add(MediaConstraints.KeyValuePair(k, "false"))
            }
        }
        val asrc = f.createAudioSource(audioConstraints)
        audioSource = asrc
        val at = f.createAudioTrack("audio0", asrc)
        audioTrack = at

        // --- Peer connection
        val rtcConfig = PeerConnection.RTCConfiguration(iceServers).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
            rtcpMuxPolicy = PeerConnection.RtcpMuxPolicy.REQUIRE
            continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
        }
        val peer = f.createPeerConnection(rtcConfig, pcObserver)
        if (peer == null) {
            fail("Could not create the WebRTC connection")
            return
        }
        pc = peer
        if (!peer.setBitrate(VIDEO_MIN_BITRATE_BPS, VIDEO_START_BITRATE_BPS, VIDEO_MAX_BITRATE_BPS)) {
            L.w("setBitrate rejected")
        }

        val videoEncoding = RtpParameters.Encoding(null, true, null).apply {
            maxBitrateBps = VIDEO_MAX_BITRATE_BPS
            maxFramerate = FPS
        }
        val vTx = peer.addTransceiver(
            vt,
            RtpTransceiver.RtpTransceiverInit(
                RtpTransceiver.RtpTransceiverDirection.SEND_ONLY,
                listOf(VIDEO_STREAM_ID),
                listOf(videoEncoding),
            ),
        )
        val aTx = peer.addTransceiver(
            at,
            RtpTransceiver.RtpTransceiverInit(
                RtpTransceiver.RtpTransceiverDirection.SEND_ONLY,
                listOf(AUDIO_STREAM_ID),
            ),
        )
        videoSender = vTx.sender
        audioSender = aTx.sender
        applyVideoCodecPreferences(f, vTx)

        val dcInit = DataChannel.Init().apply {
            negotiated = true
            id = 0
            ordered = true
        }
        val dc = peer.createDataChannel("control", dcInit)
        dataChannel = dc
        dc?.registerObserver(dcObserver)

        context.getSystemService(DisplayManager::class.java)
            ?.registerDisplayListener(displayListener, handler)

        handler.postDelayed(initialConnectTimeout, INITIAL_CONNECT_TIMEOUT_MS)
        createAndSendOffer(iceRestart = false)
    }

    fun close() {
        if (closed) return
        closed = true
        handler.removeCallbacks(initialConnectTimeout)
        handler.removeCallbacks(iceRestartTask)
        handler.removeCallbacks(giveUpTask)
        context.getSystemService(DisplayManager::class.java)?.unregisterDisplayListener(displayListener)
        playbackAudio?.release()

        dataChannel?.let {
            try {
                it.unregisterObserver()
                it.close()
                it.dispose()
            } catch (t: Throwable) {
                L.w("DataChannel dispose failed", t)
            }
        }
        dataChannel = null

        try {
            capturer?.stopCapture()
        } catch (t: Throwable) {
            L.w("stopCapture failed", t)
        }
        capturer = null

        pc?.dispose() // also disposes senders/receivers/transceivers
        pc = null
        videoSender = null
        audioSender = null
        videoTrack = null
        audioTrack = null

        audioSource?.dispose()
        audioSource = null
        videoSource?.dispose()
        videoSource = null
        surfaceTextureHelper?.dispose()
        surfaceTextureHelper = null
        factory?.dispose()
        factory = null
        adm?.release()
        adm = null
        eglBase?.release()
        eglBase = null
        pendingRemoteCandidates.clear()
        L.i("WebRTC session closed")
    }

    // ---------------------------------------------------------------------------------------------
    // Signaling input

    /** Signaling socket is gone (PROTOCOL.md §3.1): keep streaming, but no more ICE restarts. */
    fun onSignalingLost() {
        if (!signalingUp) return
        signalingUp = false
        pendingIceRestart = false
        handler.removeCallbacks(iceRestartTask)
        L.i("Signaling lost; continuing P2P-only (no ICE restarts)")
        if (troubleSince != 0L) {
            // Already recovering: shrink the window, nothing can be renegotiated any more.
            handler.removeCallbacks(giveUpTask)
            handler.postDelayed(giveUpTask, ICE_GIVE_UP_NO_SIGNALING_MS)
        }
    }

    val canSignal: Boolean get() = signalingUp

    fun onRemoteAnswer(sdp: String) {
        val peer = pc ?: return
        if (peer.signalingState() != PeerConnection.SignalingState.HAVE_LOCAL_OFFER) {
            L.w("Ignoring answer in state ${peer.signalingState()}")
            return
        }
        L.sensitive("Remote answer:\n$sdp")
        // Ask our Opus encoder for stereo / 128 kbps: libwebrtc takes the *send* parameters
        // from the remote description's fmtp.
        val munged = SdpMunger.mungeOpus(sdp)
        setRemote(peer, munged, fallback = sdp)
    }

    private fun setRemote(peer: PeerConnection, sdp: String, fallback: String?) {
        peer.setRemoteDescription(object : SdpObserverAdapter() {
            override fun onSetSuccess() {
                handler.post {
                    if (closed) return@post
                    onRemoteDescriptionSet()
                }
            }

            override fun onSetFailure(error: String?) {
                handler.post {
                    if (closed) return@post
                    if (fallback != null) {
                        L.w("setRemoteDescription (munged) failed: $error; retrying unmodified")
                        setRemote(peer, fallback, null)
                    } else {
                        fail("The screen sent an invalid answer ($error)")
                    }
                }
            }
        }, SessionDescription(SessionDescription.Type.ANSWER, sdp))
    }

    private fun onRemoteDescriptionSet() {
        val peer = pc ?: return
        for (c in pendingRemoteCandidates) addCandidate(peer, c)
        pendingRemoteCandidates.clear()
        applySenderParameters()
        if (pendingIceRestart) {
            pendingIceRestart = false
            createAndSendOffer(iceRestart = true)
        }
    }

    fun onRemoteCandidate(obj: JSONObject?) {
        val peer = pc ?: return
        if (obj == null) return
        val cand = obj.optString("candidate")
        if (cand.isEmpty()) return // end-of-candidates
        val mid = if (obj.has("sdpMid") && !obj.isNull("sdpMid")) obj.getString("sdpMid") else ""
        val index = obj.optInt("sdpMLineIndex", 0)
        val ice = IceCandidate(mid, index, cand)
        if (peer.remoteDescription == null) {
            pendingRemoteCandidates += ice
        } else {
            addCandidate(peer, ice)
        }
    }

    private fun addCandidate(peer: PeerConnection, c: IceCandidate) {
        peer.addIceCandidate(c, object : AddIceObserver {
            override fun onAddSuccess() {}
            override fun onAddFailure(error: String?) {
                L.w("addIceCandidate failed: $error")
            }
        })
    }

    // ---------------------------------------------------------------------------------------------
    // Offer / ICE restart

    private fun createAndSendOffer(iceRestart: Boolean) {
        val peer = pc ?: return
        if (!signalingUp) return
        if (peer.signalingState() != PeerConnection.SignalingState.STABLE) {
            // An offer is outstanding; do the restart once the answer arrives.
            if (iceRestart) pendingIceRestart = true
            return
        }
        val constraints = MediaConstraints()
        if (iceRestart) constraints.mandatory.add(MediaConstraints.KeyValuePair("IceRestart", "true"))
        peer.createOffer(object : SdpObserverAdapter() {
            override fun onCreateSuccess(sdp: SessionDescription?) {
                handler.post {
                    if (closed || sdp == null) return@post
                    val munged = SdpMunger.mungeOpus(sdp.description)
                    setLocalAndSend(peer, munged, fallback = sdp.description)
                }
            }

            override fun onCreateFailure(error: String?) {
                handler.post { if (!closed) fail("Could not create offer ($error)") }
            }
        }, constraints)
    }

    private fun setLocalAndSend(peer: PeerConnection, sdp: String, fallback: String?) {
        peer.setLocalDescription(object : SdpObserverAdapter() {
            override fun onSetSuccess() {
                handler.post {
                    if (closed) return@post
                    L.sensitive("Local offer:\n$sdp")
                    // Always send the munged SDP (PROTOCOL.md §4), even if we had to apply the
                    // unmodified one locally.
                    val wire = if (fallback == null) SdpMunger.mungeOpus(sdp) else sdp
                    callbacks.sendSignal(JSONObject().put("t", "offer").put("sdp", wire))
                }
            }

            override fun onSetFailure(error: String?) {
                handler.post {
                    if (closed) return@post
                    if (fallback != null) {
                        L.w("setLocalDescription (munged) failed: $error; retrying unmodified")
                        setLocalAndSend(peer, fallback, null)
                    } else {
                        fail("Could not apply local offer ($error)")
                    }
                }
            }
        }, SessionDescription(SessionDescription.Type.OFFER, sdp))
    }

    private val initialConnectTimeout = Runnable {
        if (!closed && !everConnected) fail("Could not connect to the screen (network blocked?)")
    }

    private val iceRestartTask = object : Runnable {
        override fun run() {
            if (closed || iceConnected || !signalingUp) return
            L.i("ICE restart")
            createAndSendOffer(iceRestart = true)
            handler.postDelayed(this, ICE_RESTART_RETRY_MS)
        }
    }

    private val giveUpTask = Runnable {
        if (!closed && !iceConnected) fail("Connection to the screen was lost")
    }

    private fun onIceState(state: PeerConnection.IceConnectionState) {
        L.i("ICE state $state")
        when (state) {
            PeerConnection.IceConnectionState.CONNECTED,
            PeerConnection.IceConnectionState.COMPLETED -> {
                iceConnected = true
                troubleSince = 0L
                handler.removeCallbacks(iceRestartTask)
                handler.removeCallbacks(giveUpTask)
                handler.removeCallbacks(initialConnectTimeout)
                everConnected = true
                callbacks.onStreaming()
            }

            PeerConnection.IceConnectionState.DISCONNECTED -> {
                iceConnected = false
                startTrouble()
                handler.removeCallbacks(iceRestartTask)
                if (signalingUp) handler.postDelayed(iceRestartTask, ICE_DISCONNECT_GRACE_MS)
            }

            PeerConnection.IceConnectionState.FAILED -> {
                iceConnected = false
                startTrouble()
                handler.removeCallbacks(iceRestartTask)
                if (signalingUp) handler.post(iceRestartTask)
            }

            PeerConnection.IceConnectionState.CLOSED -> fail("Connection closed")

            else -> Unit
        }
    }

    private fun startTrouble() {
        if (troubleSince != 0L) return
        troubleSince = System.currentTimeMillis()
        if (everConnected) callbacks.onReconnecting()
        handler.removeCallbacks(giveUpTask)
        handler.postDelayed(giveUpTask, if (signalingUp) ICE_GIVE_UP_MS else ICE_GIVE_UP_NO_SIGNALING_MS)
    }

    // ---------------------------------------------------------------------------------------------
    // Media configuration

    private fun applyVideoCodecPreferences(f: PeerConnectionFactory, tx: RtpTransceiver) {
        try {
            val caps = f.getRtpSenderCapabilities(MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO).codecs
            fun rank(c: RtpCapabilities.CodecCapability): Int {
                val name = c.name ?: return 9
                val params = c.parameters ?: emptyMap()
                return when {
                    name.equals("H264", ignoreCase = true) -> {
                        val pm1 = params["packetization-mode"] == "1"
                        val high = params["profile-level-id"]?.startsWith("64") == true
                        when {
                            high && pm1 -> 0
                            pm1 -> 1
                            else -> 2
                        }
                    }
                    name.equals("VP8", ignoreCase = true) -> 3
                    name.equals("rtx", true) || name.equals("red", true) ||
                        name.equals("ulpfec", true) || name.startsWith("flexfec", true) -> 5
                    else -> 4
                }
            }
            val sorted = caps.sortedBy { rank(it) }
            tx.setCodecPreferences(sorted)
            L.d("Video codec order: " + sorted.joinToString { "${it.name}${it.parameters}" })
        } catch (t: Throwable) {
            L.w("setCodecPreferences failed; using defaults", t)
        }
    }

    private fun applySenderParameters() {
        videoSender?.let { s ->
            try {
                val p = s.parameters
                // Realtime first: under congestion lower the resolution, never the frame rate.
                p.degradationPreference = RtpParameters.DegradationPreference.MAINTAIN_FRAMERATE
                for (e in p.encodings) {
                    e.maxBitrateBps = VIDEO_MAX_BITRATE_BPS
                    e.maxFramerate = FPS
                }
                if (!s.setParameters(p)) L.w("video setParameters returned false")
            } catch (t: Throwable) {
                L.w("video setParameters failed", t)
            }
        }
        audioSender?.let { s ->
            try {
                val p = s.parameters
                for (e in p.encodings) e.maxBitrateBps = AUDIO_MAX_BITRATE_BPS
                if (!s.setParameters(p)) L.w("audio setParameters returned false")
            } catch (t: Throwable) {
                L.w("audio setParameters failed", t)
            }
        }
    }

    // ---------------------------------------------------------------------------------------------
    // Control channel

    fun sendControl(msg: JSONObject) {
        val dc = dataChannel ?: return
        if (dc.state() != DataChannel.State.OPEN) return
        val bytes = msg.toString().toByteArray(StandardCharsets.UTF_8)
        dc.send(DataChannel.Buffer(ByteBuffer.wrap(bytes), false))
    }

    private fun sendScreenInfo() {
        val d = lastDisplay ?: return
        sendControl(
            JSONObject().put("t", "screen").put("w", d.first).put("h", d.second).put("rotation", d.third),
        )
    }

    private val dcObserver = object : DataChannel.Observer {
        override fun onBufferedAmountChange(previousAmount: Long) {}

        override fun onStateChange() {
            handler.post {
                if (closed) return@post
                val dc = dataChannel ?: return@post
                when (dc.state()) {
                    DataChannel.State.OPEN -> {
                        if (controlWasOpen) return@post
                        controlWasOpen = true
                        L.i("Control channel open")
                        callbacks.onControlChannel(true)
                        sendScreenInfo()
                    }
                    DataChannel.State.CLOSED, DataChannel.State.CLOSING -> {
                        if (!controlWasOpen) return@post
                        controlWasOpen = false
                        L.i("Control channel closed")
                        callbacks.onControlChannel(false)
                    }
                    else -> Unit
                }
            }
        }

        override fun onMessage(buffer: DataChannel.Buffer) {
            if (buffer.binary) return
            val data = buffer.data
            val bytes = ByteArray(data.remaining())
            data.get(bytes)
            val msg = try {
                JSONObject(String(bytes, StandardCharsets.UTF_8))
            } catch (t: Throwable) {
                return
            }
            if (msg.optString("t") == "bye") {
                handler.post { if (!closed) callbacks.onPeerBye() }
                return
            }
            callbacks.onControlMessage(msg)
        }
    }

    // ---------------------------------------------------------------------------------------------
    // Rotation / display changes

    private val displayListener = object : DisplayManager.DisplayListener {
        override fun onDisplayAdded(displayId: Int) {}
        override fun onDisplayRemoved(displayId: Int) {}
        override fun onDisplayChanged(displayId: Int) {
            if (displayId == Display.DEFAULT_DISPLAY && !closed) onDisplayMaybeChanged()
        }
    }

    private fun onDisplayMaybeChanged() {
        val size = DisplayUtil.realSize(context)
        val now = Triple(size.width, size.height, DisplayUtil.rotationDegrees(context))
        if (now == lastDisplay) return
        lastDisplay = now
        val newCapture = DisplayUtil.captureSize(size.width, size.height, MAX_LONG_EDGE)
        if (newCapture != captureSize) {
            captureSize = newCapture
            try {
                capturer?.changeCaptureFormat(newCapture.width, newCapture.height, FPS)
            } catch (t: Throwable) {
                L.e("changeCaptureFormat failed", t)
            }
        }
        L.i("Display changed: ${now.first}x${now.second} rot=${now.third}")
        sendScreenInfo()
    }

    // ---------------------------------------------------------------------------------------------

    private fun fail(message: String) {
        if (closed) return
        L.e("WebRTC failure: $message")
        callbacks.onFatal(message)
    }

    private val pcObserver = object : PeerConnection.Observer {
        override fun onSignalingChange(newState: PeerConnection.SignalingState?) {}

        override fun onIceConnectionChange(newState: PeerConnection.IceConnectionState?) {
            if (newState == null) return
            handler.post { if (!closed) onIceState(newState) }
        }

        override fun onConnectionChange(newState: PeerConnection.PeerConnectionState?) {
            if (newState == PeerConnection.PeerConnectionState.CLOSED) {
                handler.post { if (!closed) fail("Connection closed") }
            }
        }

        override fun onIceConnectionReceivingChange(receiving: Boolean) {}
        override fun onIceGatheringChange(newState: PeerConnection.IceGatheringState?) {}

        override fun onIceCandidate(candidate: IceCandidate?) {
            if (candidate == null) return
            handler.post {
                if (closed) return@post
                val c = JSONObject()
                    .put("candidate", candidate.sdp)
                    .put("sdpMid", candidate.sdpMid)
                    .put("sdpMLineIndex", candidate.sdpMLineIndex)
                callbacks.sendSignal(JSONObject().put("t", "ice").put("candidate", c))
            }
        }

        override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>?) {}

        override fun onSelectedCandidatePairChanged(event: CandidatePairChangeEvent?) {
            if (event != null) L.d("Selected pair: ${event.local?.sdp} <-> ${event.remote?.sdp}")
        }

        override fun onAddStream(stream: MediaStream?) {}
        override fun onRemoveStream(stream: MediaStream?) {}
        override fun onDataChannel(dataChannel: DataChannel?) {}
        override fun onRenegotiationNeeded() {}
        override fun onAddTrack(receiver: RtpReceiver?, mediaStreams: Array<out MediaStream>?) {}
    }
}

/** No-op base for [SdpObserver]. */
open class SdpObserverAdapter : SdpObserver {
    override fun onCreateSuccess(sdp: SessionDescription?) {}
    override fun onSetSuccess() {}
    override fun onCreateFailure(error: String?) {}
    override fun onSetFailure(error: String?) {}
}

object SdpMunger {
    // minptime/ptime 10: 10 ms Opus frames instead of 20 ms (≈10 ms less latency).
    private const val OPUS_PARAMS = "stereo=1;sprop-stereo=1;maxaveragebitrate=128000;minptime=10"
    private val OVERRIDDEN = setOf("stereo", "sprop-stereo", "maxaveragebitrate", "minptime")
    private const val PTIME_LINE = "a=ptime:10"
    private val OPUS_RTPMAP = Regex("^a=rtpmap:(\\d+) opus/48000(/\\d+)?$", RegexOption.IGNORE_CASE)

    /** Sets the Opus fmtp to include `stereo=1;sprop-stereo=1;maxaveragebitrate=128000`. */
    fun mungeOpus(sdp: String): String {
        val sep = if (sdp.contains("\r\n")) "\r\n" else "\n"
        val lines = sdp.split(sep).toMutableList()
        val opusPts = lines.mapNotNull { OPUS_RTPMAP.find(it.trim())?.groupValues?.get(1) }.toSet()
        for (pt in opusPts) {
            val fmtpIdx = lines.indexOfFirst { it.startsWith("a=fmtp:$pt ") }
            if (fmtpIdx >= 0) {
                val kept = lines[fmtpIdx].substringAfter(' ')
                    .split(';')
                    .map { it.trim() }
                    .filter { it.isNotEmpty() && it.substringBefore('=').trim().lowercase() !in OVERRIDDEN }
                lines[fmtpIdx] = "a=fmtp:$pt " + (kept + OPUS_PARAMS.split(';')).joinToString(";")
            } else {
                val rtpIdx = lines.indexOfFirst { it.startsWith("a=rtpmap:$pt ") }
                if (rtpIdx >= 0) lines.add(rtpIdx + 1, "a=fmtp:$pt $OPUS_PARAMS")
            }
        }
        // Audio is the only m-section with ptime; add it once, right after the Opus fmtp.
        if (opusPts.isNotEmpty() && lines.none { it.startsWith("a=ptime:") }) {
            val fmtpIdx = lines.indexOfFirst { it.startsWith("a=fmtp:${opusPts.first()} ") }
            if (fmtpIdx >= 0) lines.add(fmtpIdx + 1, PTIME_LINE)
        }
        return lines.joinToString(sep)
    }
}

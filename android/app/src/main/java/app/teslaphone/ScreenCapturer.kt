package app.teslaphone

import android.content.Context
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.projection.MediaProjection
import android.os.SystemClock
import android.view.Surface
import org.webrtc.CapturerObserver
import org.webrtc.SurfaceTextureHelper
import org.webrtc.ThreadUtils
import org.webrtc.TimestampAligner
import org.webrtc.VideoCapturer
import org.webrtc.VideoFrame
import org.webrtc.VideoSink

/**
 * Screen capturer on top of a [MediaProjection] owned by the caller.
 *
 * Why not org.webrtc.ScreenCapturerAndroid: it calls getMediaProjection() itself and its
 * changeCaptureFormat() releases and re-creates the VirtualDisplay. On Android 14+ (targetSdk 34+)
 * a MediaProjection may create only ONE VirtualDisplay, so rotation would crash. Here the display
 * is created once and [VirtualDisplay.resize] handles rotation; the projection is shared with
 * AudioPlaybackCapture.
 *
 * Also re-sends the last frame when the screen is static, so the encoder keeps refining quality
 * (a VirtualDisplay produces no frames while nothing changes).
 */
class ProjectionScreenCapturer(
    private val projection: MediaProjection,
    private val densityDpi: Int,
) : VideoCapturer, VideoSink {

    companion object {
        private const val IDLE_REPEAT_MS = 500L
    }

    private var helper: SurfaceTextureHelper? = null
    private var observer: CapturerObserver? = null
    private var virtualDisplay: VirtualDisplay? = null
    private var surface: Surface? = null
    private var started = false

    // Accessed only on the SurfaceTextureHelper thread.
    private var lastRawTimestampNs = Long.MIN_VALUE
    private var lastSentTimestampNs = 0L
    private var lastFrameAtMs = 0L

    private val idleRepeat = object : Runnable {
        override fun run() {
            val h = helper ?: return
            if (!started) return
            if (lastFrameAtMs != 0L && SystemClock.uptimeMillis() - lastFrameAtMs >= IDLE_REPEAT_MS) {
                h.forceFrame()
            }
            h.handler.postDelayed(this, IDLE_REPEAT_MS)
        }
    }

    override fun initialize(
        surfaceTextureHelper: SurfaceTextureHelper,
        applicationContext: Context,
        capturerObserver: CapturerObserver,
    ) {
        helper = surfaceTextureHelper
        observer = capturerObserver
    }

    @Synchronized
    override fun startCapture(width: Int, height: Int, framerate: Int) {
        val h = checkNotNull(helper) { "not initialized" }
        check(!started) { "already started" }
        h.setTextureSize(width, height)
        val s = Surface(h.surfaceTexture)
        surface = s
        virtualDisplay = projection.createVirtualDisplay(
            "TeslaPhoneCapture",
            width,
            height,
            densityDpi,
            DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
            s,
            null,
            null,
        )
        started = true
        observer?.onCapturerStarted(true)
        h.startListening(this)
        h.handler.postDelayed(idleRepeat, IDLE_REPEAT_MS)
        L.i("Capture started ${width}x$height")
    }

    @Synchronized
    override fun stopCapture() {
        val h = helper ?: return
        if (!started) return
        started = false
        ThreadUtils.invokeAtFrontUninterruptibly(h.handler, Runnable {
            h.handler.removeCallbacks(idleRepeat)
            h.stopListening()
            observer?.onCapturerStopped()
            virtualDisplay?.release()
            virtualDisplay = null
            surface?.release()
            surface = null
        })
    }

    @Synchronized
    override fun changeCaptureFormat(width: Int, height: Int, framerate: Int) {
        val h = helper ?: return
        val vd = virtualDisplay ?: return
        ThreadUtils.invokeAtFrontUninterruptibly(h.handler, Runnable {
            h.setTextureSize(width, height)
            vd.resize(width, height, densityDpi)
        })
        L.i("Capture resized ${width}x$height")
    }

    override fun dispose() {
        stopCapture()
    }

    override fun isScreencast(): Boolean = true

    // Called on the SurfaceTextureHelper thread.
    override fun onFrame(frame: VideoFrame) {
        val obs = observer ?: return
        val h = helper ?: return
        lastFrameAtMs = SystemClock.uptimeMillis()

        val raw = h.surfaceTexture.timestamp
        var ts = frame.timestampNs
        if (raw == lastRawTimestampNs) {
            // forceFrame() repeat of the previous texture: give it a fresh capture time.
            ts = TimestampAligner.getRtcTimeNanos()
        }
        lastRawTimestampNs = raw
        if (ts <= lastSentTimestampNs) ts = lastSentTimestampNs + 1_000_000L

        if (ts == frame.timestampNs) {
            obs.onFrameCaptured(frame)
        } else {
            // Same (retained-by-helper) buffer, new timestamp. Released by the helper afterwards.
            obs.onFrameCaptured(VideoFrame(frame.buffer, frame.rotation, ts))
        }
        lastSentTimestampNs = ts
    }
}

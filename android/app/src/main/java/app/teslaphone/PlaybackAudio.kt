package app.teslaphone

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioPlaybackCaptureConfiguration
import android.media.AudioRecord
import android.media.MediaRecorder
import android.media.projection.MediaProjection
import org.webrtc.audio.JavaAudioDeviceModule
import java.lang.reflect.Field
import kotlin.math.max

/**
 * Feeds internal playback audio (YouTube, X, games...) into WebRTC's audio track.
 *
 * How: WebRTC's [JavaAudioDeviceModule] owns an AudioRecord (`WebRtcAudioRecord.audioRecord`) that
 * its record thread reads 10 ms chunks from. stream-webrtc-android 1.3.10 exposes
 * `setAudioRecordDataCallback` on the builder, but it is NOT wired to the record thread (dead
 * code in that release), so instead, when the record thread starts (AudioRecordStateCallback
 * runs on that thread right before its read loop), we replace that private field with an
 * AudioRecord built from an [AudioPlaybackCaptureConfiguration] with the same rate / channels /
 * encoding, and release the mic record. From then on WebRTC reads playback-capture samples
 * directly (paced by the capture itself, which delivers silence when nothing plays).
 *
 * Privacy: the ADM's microphone mute is ON by default and only turned off after a successful
 * swap, so if anything fails we send silence, never the microphone.
 */
class PlaybackAudio(
    private val context: Context,
    private val projection: MediaProjection,
) {
    companion object {
        const val SAMPLE_RATE = 48_000
    }

    private var adm: JavaAudioDeviceModule? = null
    private var audioInput: Any? = null
    private var recordField: Field? = null

    @Volatile
    private var released = false

    fun createAudioDeviceModule(): JavaAudioDeviceModule {
        val module = JavaAudioDeviceModule.builder(context)
            .setSampleRate(SAMPLE_RATE)
            .setUseStereoInput(true)
            .setUseStereoOutput(false)
            .setAudioSource(MediaRecorder.AudioSource.MIC)
            .setUseHardwareAcousticEchoCanceler(false)
            .setUseHardwareNoiseSuppressor(false)
            .setAudioRecordErrorCallback(errorCallback)
            .setAudioRecordStateCallback(stateCallback)
            .createAudioDeviceModule()
        module.setMicrophoneMute(true)
        module.setSpeakerMute(true)
        adm = module

        try {
            val input = JavaAudioDeviceModule::class.java.getField("audioInput").get(module)
                ?: error("audioInput is null")
            val field = input.javaClass.getDeclaredField("audioRecord")
            field.isAccessible = true
            audioInput = input
            recordField = field
        } catch (t: Throwable) {
            // TODO: internal audio unavailable with this WebRTC build; video still works.
            L.e("Internal audio unavailable: cannot access WebRtcAudioRecord.audioRecord", t)
        }
        return module
    }

    fun release() {
        released = true
        adm?.setMicrophoneMute(true)
    }

    private val stateCallback = object : JavaAudioDeviceModule.AudioRecordStateCallback {
        // Runs on WebRTC's AudioRecordJavaThread, before its read loop.
        override fun onWebRtcAudioRecordStart() {
            swapToPlaybackCapture()
        }

        override fun onWebRtcAudioRecordStop() {
            adm?.setMicrophoneMute(true)
        }
    }

    private val errorCallback = object : JavaAudioDeviceModule.AudioRecordErrorCallback {
        override fun onWebRtcAudioRecordInitError(errorMessage: String) {
            L.e("Audio record init error: $errorMessage")
        }

        override fun onWebRtcAudioRecordStartError(
            errorCode: JavaAudioDeviceModule.AudioRecordStartErrorCode,
            errorMessage: String,
        ) {
            L.e("Audio record start error $errorCode: $errorMessage")
        }

        override fun onWebRtcAudioRecordError(errorMessage: String) {
            L.e("Audio record error: $errorMessage")
        }
    }

    private fun swapToPlaybackCapture() {
        val module = adm ?: return
        module.setMicrophoneMute(true)
        val field = recordField ?: return
        val input = audioInput ?: return
        if (released) return
        var playback: AudioRecord? = null
        try {
            val mic = field.get(input) as? AudioRecord ?: run {
                L.e("Internal audio: WebRTC has no AudioRecord to replace")
                return
            }
            playback = buildPlaybackRecord(mic.sampleRate, mic.channelCount, mic.audioFormat)
            playback.startRecording()
            if (playback.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
                error("playback capture did not start (state=${playback.recordingState})")
            }
            field.set(input, playback)
            try {
                mic.stop()
            } catch (_: IllegalStateException) {
            }
            mic.release()
            module.setMicrophoneMute(false)
            L.i("Internal audio capture active (${mic.sampleRate} Hz, ${mic.channelCount} ch)")
        } catch (t: Throwable) {
            try {
                playback?.release()
            } catch (_: Throwable) {
            }
            L.e("Internal audio capture failed; sending silence", t)
        }
    }

    @SuppressLint("MissingPermission")
    private fun buildPlaybackRecord(sampleRate: Int, channels: Int, encoding: Int): AudioRecord {
        check(
            context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) ==
                PackageManager.PERMISSION_GRANTED,
        ) { "RECORD_AUDIO not granted" }
        val config = AudioPlaybackCaptureConfiguration.Builder(projection)
            .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
            .addMatchingUsage(AudioAttributes.USAGE_GAME)
            .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
            .build()
        val mask = if (channels == 2) AudioFormat.CHANNEL_IN_STEREO else AudioFormat.CHANNEL_IN_MONO
        val format = AudioFormat.Builder()
            .setEncoding(encoding)
            .setSampleRate(sampleRate)
            .setChannelMask(mask)
            .build()
        val bytesPerSample = when (encoding) {
            AudioFormat.ENCODING_PCM_8BIT -> 1
            AudioFormat.ENCODING_PCM_FLOAT -> 4
            else -> 2
        }
        val tenMs = sampleRate / 100 * channels * bytesPerSample
        val minBuf = AudioRecord.getMinBufferSize(sampleRate, mask, encoding)
        val record = AudioRecord.Builder()
            .setAudioFormat(format)
            .setBufferSizeInBytes(max(minBuf * 2, tenMs * 8))
            .setAudioPlaybackCaptureConfig(config)
            .build()
        if (record.state != AudioRecord.STATE_INITIALIZED) {
            record.release()
            error("playback capture AudioRecord not initialized")
        }
        return record
    }
}

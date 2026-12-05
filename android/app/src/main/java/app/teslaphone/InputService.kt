package app.teslaphone

import android.accessibilityservice.AccessibilityService
import android.content.ComponentName
import android.content.Context
import android.media.AudioManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import org.json.JSONObject

/**
 * Injects remote input (touch, global keys, text) coming from the car screen.
 *
 * Security: every input path is gated on [SessionState.inputEnabled], which is true only while a
 * user-started streaming session has an open control channel.
 */
class InputService : AccessibilityService() {

    companion object {
        private const val IME_DEBOUNCE_MS = 200L

        @Volatile
        var instance: InputService? = null
            private set

        fun isEnabled(context: Context): Boolean {
            val me = ComponentName(context, InputService::class.java)
            val enabled = Settings.Secure.getString(
                context.contentResolver,
                Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES,
            ) ?: return false
            return enabled.split(':').any { ComponentName.unflattenFromString(it.trim()) == me }
        }
    }

    private val main = Handler(Looper.getMainLooper())
    private var gestures: GestureBuilder? = null
    private var lastImeShown: Boolean? = null

    override fun onServiceConnected() {
        super.onServiceConnected()
        gestures = GestureBuilder(this)
        instance = this
        L.i("Accessibility service connected")
    }

    override fun onUnbind(intent: android.content.Intent?): Boolean {
        instance = null
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        instance = null
        gestures?.close()
        main.removeCallbacksAndMessages(null)
        super.onDestroy()
    }

    override fun onInterrupt() {}

    // ---------------------------------------------------------------------------------------------
    // Session hooks (called from StreamService)

    /** Control channel opened: reset state and report the current IME state. */
    fun onSessionActive() {
        main.post {
            gestures?.reset()
            lastImeShown = null
            scheduleImeCheck()
        }
    }

    fun onSessionEnded() {
        main.post {
            clearPasswordBuffer()
            gestures?.reset()
            lastImeShown = null
            main.removeCallbacks(imeCheck)
        }
    }

    /** Entry point for screen -> phone control messages; may be called on any thread. */
    fun handleControl(msg: JSONObject) {
        if (!SessionState.inputEnabled) return
        main.post {
            if (!SessionState.inputEnabled) return@post
            try {
                dispatchControl(msg)
            } catch (t: Throwable) {
                L.w("Control message failed", t)
            }
        }
    }

    private fun dispatchControl(msg: JSONObject) {
        when (msg.optString("t")) {
            "touch" -> gestures?.onTouch(
                msg.optString("a"),
                msg.optInt("id", 0),
                msg.optDouble("x", Double.NaN),
                msg.optDouble("y", Double.NaN),
                msg.optDouble("ts", Double.NaN),
            )
            "key" -> onKey(msg.optString("k"))
            "text" -> insertText(msg.optString("s"))
            "textkey" -> onTextKey(msg.optString("k"))
        }
    }

    // ---------------------------------------------------------------------------------------------
    // Keys

    private fun onKey(k: String) {
        val ok = when (k) {
            "back" -> performGlobalAction(GLOBAL_ACTION_BACK)
            "home" -> performGlobalAction(GLOBAL_ACTION_HOME)
            "recents" -> performGlobalAction(GLOBAL_ACTION_RECENTS)
            "notifications" -> performGlobalAction(GLOBAL_ACTION_NOTIFICATIONS)
            "quick_settings" -> performGlobalAction(GLOBAL_ACTION_QUICK_SETTINGS)
            "lock" -> performGlobalAction(GLOBAL_ACTION_LOCK_SCREEN)
            "volume_up" -> adjustVolume(AudioManager.ADJUST_RAISE)
            "volume_down" -> adjustVolume(AudioManager.ADJUST_LOWER)
            else -> return
        }
        if (!ok) L.w("Key '$k' failed")
    }

    private fun adjustVolume(direction: Int): Boolean {
        val am = getSystemService(AudioManager::class.java) ?: return false
        am.adjustStreamVolume(AudioManager.STREAM_MUSIC, direction, AudioManager.FLAG_SHOW_UI)
        return true
    }

    // ---------------------------------------------------------------------------------------------
    // Text

    private fun focusedEditable(): AccessibilityNodeInfo? =
        findFocus(AccessibilityNodeInfo.FOCUS_INPUT)?.takeIf { it.isEditable }

    private fun currentText(node: AccessibilityNodeInfo): String =
        if (node.isShowingHintText) "" else node.text?.toString() ?: ""

    private fun setText(node: AccessibilityNodeInfo, text: String): Boolean {
        val args = Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
        }
        if (!node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)) return false
        val sel = Bundle().apply {
            putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, text.length)
            putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, text.length)
        }
        node.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, sel)
        return true
    }

    // Password fields report their text masked ("•••"), so appending to node.text would
    // corrupt them. Keep a shadow copy of what we typed into the current password field.
    // In memory only; cleared on session end and whenever the field changes or is emptied.
    private var pwNode: AccessibilityNodeInfo? = null
    private var pwBuffer = StringBuilder()

    private fun passwordBuffer(node: AccessibilityNodeInfo): StringBuilder {
        val cur = currentText(node)
        if (node != pwNode || cur.isEmpty() || cur.length != pwBuffer.length) {
            pwNode = node
            pwBuffer = StringBuilder()
            // Field already had text we don't know (typed on the phone): start from scratch.
        }
        return pwBuffer
    }

    private fun clearPasswordBuffer() {
        pwNode = null
        pwBuffer = StringBuilder()
    }

    private fun insertText(s: String) {
        if (s.isEmpty()) return
        val node = focusedEditable() ?: return
        val next = if (node.isPassword) passwordBuffer(node).append(s).toString() else currentText(node) + s
        if (!setText(node, next)) L.w("ACTION_SET_TEXT failed")
    }

    private fun onTextKey(k: String) {
        val node = focusedEditable() ?: return
        when (k) {
            "backspace" -> {
                if (node.isPassword) {
                    val buf = passwordBuffer(node)
                    if (buf.isNotEmpty()) buf.setLength(buf.offsetByCodePoints(buf.length, -1))
                    setText(node, buf.toString())
                    return
                }
                val cur = currentText(node)
                if (cur.isEmpty()) return
                setText(node, cur.substring(0, cur.offsetByCodePoints(cur.length, -1)))
            }
            "enter" -> {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    val id = AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id
                    if (!node.performAction(id)) L.w("ACTION_IME_ENTER failed")
                }
            }
        }
    }

    // ---------------------------------------------------------------------------------------------
    // IME show/hide -> screen

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event == null || !SessionState.inputEnabled) return
        when (event.eventType) {
            AccessibilityEvent.TYPE_VIEW_FOCUSED,
            AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED,
            AccessibilityEvent.TYPE_VIEW_TEXT_SELECTION_CHANGED -> scheduleImeCheck()
        }
    }

    private fun scheduleImeCheck() {
        main.removeCallbacks(imeCheck)
        main.postDelayed(imeCheck, IME_DEBOUNCE_MS)
    }

    private val imeCheck = Runnable {
        if (!SessionState.inputEnabled) return@Runnable
        val show = try {
            focusedEditable() != null
        } catch (t: Throwable) {
            false
        }
        if (show != lastImeShown) {
            lastImeShown = show
            SessionState.controlSink?.invoke(JSONObject().put("t", "ime").put("show", show))
        }
    }
}

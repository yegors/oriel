package app.teslaphone

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONObject

enum class Phase {
    IDLE,
    CONNECTING,
    PAIRED,
    STREAMING,
    RECONNECTING,
    ENDED,
    ERROR;

    val isActive: Boolean
        get() = this == CONNECTING || this == PAIRED || this == STREAMING || this == RECONNECTING
}

data class SessionStatus(val phase: Phase, val detail: String? = null)

/**
 * Process-wide session state shared by the UI, [StreamService] and [InputService].
 */
object SessionState {
    private val _status = MutableStateFlow(SessionStatus(Phase.IDLE))
    val status: StateFlow<SessionStatus> = _status.asStateFlow()

    val isActive: Boolean get() = _status.value.phase.isActive

    fun update(phase: Phase, detail: String? = null) {
        _status.value = SessionStatus(phase, detail)
    }

    /**
     * Hard security gate for [InputService]: remote input is injected only while this is true,
     * i.e. while a session started by the user has an open control channel.
     */
    @Volatile
    var inputEnabled: Boolean = false

    /** Sends a phone -> screen control message on the active session's data channel. */
    @Volatile
    var controlSink: ((JSONObject) -> Unit)? = null
}

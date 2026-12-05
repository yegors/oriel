package app.teslaphone

import android.os.Handler
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONException
import org.json.JSONObject
import java.net.UnknownHostException
import java.util.concurrent.TimeUnit

/**
 * Signaling WebSocket to `wss://<host>/ws/phone?code=...&device=...` (see docs/PROTOCOL.md).
 * All [Listener] callbacks are delivered on [handler]'s thread.
 */
class Signaling(
    private val host: String,
    private val code: String,
    private val device: String,
    private val handler: Handler,
    private val listener: Listener,
) {
    interface Listener {
        fun onOpen()
        fun onMessage(msg: JSONObject)
        /** Connection could not be established or was lost. [userMessage] is shown in the UI. */
        fun onFailure(userMessage: String)
        /** Server closed the socket. */
        fun onClosed()
    }

    companion object {
        private const val PING_INTERVAL_MS = 20_000L
        private const val MAX_MESSAGE_BYTES = 64 * 1024
    }

    private val client = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .writeTimeout(15, TimeUnit.SECONDS)
        .build()

    private var ws: WebSocket? = null

    @Volatile
    private var closedByUs = false

    @Volatile
    private var opened = false

    private val pingTask = object : Runnable {
        override fun run() {
            if (closedByUs) return
            send(JSONObject().put("t", "ping"))
            handler.postDelayed(this, PING_INTERVAL_MS)
        }
    }

    fun connect() {
        val url: HttpUrl = HttpUrl.Builder()
            .scheme("https") // OkHttp upgrades https:// to a wss:// WebSocket
            .host(host)
            .addPathSegments("ws/phone")
            .addQueryParameter("code", code)
            .addQueryParameter("device", device)
            .build()
        L.sensitive("Signaling connect $url")
        val request = Request.Builder().url(url).build()
        ws = client.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                opened = true
                handler.post {
                    if (closedByUs) return@post
                    L.i("Signaling connected")
                    listener.onOpen()
                    handler.postDelayed(pingTask, PING_INTERVAL_MS)
                }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                val msg = try {
                    JSONObject(text)
                } catch (e: JSONException) {
                    L.w("Ignoring non-JSON signaling frame")
                    return
                }
                val t = msg.optString("t")
                if (t == "pong") return
                handler.post { if (!closedByUs) listener.onMessage(msg) }
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                handler.post {
                    if (closedByUs) return@post
                    L.i("Signaling closed by server ($code)")
                    listener.onClosed()
                }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                val httpCode = response?.code
                handler.post {
                    if (closedByUs) return@post
                    L.w("Signaling failure (http=$httpCode, opened=$opened): ${t.message}")
                    listener.onFailure(describeFailure(httpCode, t))
                }
            }
        })
    }

    private fun describeFailure(httpCode: Int?, t: Throwable): String = when (httpCode) {
        404 -> "Code invalid or expired"
        429 -> "Too many attempts, wait a minute"
        400 -> "Invalid code"
        403 -> "Server refused the connection (403)"
        409, 503 -> "Server busy, try again"
        null -> when {
            opened -> "Connection to server lost"
            t is UnknownHostException -> "Server not found, check the server address"
            else -> "Can't reach server: ${t.message ?: t.javaClass.simpleName}"
        }
        else -> "Server error (HTTP $httpCode)"
    }

    fun send(msg: JSONObject): Boolean {
        val text = msg.toString()
        if (text.length > MAX_MESSAGE_BYTES) {
            L.w("Dropping oversized signaling message (${text.length} bytes)")
            return false
        }
        return ws?.send(text) ?: false
    }

    /** Closes the socket. Messages already queued with [send] are flushed before the close frame. */
    fun close() {
        if (closedByUs) return
        closedByUs = true
        handler.removeCallbacks(pingTask)
        ws?.close(1000, "bye")
        ws = null
        client.dispatcher.executorService.shutdown()
        client.connectionPool.evictAll()
    }
}

package app.teslaphone

import android.content.Context
import java.net.URI
import java.net.URISyntaxException
import java.util.Locale

object Prefs {
    private const val FILE = "tesla_phone"
    private const val KEY_HOST = "server_host"

    // Hostname only: labels of [a-z0-9-], at least one dot, no scheme/port/path.
    private val HOST_RE =
        Regex("^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$")
    private val CODE_RE = Regex("^\\d{6}$")
    private val QR_PATH_RE = Regex("^/p/(\\d{6})$")

    fun normalizeHost(raw: String): String = raw.trim().lowercase(Locale.ROOT).trimEnd('.')

    fun isValidHost(host: String): Boolean = HOST_RE.matches(host)

    fun isValidCode(code: String): Boolean = CODE_RE.matches(code)

    fun serverHost(context: Context): String {
        val stored = context.getSharedPreferences(FILE, Context.MODE_PRIVATE).getString(KEY_HOST, null)
        return stored?.takeIf { isValidHost(it) } ?: BuildConfig.SIGNAL_HOST
    }

    fun setServerHost(context: Context, host: String) {
        context.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit().putString(KEY_HOST, host).apply()
    }

    /**
     * Extracts the pairing code from a scanned QR, accepting ONLY
     * `https://<configuredHost>/p/<6 digits>` (security requirement: the QR must point at the
     * user's own server). Returns null for anything else.
     */
    fun codeFromQr(raw: String, configuredHost: String): String? {
        val uri = try {
            URI(raw.trim())
        } catch (e: URISyntaxException) {
            return null
        }
        if (!"https".equals(uri.scheme, ignoreCase = true)) return null
        if (uri.rawUserInfo != null) return null
        val host = uri.host ?: return null
        if (normalizeHost(host) != configuredHost) return null
        if (uri.port != -1 && uri.port != 443) return null
        if (uri.rawQuery != null || uri.rawFragment != null) return null
        val path = uri.rawPath ?: return null
        return QR_PATH_RE.matchEntire(path)?.groupValues?.get(1)
    }
}

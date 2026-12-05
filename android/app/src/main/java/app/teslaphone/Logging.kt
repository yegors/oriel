package app.teslaphone

import android.util.Log

internal const val TAG = "TeslaPhone"

/** Thin logging wrapper with one consistent tag. */
internal object L {
    fun d(msg: String) {
        if (BuildConfig.DEBUG) Log.d(TAG, msg)
    }

    /** For SDP, pairing codes and other sensitive payloads: debug builds only. */
    fun sensitive(msg: String) {
        if (BuildConfig.DEBUG) Log.d(TAG, msg)
    }

    fun i(msg: String) {
        Log.i(TAG, msg)
    }

    fun w(msg: String, t: Throwable? = null) {
        Log.w(TAG, msg, t)
    }

    fun e(msg: String, t: Throwable? = null) {
        Log.e(TAG, msg, t)
    }
}

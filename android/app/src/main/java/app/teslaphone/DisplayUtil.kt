package app.teslaphone

import android.content.Context
import android.graphics.Point
import android.hardware.display.DisplayManager
import android.os.Build
import android.util.Size
import android.view.Display
import android.view.WindowManager
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

object DisplayUtil {

    private fun defaultDisplay(context: Context): Display? =
        context.getSystemService(DisplayManager::class.java)?.getDisplay(Display.DEFAULT_DISPLAY)

    /** Real (full, incl. system bars) size of the default display in its current rotation. */
    fun realSize(context: Context): Size {
        val display = defaultDisplay(context) ?: return Size(1080, 2340)
        val p = Point()
        @Suppress("DEPRECATION")
        display.getRealSize(p)
        return Size(p.x, p.y)
    }

    /**
     * Current display bounds for gesture coordinate mapping. Uses WindowMetrics on API 30+
     * (as recommended), falling back to [realSize].
     */
    fun currentBounds(context: Context): Size {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            try {
                val wm = context.getSystemService(WindowManager::class.java)
                val b = wm?.currentWindowMetrics?.bounds
                if (b != null && b.width() > 0 && b.height() > 0) {
                    val real = realSize(context)
                    // Guard against stale metrics right after a rotation: orientation must match.
                    if ((b.width() > b.height()) == (real.width > real.height)) {
                        return Size(b.width(), b.height())
                    }
                    return real
                }
            } catch (t: Throwable) {
                L.w("currentWindowMetrics failed, falling back to real size", t)
            }
        }
        return realSize(context)
    }

    /** Display rotation in degrees (0, 90, 180, 270). */
    fun rotationDegrees(context: Context): Int = (defaultDisplay(context)?.rotation ?: 0) * 90

    fun densityDpi(context: Context): Int = context.resources.displayMetrics.densityDpi

    /**
     * Capture size for a display of [w]x[h]: same orientation and aspect, long edge <= [maxLongEdge].
     * Prefers 16-aligned dimensions with the exact display aspect (friendliest to HW encoders,
     * e.g. 1080x2340 -> 864x1872); otherwise falls back to even dimensions.
     */
    fun captureSize(w: Int, h: Int, maxLongEdge: Int): Size {
        if (w <= 0 || h <= 0) return Size(864, 1872)
        val longSide = max(w, h)
        val shortSide = min(w, h)
        val ratio = shortSide.toDouble() / longSide
        val portrait = h >= w

        fun oriented(l: Int, s: Int) = if (portrait) Size(s, l) else Size(l, s)

        val top = (min(maxLongEdge, longSide) / 16) * 16
        var l = top
        while (l >= top * 3 / 4 && l >= 16) {
            val s = l * ratio
            val s16 = (s / 16.0).roundToInt() * 16
            if (s16 > 0 && abs(s - s16) < 0.5) return oriented(l, s16)
            l -= 16
        }
        val scale = min(1.0, maxLongEdge.toDouble() / longSide)
        val outL = max(2, ((longSide * scale).toInt()) and 1.inv())
        val outS = max(2, ((shortSide * scale).roundToInt()) and 1.inv())
        return oriented(outL, outS)
    }
}

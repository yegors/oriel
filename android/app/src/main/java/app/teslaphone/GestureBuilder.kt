package app.teslaphone

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.graphics.Path
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.ViewConfiguration
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.roundToLong

/**
 * Turns the screen's pointer events into accessibility gestures, per PROTOCOL.md
 * "Gesture semantics (phone, v2)".
 *
 * ## Live strokes (default)
 * The finger is streamed as a chain of *continued* strokes
 * ([GestureDescription.StrokeDescription.continueStroke], `willContinue = true`):
 * - `down`  -> immediately dispatch a 1 ms stroke at the down point that "will continue" (ACTION_DOWN
 *   is injected and the pointer stays down).
 * - `move`s -> coalesced; whenever the previous dispatch has completed, dispatch one continuation from
 *   the exact end point of the previous segment through all pending points, lasting the real elapsed
 *   time between them (clamped to [SEGMENT_MIN_MS]..[SEGMENT_MAX_MS]).
 * - `up`    -> final continuation to the up point with `willContinue = false` (ACTION_UP).
 * - `cancel`-> lift at the last dispatched point (an injected pointer can only be lifted, there is no
 *   way to inject just an ACTION_CANCEL); a pointer that hasn't reached the phone yet is dropped.
 * At most one dispatch is in flight; the app on the phone sees a real-time touch, so taps, long
 * presses, drags, flings and long-press-drags are decided by the app itself.
 *
 * Why this works / what the platform does (AOSP, frameworks/base, MotionEventInjector.java and
 * GestureDescription.java,
 * https://android.googlesource.com/platform/frameworks/base/+/refs/heads/main/services/accessibility/java/com/android/server/accessibility/MotionEventInjector.java
 * https://android.googlesource.com/platform/frameworks/base/+/refs/heads/main/core/java/android/accessibilityservice/GestureDescription.java ):
 * - A stroke with `willContinue = true` never produces ACTION_UP; after the gesture completes the
 *   injector just keeps the pointer in `mLastTouchPoints` ("An injected gesture is in progress and
 *   waiting for a continuation"). There is NO timer: the pointer stays down until (a) a continuation
 *   ends it, (b) a non-continuing gesture is dispatched (-> ACTION_CANCEL, then the new gesture), or
 *   (c) any real input event reaches the input filter (`onMotionEvent` ->
 *   `cancelAnyPendingInjectedEvents` -> ACTION_CANCEL). So a held finger needs no keep-alive
 *   dispatches; the app's own long-press timer fires.
 * - `prepareToContinueOldGesture`: the first step of a continuing gesture must contain a
 *   continuation of EVERY still-down stroke, each starting exactly at the previous end point, and
 *   nothing else; otherwise the injector cancels everything and reports failure. Hence every dispatch
 *   carries a (possibly zero-movement) continuation of every held pointer, and a new finger joining
 *   held ones gets `startTime = 1` so it is not part of the first step (it then becomes
 *   ACTION_POINTER_DOWN).
 * - Touch points are `Math.round`ed to whole pixels (`getPointsForTime`), and the end-point check is
 *   an exact float compare, so all coordinates here are whole pixels.
 * - A continuation dispatched while the previous one is still running is queued after it
 *   (`mLastScheduledEventTime`); we still keep only one in flight so we can always coalesce to the
 *   newest point and react to cancellation.
 *
 * ## Fallback (v1 replay)
 * If a dispatch is rejected or cancelled (e.g. someone touched the phone), the current gesture group
 * switches to the v1 behaviour for its remainder: the rest of each pointer's path (from the last
 * point the phone actually reached) is recorded and replayed as one gesture when all pointers are up:
 * - moved < 1.5% of the screen and held < 450 ms  -> tap
 * - moved < 1.5% and held >= 450 ms               -> long press (held duration)
 * - otherwise                                      -> swipe/drag along the recorded path with the
 *   recorded timing (capped at 10 s); several pointers -> multi-stroke gesture (pinch etc.)
 *
 * Must be used on the main thread.
 */
class GestureBuilder(private val service: AccessibilityService) {

    companion object {
        /** Normalized distance (fraction of the screen) below which a pointer counts as "not moved". */
        private const val TAP_SLOP = 0.015
        private const val LONG_PRESS_MS = 450.0
        private const val MAX_TOTAL_MS = 10_000.0
        private const val MAX_TAP_DISPATCH_MS = 100L
        private const val MIN_TAP_DISPATCH_MS = 10L
        private const val MAX_SAMPLES_PER_POINTER = 1200

        /** Duration of the initial "finger down" stroke. */
        private const val DOWN_SEGMENT_MS = 1L
        private const val SEGMENT_MIN_MS = 8L
        private const val SEGMENT_MAX_MS = 50L

        /** A dispatch whose callback hasn't arrived this long after its end is treated as cancelled. */
        private const val IN_FLIGHT_GRACE_MS = 1000L

        /** Pointers per gesture group (the injector maps strokes onto pointer ids 0..9). */
        private const val MAX_POINTERS = 10
    }

    private class Sample(val x: Double, val y: Double, val t: Double)

    private class Pointer {
        val samples = ArrayList<Sample>()
        val start get() = samples.first()
        val end get() = samples.last()
        val heldMs get() = end.t - start.t

        fun add(s: Sample, thin: Boolean) {
            if (thin && samples.size >= MAX_SAMPLES_PER_POINTER) {
                // Keep the path bounded: thin out by dropping every other interior sample.
                val thinned = samples.filterIndexed { i, _ -> i == 0 || i % 2 == 1 }
                samples.clear()
                samples.addAll(thinned)
            }
            // Guard against clock weirdness: never go back in time.
            samples += if (samples.isNotEmpty() && s.t < end.t) Sample(s.x, s.y, end.t) else s
        }

        fun maxDisplacement(): Double = samples.maxOf { hypot(it.x - start.x, it.y - start.y) }

        /** Time from down until the pointer first leaves the tap slop (or total hold if never). */
        fun dwellMs(): Double {
            val s0 = start
            val firstOut = samples.firstOrNull { hypot(it.x - s0.x, it.y - s0.y) >= TAP_SLOP }
            return (firstOut?.t ?: end.t) - s0.t
        }
    }

    /**
     * One remote pointer of the current gesture group. `pointer.samples[0]` is always the point the
     * phone's pointer is at (after the last completed dispatch), or the down point before that.
     */
    private class Live(val id: Int, val pointer: Pointer) {
        /** Last completed stroke (willContinue = true); null until the down segment completed. */
        var stroke: GestureDescription.StrokeDescription? = null
        var px = 0
        var py = 0
        /** `up`/`cancel` received (or released): no more samples, lift when possible. */
        var up = false
        var downAt = 0L

        var flight: GestureDescription.StrokeDescription? = null
        var flightEndIdx = 0
        var flightPx = 0
        var flightPy = 0
    }

    private val main = Handler(Looper.getMainLooper())
    private val pointers = ArrayList<Live>()

    /** The current group failed live injection; record and replay it (v1) when all pointers are up. */
    private var fallback = false
    private var inFlight = false
    private var flightSeq = 0
    /** Bumped on every dispatch; lets a stale v1 long-press callback see it was superseded. */
    private var generation = 0

    private val flightTimeout = Runnable {
        L.w("gesture callback timed out")
        onFlightDone(flightSeq, false)
    }

    /**
     * Session started/ended: lift any finger that is still down on the phone (never leave a pointer
     * stuck) and drop everything else.
     */
    fun reset() {
        release()
        pump()
    }

    /** Service is going away: forget everything. */
    fun close() {
        main.removeCallbacksAndMessages(null)
        pointers.clear()
        fallback = false
        inFlight = false
        flightSeq++
        generation++
    }

    fun onTouch(action: String, id: Int, x: Double, y: Double, ts: Double) {
        if (!SessionState.inputEnabled) return
        if (x.isNaN() || y.isNaN() || ts.isNaN()) return
        val s = Sample(x.coerceIn(0.0, 1.0), y.coerceIn(0.0, 1.0), ts)
        val cur = pointers.firstOrNull { it.id == id && !it.up }
        when (action) {
            "down" -> {
                // Same id still down (lost "up"): end the previous one cleanly at its last point.
                cur?.let(::endPointer)
                if (pointers.size >= MAX_POINTERS) return
                if (pointers.isEmpty() && !inFlight) fallback = false // new gesture group
                pointers += Live(id, Pointer().also { it.add(s, thin = false) })
            }
            "move" -> cur?.pointer?.add(s, thin = fallback)
            "up" -> cur?.apply {
                pointer.add(s, thin = fallback)
                up = true
            }
            "cancel" -> cur?.let(::endPointer)
            else -> return
        }
        pump()
    }

    /** `cancel` / superseded pointer: lift it if it is down on the phone, otherwise forget it. */
    private fun endPointer(p: Live) {
        if (fallback || (p.stroke == null && p.flight == null)) pointers.remove(p) else p.up = true
    }

    // ---------------------------------------------------------------------------------------------
    // Live strokes

    /** Lift everything that is down on the phone; forget everything that isn't. */
    private fun release() {
        if (fallback) {
            pointers.clear()
            fallback = false
            return
        }
        val it = pointers.iterator()
        while (it.hasNext()) {
            val p = it.next()
            if (p.stroke == null && p.flight == null) {
                it.remove() // never reached the phone
                continue
            }
            p.up = true
            // Drop pending movement: lift where the pointer is (or will be after the in-flight one).
            val keep = if (p.flight != null) p.flightEndIdx + 1 else 1
            val samples = p.pointer.samples
            if (samples.size > keep) samples.subList(keep, samples.size).clear()
        }
    }

    private fun pump() {
        // Security gate: with input disabled the only thing we still do is lift held fingers.
        if (!SessionState.inputEnabled) release()
        if (fallback) {
            if (pointers.all { it.up }) {
                val done = pointers.map { it.pointer }
                pointers.clear()
                fallback = false
                dispatchReplay(done)
            }
            return
        }
        if (inFlight || pointers.isEmpty()) return

        val continuing = pointers.filter { it.stroke != null }
        val fresh = pointers.filter { it.stroke == null }
        if (fresh.isEmpty() && continuing.none { it.up || it.pointer.samples.size > 1 }) {
            return // fingers held still: nothing to do, they stay down
        }

        val bounds = DisplayUtil.currentBounds(service)
        val w = bounds.width
        val h = bounds.height
        fun px(s: Sample) = (s.x * (w - 1)).roundToInt().coerceIn(0, max(0, w - 1))
        fun py(s: Sample) = (s.y * (h - 1)).roundToInt().coerceIn(0, max(0, h - 1))

        val now = SystemClock.uptimeMillis()
        val moving = continuing.filter { it.pointer.samples.size > 1 }
        val moveMs = moving.maxOfOrNull { segmentMs(it.pointer) } ?: DOWN_SEGMENT_MS

        val builder = GestureDescription.Builder()
        var endMs = 0L
        try {
            for (p in continuing) {
                val samples = p.pointer.samples
                val path = Path().apply { moveTo(p.px.toFloat(), p.py.toFloat()) }
                var ex = p.px
                var ey = p.py
                for (i in 1 until samples.size) {
                    ex = px(samples[i])
                    ey = py(samples[i])
                    path.lineTo(ex.toFloat(), ey.toFloat())
                }
                val duration = when {
                    samples.size > 1 -> segmentMs(p.pointer)
                    // Lift without movement: keep a quick tap at least MIN_TAP_DISPATCH_MS long.
                    // >= 2 ms so it doesn't end at t = 1, where a joining finger's POINTER_DOWN is
                    // built (the injector computes that pointer index before removing lifted ones).
                    p.up -> (MIN_TAP_DISPATCH_MS - (now - p.downAt)).coerceIn(2L, MIN_TAP_DISPATCH_MS)
                    // Held still while another finger moves: zero-movement continuation.
                    else -> moveMs
                }
                val stroke = p.stroke!!.continueStroke(path, 0, duration, !p.up)
                builder.addStroke(stroke)
                p.flight = stroke
                p.flightEndIdx = samples.size - 1
                p.flightPx = ex
                p.flightPy = ey
                endMs = max(endMs, duration)
            }
            // A new finger joining held ones must not be in the first step (see class doc).
            val startMs = if (continuing.isEmpty()) 0L else 1L
            for (p in fresh) {
                val s0 = p.pointer.start
                val x = px(s0)
                val y = py(s0)
                val stroke = GestureDescription.StrokeDescription(
                    Path().apply { moveTo(x.toFloat(), y.toFloat()) }, startMs, DOWN_SEGMENT_MS, true,
                )
                builder.addStroke(stroke)
                p.flight = stroke
                p.flightEndIdx = 0
                p.flightPx = x
                p.flightPy = y
                p.downAt = now
                endMs = max(endMs, startMs + DOWN_SEGMENT_MS)
            }
        } catch (t: Throwable) {
            L.w("building live gesture failed", t)
            pointers.forEach { it.flight = null }
            goFallback()
            return
        }

        val seq = ++flightSeq
        generation++
        inFlight = true
        val ok = try {
            service.dispatchGesture(
                builder.build(),
                object : AccessibilityService.GestureResultCallback() {
                    override fun onCompleted(gestureDescription: GestureDescription?) = onFlightDone(seq, true)
                    override fun onCancelled(gestureDescription: GestureDescription?) = onFlightDone(seq, false)
                },
                main,
            )
        } catch (t: Throwable) {
            L.w("dispatchGesture failed", t)
            false
        }
        if (!ok) {
            L.w("live dispatchGesture rejected")
            onFlightDone(seq, false)
            return
        }
        if (fresh.isNotEmpty()) L.d("live down x${fresh.size} (+${continuing.size} held)")
        main.postDelayed(flightTimeout, endMs + IN_FLIGHT_GRACE_MS)
    }

    /** Real elapsed time between the phone's current point and the newest pending one, clamped. */
    private fun segmentMs(p: Pointer): Long =
        (p.end.t - p.start.t).roundToLong().coerceIn(SEGMENT_MIN_MS, SEGMENT_MAX_MS)

    private fun onFlightDone(seq: Int, completed: Boolean) {
        if (seq != flightSeq || !inFlight) return
        inFlight = false
        main.removeCallbacks(flightTimeout)
        if (!completed) {
            L.w("live gesture cancelled; replaying the rest of this gesture on up")
            pointers.forEach { it.flight = null }
            goFallback()
            return
        }
        val it = pointers.iterator()
        while (it.hasNext()) {
            val p = it.next()
            val f = p.flight ?: continue
            p.flight = null
            if (!f.willContinue()) {
                it.remove() // lifted
                continue
            }
            p.stroke = f
            p.px = p.flightPx
            p.py = p.flightPy
            // samples[0] := the point the phone's pointer is at now.
            if (p.flightEndIdx > 0) p.pointer.samples.subList(0, p.flightEndIdx).clear()
        }
        pump()
    }

    /**
     * Live injection failed: the injector has already cancelled (ACTION_CANCEL) whatever was down.
     * Keep recording; each pointer's samples (from the last point the phone reached) are replayed
     * v1-style once all pointers are up.
     */
    private fun goFallback() {
        fallback = true
        pointers.forEach { it.stroke = null }
        pump()
    }

    // ---------------------------------------------------------------------------------------------
    // v1 replay (fallback)

    private fun dispatchReplay(pointers: List<Pointer>) {
        if (pointers.isEmpty() || !SessionState.inputEnabled) return
        generation++

        val bounds = DisplayUtil.currentBounds(service)
        val w = bounds.width.toFloat()
        val h = bounds.height.toFloat()
        fun px(s: Sample): Pair<Float, Float> =
            Pair((s.x * (w - 1)).toFloat().coerceIn(0f, w - 1), (s.y * (h - 1)).toFloat().coerceIn(0f, h - 1))

        val maxDuration = min(GestureDescription.getMaxGestureDuration().toDouble(), MAX_TOTAL_MS)
        val use = pointers.take(GestureDescription.getMaxStrokeCount())

        if (use.size == 1) {
            val p = use[0]
            if (p.maxDisplacement() < TAP_SLOP) {
                val (x, y) = px(p.start)
                val held = p.heldMs
                val duration = if (held < LONG_PRESS_MS) {
                    held.roundToLong().coerceIn(MIN_TAP_DISPATCH_MS, MAX_TAP_DISPATCH_MS)
                } else {
                    // Make sure it really registers as a long press on this device.
                    val minLong = ViewConfiguration.getLongPressTimeout() + 100L
                    max(held.roundToLong(), minLong).coerceAtMost(maxDuration.toLong())
                }
                L.d("replay tap/press at $x,$y for ${duration}ms")
                dispatch(GestureDescription.StrokeDescription(pointPath(x, y), 0, duration))
                return
            }
            if (p.dwellMs() >= LONG_PRESS_MS) {
                dispatchLongPressDrag(p, ::px, maxDuration)
                return
            }
        }

        // Swipe / drag / multi-pointer: replay each pointer's path with its recorded timing.
        val t0 = use.minOf { it.start.t }
        val tEnd = use.maxOf { it.end.t }
        val total = tEnd - t0
        val scale = if (total > maxDuration) maxDuration / total else 1.0
        val builder = GestureDescription.Builder()
        for (p in use) {
            val path = Path()
            val (sx, sy) = px(p.start)
            path.moveTo(sx, sy)
            for (i in 1 until p.samples.size) {
                val (x, y) = px(p.samples[i])
                path.lineTo(x, y)
            }
            var start = ((p.start.t - t0) * scale).roundToLong().coerceAtLeast(0L)
            var duration = (p.heldMs * scale).roundToLong().coerceAtLeast(1L)
            if (start + duration > maxDuration.toLong()) {
                start = (maxDuration.toLong() - duration).coerceAtLeast(0L)
                duration = min(duration, maxDuration.toLong())
            }
            builder.addStroke(GestureDescription.StrokeDescription(path, start, duration))
        }
        L.d("replay swipe with ${use.size} stroke(s), ${(total * scale).toLong()}ms")
        dispatch(builder)
    }

    /**
     * Single pointer that was held still >= 450 ms before moving (drag an icon, select text):
     * press-and-hold stroke, then continue the same pointer along the rest of the path.
     */
    private fun dispatchLongPressDrag(
        p: Pointer,
        px: (Sample) -> Pair<Float, Float>,
        maxDuration: Double,
    ) {
        val dwell = p.dwellMs()
        val (sx, sy) = px(p.start)
        val holdMs = max(dwell.roundToLong(), ViewConfiguration.getLongPressTimeout() + 100L)
            .coerceAtMost((maxDuration / 2).toLong())
        val hold = GestureDescription.StrokeDescription(pointPath(sx, sy), 0, holdMs, true)

        val moveSamples = p.samples.filter { it.t - p.start.t >= dwell }
        val movePath = Path().apply {
            moveTo(sx, sy)
            for (s in moveSamples) {
                val (x, y) = px(s)
                lineTo(x, y)
            }
        }
        val moveMs = (p.end.t - p.start.t - dwell).roundToLong()
            .coerceIn(1L, (maxDuration - holdMs).toLong().coerceAtLeast(1L))

        L.d("replay long-press drag: hold ${holdMs}ms, move ${moveMs}ms")
        val gen = generation
        try {
            service.dispatchGesture(
                GestureDescription.Builder().addStroke(hold).build(),
                object : AccessibilityService.GestureResultCallback() {
                    override fun onCompleted(gestureDescription: GestureDescription?) {
                        // A live gesture started meanwhile: continuing would cancel it.
                        if (!SessionState.inputEnabled || gen != generation) return
                        try {
                            val move = hold.continueStroke(movePath, 0, moveMs, false)
                            service.dispatchGesture(GestureDescription.Builder().addStroke(move).build(), null, null)
                        } catch (t: Throwable) {
                            L.w("continueStroke failed", t)
                        }
                    }
                },
                main,
            )
        } catch (t: Throwable) {
            L.w("dispatchGesture failed", t)
        }
    }

    private fun pointPath(x: Float, y: Float) = Path().apply { moveTo(x, y) }

    private fun dispatch(stroke: GestureDescription.StrokeDescription) {
        dispatch(GestureDescription.Builder().addStroke(stroke))
    }

    private fun dispatch(builder: GestureDescription.Builder) {
        try {
            if (!service.dispatchGesture(builder.build(), null, null)) {
                L.w("dispatchGesture rejected")
            }
        } catch (t: Throwable) {
            L.w("dispatchGesture failed", t)
        }
    }
}

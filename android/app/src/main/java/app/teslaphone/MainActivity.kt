package app.teslaphone

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.media.projection.MediaProjectionConfig
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.text.Editable
import android.text.TextWatcher
import android.view.View
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {

    private lateinit var serverInput: EditText
    private lateinit var serverError: TextView
    private lateinit var accStatus: TextView
    private lateinit var accButton: Button
    private lateinit var micStatus: TextView
    private lateinit var micButton: Button
    private lateinit var notifStatus: TextView
    private lateinit var notifButton: Button
    private lateinit var scanButton: Button
    private lateinit var codeInput: EditText
    private lateinit var connectButton: Button
    private lateinit var statusText: TextView
    private lateinit var stopButton: Button

    /** Pairing in progress (between "Connect" and the screen-capture consent result). */
    private var pendingCode: String? = null
    private var pendingHost: String? = null

    private val connectPermissions =
        registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
            refreshChecklist()
            if (pendingCode == null) return@registerForActivityResult
            if (hasMic()) {
                requestScreenCapture()
            } else {
                clearPending()
                showError("Microphone permission is required (Android needs it to capture internal audio)")
            }
        }

    private val singlePermission =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            refreshChecklist()
            if (!granted) openAppInfo() // likely "don't ask again": let the user flip it manually
        }

    private val screenCapture =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val code = pendingCode
            val host = pendingHost
            clearPending()
            val data = result.data
            if (result.resultCode == RESULT_OK && data != null && code != null && host != null) {
                StreamService.start(this, result.resultCode, data, code, host)
            } else {
                showError("Screen sharing was not allowed")
            }
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        val root = findViewById<View>(R.id.root)
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or
                    WindowInsetsCompat.Type.displayCutout() or
                    WindowInsetsCompat.Type.ime(),
            )
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }

        serverInput = findViewById(R.id.serverInput)
        serverError = findViewById(R.id.serverError)
        accStatus = findViewById(R.id.accStatus)
        accButton = findViewById(R.id.accButton)
        micStatus = findViewById(R.id.micStatus)
        micButton = findViewById(R.id.micButton)
        notifStatus = findViewById(R.id.notifStatus)
        notifButton = findViewById(R.id.notifButton)
        scanButton = findViewById(R.id.scanButton)
        codeInput = findViewById(R.id.codeInput)
        connectButton = findViewById(R.id.connectButton)
        statusText = findViewById(R.id.statusText)
        stopButton = findViewById(R.id.stopButton)

        if (savedInstanceState == null) serverInput.setText(Prefs.serverHost(this))
        serverInput.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
            override fun afterTextChanged(s: Editable?) {
                val host = Prefs.normalizeHost(s?.toString().orEmpty())
                val valid = Prefs.isValidHost(host)
                serverError.visibility = if (valid) View.GONE else View.VISIBLE
                if (valid) Prefs.setServerHost(this@MainActivity, host)
            }
        })

        accButton.setOnClickListener {
            startActivitySafely(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
        }
        findViewById<TextView>(R.id.accHint).setOnClickListener { openAppInfo() }
        micButton.setOnClickListener { singlePermission.launch(Manifest.permission.RECORD_AUDIO) }
        notifButton.setOnClickListener {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                singlePermission.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }

        scanButton.setOnClickListener { scanQr() }
        connectButton.setOnClickListener { connect(codeInput.text.toString().trim()) }
        codeInput.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_GO || actionId == EditorInfo.IME_ACTION_DONE) {
                connect(codeInput.text.toString().trim())
                true
            } else {
                false
            }
        }
        stopButton.setOnClickListener {
            if (SessionState.isActive) StreamService.stop(this)
        }

        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                SessionState.status.collect { render(it) }
            }
        }
    }

    override fun onResume() {
        super.onResume()
        refreshChecklist()
    }

    // ---------------------------------------------------------------------------------------------

    private fun configuredHost(): String? {
        val host = Prefs.normalizeHost(serverInput.text.toString())
        return if (Prefs.isValidHost(host)) host else null
    }

    private fun scanQr() {
        val host = configuredHost() ?: return showError("Set a valid server address first")
        val options = GmsBarcodeScannerOptions.Builder()
            .setBarcodeFormats(Barcode.FORMAT_QR_CODE)
            .build()
        GmsBarcodeScanning.getClient(this, options).startScan()
            .addOnSuccessListener { barcode ->
                val code = Prefs.codeFromQr(barcode.rawValue.orEmpty(), host)
                if (code == null) {
                    showError("QR is not for your configured server")
                } else {
                    codeInput.setText(code)
                    connect(code)
                }
            }
            .addOnFailureListener { e ->
                L.w("QR scanner failed", e)
                showError("QR scanner unavailable: ${e.message}")
            }
    }

    private fun connect(code: String) {
        if (SessionState.isActive || pendingCode != null) return
        val host = configuredHost() ?: return showError("Set a valid server address first")
        if (!Prefs.isValidCode(code)) return showError("Enter the 6-digit code shown in the car")
        hideKeyboard()
        if (!InputService.isEnabled(this)) {
            Toast.makeText(
                this,
                "Accessibility service is off: the car can watch but not control the phone",
                Toast.LENGTH_LONG,
            ).show()
        }
        pendingCode = code
        pendingHost = host

        val needed = ArrayList<String>()
        if (!hasMic()) needed += Manifest.permission.RECORD_AUDIO
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !hasNotifications()) {
            needed += Manifest.permission.POST_NOTIFICATIONS
        }
        if (needed.isEmpty()) requestScreenCapture() else connectPermissions.launch(needed.toTypedArray())
    }

    private fun requestScreenCapture() {
        val mpm = getSystemService(MediaProjectionManager::class.java)
        val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            // Steer the consent dialog to whole-screen sharing.
            mpm.createScreenCaptureIntent(MediaProjectionConfig.createConfigForDefaultDisplay())
        } else {
            mpm.createScreenCaptureIntent()
        }
        try {
            screenCapture.launch(intent)
        } catch (t: Throwable) {
            clearPending()
            showError("Could not open the screen capture dialog: ${t.message}")
        }
    }

    private fun clearPending() {
        pendingCode = null
        pendingHost = null
    }

    // ---------------------------------------------------------------------------------------------

    private fun render(status: SessionStatus) {
        val active = status.phase.isActive
        statusText.text = when (status.phase) {
            Phase.IDLE -> "Not connected"
            else -> status.detail ?: status.phase.name.lowercase()
        }
        statusText.setTextColor(
            getColor(
                when (status.phase) {
                    Phase.STREAMING -> R.color.ok
                    Phase.ERROR -> R.color.error
                    Phase.RECONNECTING, Phase.CONNECTING, Phase.PAIRED -> R.color.warn
                    else -> R.color.text_primary
                },
            ),
        )
        stopButton.visibility = if (active) View.VISIBLE else View.GONE
        connectButton.isEnabled = !active
        scanButton.isEnabled = !active
        codeInput.isEnabled = !active
        serverInput.isEnabled = !active
    }

    private fun showError(message: String) {
        if (SessionState.isActive) {
            Toast.makeText(this, message, Toast.LENGTH_LONG).show()
        } else {
            SessionState.update(Phase.ERROR, message)
        }
    }

    private fun refreshChecklist() {
        setRow(accStatus, accButton, getString(R.string.setup_accessibility), InputService.isEnabled(this))
        setRow(micStatus, micButton, getString(R.string.setup_microphone), hasMic())
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            setRow(notifStatus, notifButton, getString(R.string.setup_notifications), hasNotifications())
        } else {
            notifStatus.text = "${getString(R.string.setup_notifications)}\n${getString(R.string.status_not_needed)}"
            notifButton.visibility = View.GONE
        }
    }

    private fun setRow(label: TextView, button: Button, title: String, ok: Boolean) {
        val state = getString(if (ok) R.string.status_ok else R.string.status_missing)
        label.text = "$title\n$state"
        label.setTextColor(getColor(if (ok) R.color.text_primary else R.color.warn))
        button.visibility = if (ok) View.GONE else View.VISIBLE
    }

    private fun hasMic() =
        checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    private fun hasNotifications() =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

    private fun openAppInfo() {
        startActivitySafely(
            Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", packageName, null)),
        )
    }

    private fun startActivitySafely(intent: Intent) {
        try {
            startActivity(intent)
        } catch (t: Throwable) {
            Toast.makeText(this, "Could not open settings", Toast.LENGTH_SHORT).show()
        }
    }

    private fun hideKeyboard() {
        getSystemService(InputMethodManager::class.java)
            ?.hideSoftInputFromWindow(codeInput.windowToken, 0)
        codeInput.clearFocus()
    }
}

package tools.htk.companion

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.net.VpnService
import android.os.Build
import android.security.KeyChain
import android.util.Log
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import java.io.File

/**
 * Bridges the companion to Android:
 *  - `htk://pair` deep links into the Flutter pairing form
 *  - proxy-only VpnService consent + start/stop
 *  - cache directory for the PEM written by Dart
 *  - KeyChain user-CA install prompt
 */
class MainActivity : FlutterActivity() {
    companion object {
        private const val CAPTURE_CHANNEL = "htk/capture"
        private const val REQUEST_VPN = 4201
        private const val REQUEST_NOTIFICATIONS = 4202
    }

    private var linkChannel: MethodChannel? = null
    private var pendingLink: String? = null
    private var dartReady = false
    private var pendingVpn: MethodChannel.Result? = null

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)

        val links = MethodChannel(
            flutterEngine.dartExecutor.binaryMessenger,
            CompanionDeepLinks.channelName,
        )
        links.setMethodCallHandler { call, result ->
            when (call.method) {
                "getInitialLink" -> {
                    result.success(pendingLink)
                    pendingLink = null
                }
                "ready" -> {
                    dartReady = true
                    val value = pendingLink
                    pendingLink = null
                    if (value != null) links.invokeMethod("link", value)
                    result.success(null)
                }
                else -> result.notImplemented()
            }
        }
        linkChannel = links
        deliver(intent)

        MethodChannel(
            flutterEngine.dartExecutor.binaryMessenger,
            CAPTURE_CHANNEL,
        ).setMethodCallHandler { call, result ->
            when (call.method) {
                "vpnStatus" -> result.success(HtkVpnService.status())
                "ensureVpnPermission" -> ensureVpnPermission(result)
                "startVpn" -> {
                    val port = call.argument<Int>("port") ?: 0
                    startVpn(port, result)
                }
                "stopVpn" -> {
                    stopService(Intent(this, HtkVpnService::class.java))
                    result.success(null)
                }
                "cacheDirectory" -> result.success(cacheDir.absolutePath)
                "installCaCertificate" -> {
                    val path = call.argument<String>("path")
                    if (path.isNullOrEmpty()) {
                        result.error("invalid_path", "Missing CA file path.", null)
                    } else {
                        installCaCertificate(path, result)
                    }
                }
                else -> result.notImplemented()
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        deliver(intent)
    }

    private fun deliver(intent: Intent?) {
        val data = intent?.data ?: return
        if (!data.scheme.equals("htk", ignoreCase = true)) return
        val value = data.toString()
        val channel = linkChannel
        if (channel != null && dartReady) {
            channel.invokeMethod("link", value)
        } else {
            pendingLink = value
        }
    }

    private fun ensureVpnPermission(result: MethodChannel.Result) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            result.success(false)
            return
        }
        // Do NOT request POST_NOTIFICATIONS here. The permission dialog can
        // cancel or race the VPN consent activity, which then returns
        // RESULT_CANCELED without ever showing the VPN prompt. Request it
        // after the VPN dialog has finished instead.
        val consent = VpnService.prepare(this)
        if (consent == null) {
            result.success(true)
            return
        }
        if (pendingVpn != null) {
            result.error("consent_in_progress", "The VPN consent prompt is already open.", null)
            return
        }
        pendingVpn = result
        try {
            Log.i("HTK", "Opening Android VPN consent dialog")
            @Suppress("DEPRECATION")
            startActivityForResult(consent, REQUEST_VPN)
        } catch (failure: Exception) {
            pendingVpn = null
            result.error(
                "consent_unavailable",
                failure.message ?: "Android could not open the VPN consent prompt.",
                null,
            )
        }
    }

    private fun startVpn(port: Int, result: MethodChannel.Result) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            result.error("unsupported", "On-device capture needs Android 10 or newer.", null)
            return
        }
        if (port <= 0) {
            result.error("invalid_port", "The local proxy port is missing.", null)
            return
        }
        if (VpnService.prepare(this) != null) {
            result.error("consent_required", "VPN permission is required.", null)
            return
        }
        val intent = Intent(this, HtkVpnService::class.java)
            .setAction(HtkVpnService.ACTION_START)
            .putExtra(HtkVpnService.EXTRA_PORT, port)
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(intent)
            } else {
                startService(intent)
            }
            result.success(null)
        } catch (failure: Exception) {
            result.error(
                "start_failed",
                failure.message ?: "Android could not start the capture service.",
                null,
            )
        }
    }

    private fun installCaCertificate(path: String, result: MethodChannel.Result) {
        try {
            val pem = File(path).readBytes()
            if (pem.isEmpty()) {
                result.error("empty_ca", "The CA file is empty.", null)
                return
            }
            val intent = KeyChain.createInstallIntent().apply {
                putExtra(KeyChain.EXTRA_NAME, "HTK Companion CA")
                // Android accepts PEM or DER in EXTRA_CERTIFICATE.
                putExtra(KeyChain.EXTRA_CERTIFICATE, pem)
            }
            startActivity(intent)
            result.success(null)
        } catch (failure: Exception) {
            result.error(
                "install_failed",
                failure.message ?: "Android could not open the CA installer.",
                null,
            )
        }
    }

    private fun maybeRequestNotificationPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED
        ) {
            return
        }
        requestPermissions(
            arrayOf(Manifest.permission.POST_NOTIFICATIONS),
            REQUEST_NOTIFICATIONS,
        )
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode == REQUEST_VPN) {
            val pending = pendingVpn
            pendingVpn = null
            val granted = resultCode == Activity.RESULT_OK
            Log.i("HTK", "VPN consent result: granted=$granted resultCode=$resultCode")
            // Now that the VPN dialog has closed, it is safe to ask for the
            // notification permission needed by the foreground service.
            if (granted) maybeRequestNotificationPermission()
            pending?.success(granted)
            return
        }
        @Suppress("DEPRECATION")
        super.onActivityResult(requestCode, resultCode, data)
    }
}

/** Channel name shared with `lib/src/pairing/deep_link.dart`. */
object CompanionDeepLinks {
    const val channelName = "htk/companion/links"
}

package tools.htk.companion

import android.Manifest
import android.app.Activity
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.VpnService
import android.os.Build
import android.os.Environment
import android.os.Process
import android.provider.MediaStore
import android.provider.Settings
import android.security.KeyChain
import android.system.OsConstants
import android.util.Base64
import android.util.Log
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.security.KeyStore
import java.security.MessageDigest
import java.util.concurrent.Executors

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

    private val lookups = Executors.newCachedThreadPool()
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
                    HtkVpnService.stop(this)
                    result.success(null)
                }
                "appForConnection" -> {
                    val clientPort = call.argument<Int>("clientPort") ?: 0
                    val proxyPort = call.argument<Int>("proxyPort") ?: 0
                    // Android refuses this lookup on the main thread.
                    lookups.execute {
                        val app = appForConnection(clientPort, proxyPort)
                        runOnUiThread { result.success(app) }
                    }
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
                "isCaInstalled" -> {
                    val pem = call.argument<String>("pem").orEmpty()
                    result.success(isCaInstalled(pem))
                }
                "openCaSettings" -> {
                    openCertificateSettings()
                    result.success(null)
                }
                else -> result.notImplemented()
            }
        }
    }

    /**
     * The local proxy runs in this engine's Dart isolate. Once the engine goes
     * away the VPN would keep sending every app to a closed port, so stop it.
     */
    override fun cleanUpFlutterEngine(flutterEngine: FlutterEngine) {
        HtkVpnService.stop(this)
        lookups.shutdown()
        super.cleanUpFlutterEngine(flutterEngine)
    }

    /** Back must not finish the activity (and its proxy) while capturing. */
    override fun popSystemNavigator(): Boolean {
        if (HtkVpnService.isRunning && moveTaskToBack(true)) return true
        return super.popSystemNavigator()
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
        // The service starts asynchronously. Clear any earlier error first so
        // Dart's status poll cannot mistake it for the result of this start.
        HtkVpnService.markStarting(port)
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(intent)
            } else {
                startService(intent)
            }
            result.success(null)
        } catch (failure: Exception) {
            HtkVpnService.markStopped()
            result.error(
                "start_failed",
                failure.message ?: "Android could not start the capture service.",
                null,
            )
        }
    }

    /**
     * The app that opened a connection to the local proxy, as id and label.
     * Android answers this only for the app that runs the active VPN.
     */
    private fun appForConnection(clientPort: Int, proxyPort: Int): Map<String, String>? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return null
        return try {
            val loopback = InetAddress.getByName("127.0.0.1")
            val uid = getSystemService(ConnectivityManager::class.java).getConnectionOwnerUid(
                OsConstants.IPPROTO_TCP,
                InetSocketAddress(loopback, clientPort),
                InetSocketAddress(loopback, proxyPort),
            )
            if (uid == Process.INVALID_UID) return null
            // Null for apps without a launcher icon, which Android hides.
            val name = packageManager.getPackagesForUid(uid)?.sorted()?.firstOrNull()
                ?: return mapOf("id" to "uid:$uid", "label" to "")
            val label = try {
                packageManager.getApplicationLabel(
                    packageManager.getApplicationInfo(name, 0),
                ).toString()
            } catch (_: PackageManager.NameNotFoundException) {
                name
            }
            mapOf("id" to name, "label" to label)
        } catch (failure: Exception) {
            Log.w("HTK", "Could not look up a connection's app", failure)
            null
        }
    }

    /**
     * Makes the desktop CA installable.
     *
     * Android 11+ refuses app-initiated CA installs (`createInstallIntent` is
     * rejected unless Settings starts it), so on those versions the CA is
     * exported to Downloads and Settings is opened for the manual flow. On
     * Android 10 the direct KeyChain installer still works.
     */
    private fun installCaCertificate(path: String, result: MethodChannel.Result) {
        try {
            val pem = File(path).readText()
            if (!pem.contains("BEGIN CERTIFICATE")) {
                result.error("empty_ca", "The CA file is empty.", null)
                return
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                val file = exportCaToDownloads(pem)
                openCertificateSettings()
                result.success(mapOf("manual" to true, "file" to file))
                return
            }
            val intent = KeyChain.createInstallIntent().apply {
                putExtra(KeyChain.EXTRA_NAME, "HTK Companion CA")
                // Android accepts PEM or DER in EXTRA_CERTIFICATE.
                putExtra(KeyChain.EXTRA_CERTIFICATE, pem.toByteArray())
            }
            startActivity(intent)
            result.success(mapOf("manual" to false, "file" to null))
        } catch (failure: Exception) {
            result.error(
                "install_failed",
                failure.message ?: "Android could not open the CA installer.",
                null,
            )
        }
    }

    /**
     * Writes the CA (DER) to Downloads so the user can pick it in Settings.
     * Returns the user-visible path.
     *
     * The name carries the certificate's fingerprint: after a reinstall Android
     * does not let HTK replace its earlier export, and a leftover file of
     * another desktop must not look like this one.
     */
    private fun exportCaToDownloads(pem: String): String {
        val der = pemToDer(pem)
        if (der.isEmpty()) throw IOException("The CA file is not a certificate.")

        val id = MessageDigest.getInstance("SHA-256").digest(der).take(4)
            .joinToString("") { "%02x".format(it) }
        val name = "htk-ca-$id.crt"
        val resolver = contentResolver
        val collection = MediaStore.Downloads.EXTERNAL_CONTENT_URI
        // Remove earlier exports so the picker shows exactly one file.
        try {
            resolver.delete(
                collection,
                "(${MediaStore.Downloads.DISPLAY_NAME} = ? OR " +
                    "${MediaStore.Downloads.DISPLAY_NAME} = ?) AND " +
                    "${MediaStore.Downloads.RELATIVE_PATH} LIKE ?",
                arrayOf(
                    name,
                    "htk-companion-ca.crt",
                    "${Environment.DIRECTORY_DOWNLOADS}%",
                ),
            )
        } catch (_: Exception) {
            // Best effort: a duplicate holds the same certificate.
        }

        val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, name)
            put(MediaStore.Downloads.MIME_TYPE, "application/x-x509-ca-cert")
            put(
                MediaStore.Downloads.RELATIVE_PATH,
                Environment.DIRECTORY_DOWNLOADS,
            )
            put(MediaStore.Downloads.IS_PENDING, 1)
        }
        val uri = resolver.insert(collection, values)
            ?: throw IOException("Could not create the CA file in Downloads.")
        try {
            resolver.openOutputStream(uri)?.use { it.write(der) }
                ?: throw IOException("Could not write the CA file in Downloads.")
            val done = ContentValues().apply {
                put(MediaStore.Downloads.IS_PENDING, 0)
            }
            resolver.update(uri, done, null, null)
        } catch (failure: Exception) {
            resolver.delete(uri, null, null)
            throw failure
        }
        return "${Environment.DIRECTORY_DOWNLOADS}/$name"
    }

    private fun pemToDer(pem: String): ByteArray {
        val base64 = pem
            .replace("-----BEGIN CERTIFICATE-----", "")
            .replace("-----END CERTIFICATE-----", "")
            .replace(Regex("\\s"), "")
        return Base64.decode(base64, Base64.DEFAULT)
    }

    /** True when exactly this CA is in Android's user trust store. */
    private fun isCaInstalled(pem: String): Boolean = try {
        val der = pemToDer(pem)
        val store = KeyStore.getInstance("AndroidCAStore").apply { load(null) }
        der.isNotEmpty() && store.aliases().asSequence()
            .filter { it.startsWith("user:") }
            .any { store.getCertificate(it)?.encoded?.contentEquals(der) == true }
    } catch (failure: Exception) {
        Log.w("HTK", "Could not read the user CA store", failure)
        false
    }

    /** Opens the closest Settings page available for user CA installation. */
    private fun openCertificateSettings() {
        val candidates = listOf(
            Intent("com.android.settings.MORE_SECURITY_PRIVACY_SETTINGS"),
            Intent(Settings.ACTION_SECURITY_SETTINGS),
            Intent(Settings.ACTION_SETTINGS),
        )
        for (intent in candidates) {
            try {
                // Its own task: otherwise the HTK icon reopens Settings, not HTK.
                startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                return
            } catch (_: Exception) {
                // Try the next, more generic page.
            }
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

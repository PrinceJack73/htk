package tools.htk.companion

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.ProxyInfo
import android.net.VpnService
import android.os.Build
import android.os.ParcelFileDescriptor
import android.system.OsConstants
import java.net.InetSocketAddress

/**
 * Proxy-only VpnService: no tun reader and no routes. The only thing it does is
 * tell Android to send HTTP proxy traffic to the phone-local proxy started by
 * the Flutter app. The tun interface stays closed for reads; its descriptor is
 * kept alive only while the VPN is established.
 */
class HtkVpnService : VpnService() {
    companion object {
        const val ACTION_START = "tools.htk.companion.action.START_VPN"
        const val ACTION_STOP = "tools.htk.companion.action.STOP_VPN"
        const val EXTRA_PORT = "port"

        private const val CHANNEL_ID = "htk.capture.vpn"
        private const val NOTIFICATION_ID = 4107

        @Volatile private var instance: HtkVpnService? = null
        @Volatile private var state: String = "disabled"
        @Volatile private var error: String? = null
        @Volatile private var port: Int? = null

        fun status(): Map<String, Any?> = mapOf(
            "supported" to (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q),
            "manualCaInstall" to
                (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R),
            "state" to state,
            "error" to error,
            "port" to port,
        )

        val isRunning: Boolean
            get() = state == "active" || state == "starting"

        /**
         * Ends the VPN. `stopService` alone is not enough: Android stays bound
         * to the service while the VPN is up, so the service is not destroyed
         * until the tun descriptor is closed.
         */
        fun stop(context: Context) {
            instance?.let {
                it.stopVpn()
                it.stopSelf()
            }
            context.stopService(Intent(context, HtkVpnService::class.java))
        }

        fun markStarting(nextPort: Int) = setState("starting", null, nextPort)

        fun markStopped() = setState("disabled", null, null)

        private fun setState(next: String, message: String? = null, nextPort: Int? = port) {
            state = next
            error = message
            port = nextPort
        }
    }

    private var tun: ParcelFileDescriptor? = null
    private var establishedPort: Int? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START -> {
                val requested = intent.getIntExtra(EXTRA_PORT, 0)
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q || requested <= 0) {
                    setState("unsupported", "On-device capture needs Android 10 or newer.")
                    stopSelf()
                    return START_NOT_STICKY
                }
                startForeground(NOTIFICATION_ID, notification(requested))
                establishProxyVpn(requested)
            }
            ACTION_STOP -> {
                stopVpn()
                stopSelf()
            }
            else -> {
                // A restart without an explicit start request must not create a
                // VPN the user did not ask for.
                if (tun == null) stopSelf()
            }
        }
        return START_NOT_STICKY
    }

    private fun establishProxyVpn(requestedPort: Int) {
        setState("starting", null, requestedPort)
        closeTun()
        try {
            val builder = Builder()
                .setSession("HTK Companion capture")
                .addAddress("10.111.222.1", 32)
                // Without this Android blocks IPv6 for every app while the VPN is
                // up, because the VPN itself only has an IPv4 address.
                .allowFamily(OsConstants.AF_INET6)
                // Proxy-only: Android sends HTTP through this loopback proxy.
                // No routes are added and the tun descriptor is never read.
                .setHttpProxy(ProxyInfo.buildDirectProxy("127.0.0.1", requestedPort))
                .setConfigureIntent(
                    PendingIntent.getActivity(
                        this,
                        0,
                        Intent(this, MainActivity::class.java),
                        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
                    ),
                )
            try {
                // Do not capture our own gRPC connection.
                builder.addDisallowedApplication(packageName)
            } catch (_: Exception) {
                // The package name is always known in a real install.
            }
            val descriptor = builder.establish()
            if (descriptor == null) {
                setState("error", "Android refused the VPN interface. Check that no other VPN is active.")
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
                return
            }
            tun = descriptor
            establishedPort = requestedPort
            setState("active", null, requestedPort)
        } catch (failure: Exception) {
            setState(
                "error",
                failure.message ?: "Android could not establish the proxy-only VPN.",
                requestedPort,
            )
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
        }
    }

    private fun stopVpn() {
        closeTun()
        establishedPort = null
        setState("disabled", null, null)
        stopForeground(STOP_FOREGROUND_REMOVE)
        val manager = getSystemService(NotificationManager::class.java)
        manager?.cancel(NOTIFICATION_ID)
    }

    private fun closeTun() {
        try {
            tun?.close()
        } catch (_: Exception) {
            // Already closed.
        }
        tun = null
    }

    private fun notification(port: Int): Notification {
        ensureChannel()
        val stop = PendingIntent.getService(
            this,
            1,
            Intent(this, HtkVpnService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val open = PendingIntent.getActivity(
            this,
            2,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this).setPriority(Notification.PRIORITY_LOW)
        }
        return builder
            .setSmallIcon(android.R.drawable.ic_lock_lock)
            .setContentTitle("HTK Companion capture")
            .setContentText("Proxy-only VPN active on 127.0.0.1:$port")
            .setContentIntent(open)
            .setOngoing(true)
            .setCategory(Notification.CATEGORY_SERVICE)
            .setOnlyAlertOnce(true)
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Stop capture", stop)
            .build()
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = getSystemService(NotificationManager::class.java) ?: return
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return
        manager.createNotificationChannel(
            NotificationChannel(
                CHANNEL_ID,
                "Phone capture",
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = "Keeps phone-local traffic capture running."
                setShowBadge(false)
            },
        )
    }

    /** Swiping the app away ends the Dart proxy, so the VPN must end too. */
    override fun onTaskRemoved(rootIntent: Intent?) {
        stopVpn()
        stopSelf()
        super.onTaskRemoved(rootIntent)
    }

    override fun onRevoke() {
        closeTun()
        establishedPort = null
        setState("error", "Android revoked the VPN. Another VPN may have taken over.")
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        if (instance === this) instance = null
        closeTun()
        establishedPort = null
        if (state == "active" || state == "starting") {
            setState("disabled", null, null)
        }
        stopForeground(STOP_FOREGROUND_REMOVE)
        getSystemService(NotificationManager::class.java)?.cancel(NOTIFICATION_ID)
        super.onDestroy()
    }
}

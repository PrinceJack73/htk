package tools.htk.companion

import android.content.Intent
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel

/**
 * Delivers `htk://pair` links to the Flutter pairing form.
 *
 * The channel is installed in [configureFlutterEngine] so both the launch
 * intent and links opened while running reach Dart. A link that arrives before
 * Dart installs its handler is queued and flushed when Dart sends `ready`.
 */
class MainActivity : FlutterActivity() {
    private var channel: MethodChannel? = null
    private var pending: String? = null
    private var dartReady = false

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        val channel = MethodChannel(
            flutterEngine.dartExecutor.binaryMessenger,
            CompanionDeepLinks.channelName,
        )
        channel.setMethodCallHandler { call, result ->
            when (call.method) {
                "getInitialLink" -> {
                    result.success(pending)
                    pending = null
                }
                "ready" -> {
                    dartReady = true
                    val value = pending
                    pending = null
                    if (value != null) channel.invokeMethod("link", value)
                    result.success(null)
                }
                else -> result.notImplemented()
            }
        }
        this.channel = channel
        deliver(intent)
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
        val channel = channel
        if (channel != null && dartReady) {
            channel.invokeMethod("link", value)
        } else {
            pending = value
        }
    }
}

/** Channel name shared with `lib/src/pairing/deep_link.dart`. */
object CompanionDeepLinks {
    const val channelName = "htk/companion/links"
}

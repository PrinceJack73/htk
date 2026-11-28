package tools.htk.spike;

import android.content.Intent;
import android.net.ProxyInfo;
import android.net.VpnService;
import android.os.Build;
import android.os.ParcelFileDescriptor;
import android.util.Log;

/**
 * Spike S2: ask the system to route app HTTP/HTTPS through an upstream proxy.
 *
 * Phase 0 puts the proxy on the host (10.0.2.2:8081). Phase 1 replaces this
 * with a local proxy in this process (Rust core over JNI) and a tun reader.
 */
public class HtkVpnService extends VpnService {
    private static final String TAG = "HtkSpikeVpn";
    private static final String PROXY_HOST = "10.0.2.2";
    private static final int PROXY_PORT = 8081;

    private ParcelFileDescriptor tun;

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        Log.i(TAG, "onStartCommand");
        Builder builder = new Builder();
        builder.setSession("HTK spike");
        builder.addAddress("10.0.0.2", 32);
        // Our own app is excluded so its HTTPS test traffic is not blackholed.
        try {
            builder.addDisallowedApplication(getPackageName());
        } catch (Exception e) {
            Log.w(TAG, "could not exclude self", e);
        }
        builder.setHttpProxy(ProxyInfo.buildDirectProxy(PROXY_HOST, PROXY_PORT));

        if (Build.VERSION.SDK_INT >= 29) {
            builder.setMetered(false);
        }

        try {
            closeTun();
            tun = builder.establish();
            Log.i(TAG, "VPN established, proxy=" + PROXY_HOST + ":" + PROXY_PORT + " tun=" + tun);
        } catch (Exception e) {
            Log.e(TAG, "establish failed", e);
        }
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        closeTun();
        super.onDestroy();
    }

    private void closeTun() {
        if (tun != null) {
            try {
                tun.close();
            } catch (Exception ignored) {
            }
            tun = null;
        }
    }
}

package tools.htk.spike;

import android.app.Activity;
import android.content.Intent;
import android.net.VpnService;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;

public class MainActivity extends Activity {
    private static final String TAG = "HtkSpike";
    private static final int VPN_REQUEST = 1;

    private TextView status;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(48, 96, 48, 48);

        status = new TextView(this);
        status.setText("HTK S2 spike\n");

        Button startVpn = new Button(this);
        startVpn.setText("Start VPN proxy");
        startVpn.setOnClickListener(v -> requestVpn());

        Button fetch = new Button(this);
        fetch.setText("Fetch https://example.com");
        fetch.setOnClickListener(v -> fetchExample());

        root.addView(status);
        root.addView(startVpn);
        root.addView(fetch);
        setContentView(root);

        // Headless trigger for automated spikes: --ez start_vpn true
        if (getIntent() != null && getIntent().getBooleanExtra("start_vpn", false)) {
            requestVpn();
        }
    }

    private void requestVpn() {
        Intent prepare = VpnService.prepare(this);
        if (prepare != null) {
            startActivityForResult(prepare, VPN_REQUEST);
        } else {
            onActivityResult(VPN_REQUEST, RESULT_OK, null);
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == VPN_REQUEST && resultCode == RESULT_OK) {
            startService(new Intent(this, HtkVpnService.class));
            append("VPN start requested\n");
        } else {
            append("VPN consent denied\n");
        }
    }

    private void fetchExample() {
        new Thread(() -> {
            String result;
            try {
                HttpURLConnection connection =
                        (HttpURLConnection) new URL("https://example.com/").openConnection();
                connection.setConnectTimeout(15000);
                connection.setReadTimeout(15000);
                int code = connection.getResponseCode();
                InputStream stream = code >= 400 ? connection.getErrorStream() : connection.getInputStream();
                int bytes = 0;
                if (stream != null) {
                    byte[] buffer = new byte[8192];
                    int read;
                    while ((read = stream.read(buffer)) > 0) bytes += read;
                    stream.close();
                }
                result = "HTTPS example.com -> " + code + " (" + bytes + " bytes)\n";
            } catch (Exception e) {
                result = "HTTPS failed: " + e + "\n";
                Log.e(TAG, "fetch failed", e);
            }
            final String line = result;
            runOnUiThread(() -> append(line));
        }).start();
    }

    private void append(String line) {
        new Handler(Looper.getMainLooper()).post(() -> {
            status.append(line);
            Log.i(TAG, line.trim());
        });
    }
}

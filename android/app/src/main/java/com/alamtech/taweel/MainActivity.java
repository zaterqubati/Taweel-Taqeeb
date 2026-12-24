package com.alamtech.taweel;

import android.app.Activity;
import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.net.URL;
import java.net.URLConnection;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONObject;

/** الصفحات من داخل التطبيق فتفتح دائمًا بدون شبكة، والبيانات فقط تذهب إلى الخادم. */
public class MainActivity extends Activity {
    private static final String HOST = "taqeeb.invalid"; // عنوان داخلي ثابت، لا يخرج إلى الشبكة
    private static final Map<String, String[]> PAGES = new HashMap<>();
    static {
        PAGES.put("/", new String[]{"index.html", "text/html"});
        PAGES.put("/tracker", new String[]{"tracker.html", "text/html"});
        PAGES.put("/style.css", new String[]{"style.css", "text/css"});
        PAGES.put("/common.js", new String[]{"common.js", "text/javascript"});
        PAGES.put("/icon.png", new String[]{"icon.png", "image/png"});
        PAGES.put("/manifest.json", new String[]{"manifest.json", "application/json"});
    }
    private final ExecutorService pool = Executors.newFixedThreadPool(4);
    private WebView web;
    private Net net;

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        final SharedPreferences prefs = getSharedPreferences("server", MODE_PRIVATE);
        net = new Net(new Net.Store() {
            public String get(String k) { return prefs.getString(k, null); }
            public void put(String k, String v) { prefs.edit().putString(k, v).commit(); }
        }, this::open);

        web = new WebView(this);
        web.setBackgroundColor(Color.rgb(0x21, 0x3f, 0x97));
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setTextZoom(100);
        web.setWebViewClient(new WebViewClient() {
            @Override public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest r) { return page(r.getUrl()); }
            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) { return !HOST.equals(r.getUrl().getHost()); }
        });
        web.addJavascriptInterface(new Bridge(), "TaqeebApp");
        setContentView(web);
        web.loadUrl("https://" + HOST + "/");
    }

    private WebResourceResponse page(Uri u) {
        String[] p = HOST.equals(u.getHost()) ? PAGES.get(u.getPath()) : null;
        if (p != null) {
            try { return new WebResourceResponse(p[1], p[1].startsWith("image") ? null : "utf-8", getAssets().open(p[0])); }
            catch (IOException ignored) { }
        }
        return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", new HashMap<>(), new ByteArrayInputStream(new byte[0]));
    }

    /** يستخدم الواي فاي حتى لو كانت شبكة المطعم بلا إنترنت وفي الجهاز شريحة بيانات. */
    private URLConnection open(URL url) throws IOException {
        if (!url.getHost().startsWith("127.") && !url.getHost().equals("localhost")) {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            for (Network n : cm.getAllNetworks()) {
                NetworkCapabilities c = cm.getNetworkCapabilities(n);
                if (c != null && c.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) && !c.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) return n.openConnection(url);
            }
        }
        return url.openConnection();
    }

    private void reply(int id, int code, String body) {
        runOnUiThread(() -> { if (web != null) web.evaluateJavascript("taqeebReply(" + id + "," + code + "," + JSONObject.quote(body) + ")", null); });
    }

    private final class Bridge {
        @JavascriptInterface public String server() { String h = getSharedPreferences("server", MODE_PRIVATE).getString("host", ""); return h; }
        @JavascriptInterface public void connect(int id, String typed) {
            pool.execute(() -> {
                String h = Net.host(typed);
                if (h == null) { reply(id, 400, "{\"error\":\"اكتب عنوان الخادم مثل 192.168.1.10\"}"); return; }
                try { net.connect(h); reply(id, 200, "{}"); } catch (Exception e) { reply(id, 0, ""); }
            });
        }
        @JavascriptInterface public void request(int id, String path, String body) {
            pool.execute(() -> {
                try {
                    if (!path.startsWith("/api/")) throw new IOException("bad path");
                    Net.Reply r = net.request(path, body); reply(id, r.code, r.body);
                } catch (Exception e) { reply(id, 0, ""); }
            });
        }
    }

    @Override public void onBackPressed() { moveTaskToBack(true); }
    @Override protected void onDestroy() { pool.shutdown(); if (web != null) { web.destroy(); web = null; } super.onDestroy(); }
}

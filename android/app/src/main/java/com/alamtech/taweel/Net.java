package com.alamtech.taweel;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLConnection;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.cert.CertificateFactory;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSocketFactory;
import javax.net.ssl.TrustManagerFactory;

/** الاتصال بخادم المطعم. يثق بشهادة هذا الخادم وحدها، ولا يعتمد على أي صنف من أندرويد. */
final class Net {
    interface Store { String get(String key); void put(String key, String value); }
    interface Opener { URLConnection open(URL url) throws IOException; }
    static final class Reply { final int code; final String body; Reply(int c, String b) { code = c; body = b; } }

    private static final int HTTP = 8090, HTTPS = 8443;
    private final Store store;
    private final Opener opener;
    private SSLSocketFactory tls;
    private String tlsFor;

    Net(Store store, Opener opener) { this.store = store; this.opener = opener; }

    /** يقبل ما يكتبه المستخدم: 192.168.1.10 أو الرابط كاملًا، ويعيد العنوان فقط. */
    static String host(String typed) {
        StringBuilder s = new StringBuilder();
        for (char c : (typed == null ? "" : typed.trim()).toCharArray())
            s.append(Character.isDigit(c) ? (char) ('0' + Character.digit(c, 10)) : c);
        Matcher m = Pattern.compile("^(?:https?://)?(\\d{1,3}(?:\\.\\d{1,3}){3}|localhost)(?:[:/].*)?$").matcher(s);
        return m.matches() ? m.group(1) : null;
    }

    /** يُستدعى عند تسجيل الدخول: يحفظ عنوان الخادم وشهادته. */
    void connect(String host) throws Exception {
        HttpURLConnection c = (HttpURLConnection) opener.open(new URL("http://" + host + ":" + HTTP + "/ca.crt"));
        c.setConnectTimeout(5000); c.setReadTimeout(8000); c.setInstanceFollowRedirects(false);
        try {
            if (c.getResponseCode() != 200) throw new IOException("not taqeeb");
            String pem = read(c.getInputStream());
            factory(pem); // يتأكد أنها شهادة صالحة قبل الحفظ
            store.put("ca", pem); store.put("host", host);
        } finally { c.disconnect(); }
    }

    Reply request(String path, String body) throws Exception {
        String host = store.get("host"), ca = store.get("ca"), sid = store.get("sid");
        if (host == null || ca == null) throw new IOException("no server");
        HttpsURLConnection c = (HttpsURLConnection) opener.open(new URL("https://" + host + ":" + HTTPS + path));
        c.setSSLSocketFactory(factory(ca));
        c.setConnectTimeout(4000); c.setReadTimeout(12000); c.setInstanceFollowRedirects(false); c.setUseCaches(false);
        if (sid != null) c.setRequestProperty("Cookie", "sid=" + sid);
        try {
            if (body != null) {
                byte[] b = body.getBytes(StandardCharsets.UTF_8);
                c.setRequestMethod("POST"); c.setDoOutput(true);
                c.setRequestProperty("Content-Type", "application/json"); c.setFixedLengthStreamingMode(b.length);
                try (OutputStream o = c.getOutputStream()) { o.write(b); }
            }
            int code = c.getResponseCode();
            List<String> set = c.getHeaderFields().get("Set-Cookie");
            if (set != null) for (String s : set) {
                Matcher m = Pattern.compile("^sid=([0-9a-f]*)").matcher(s);
                if (m.find()) store.put("sid", m.group(1).isEmpty() ? null : m.group(1));
            }
            InputStream in = code < 400 ? c.getInputStream() : c.getErrorStream();
            return new Reply(code, in == null ? "" : read(in));
        } finally { c.disconnect(); }
    }

    private synchronized SSLSocketFactory factory(String pem) throws Exception {
        if (pem.equals(tlsFor)) return tls;
        KeyStore ks = KeyStore.getInstance(KeyStore.getDefaultType());
        ks.load(null, null);
        ks.setCertificateEntry("ca", CertificateFactory.getInstance("X.509")
            .generateCertificate(new ByteArrayInputStream(pem.getBytes(StandardCharsets.US_ASCII))));
        TrustManagerFactory t = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
        t.init(ks);
        SSLContext x = SSLContext.getInstance("TLS");
        x.init(null, t.getTrustManagers(), null);
        tls = x.getSocketFactory(); tlsFor = pem;
        return tls;
    }

    private static String read(InputStream in) throws IOException {
        try (InputStream i = in) {
            ByteArrayOutputStream o = new ByteArrayOutputStream(); byte[] b = new byte[8192]; int n;
            while ((n = i.read(b)) > 0) { o.write(b, 0, n); if (o.size() > 16_000_000) throw new IOException("too large"); }
            return new String(o.toByteArray(), StandardCharsets.UTF_8);
        }
    }
}

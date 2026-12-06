package br.panela.bolso;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/**
 * Abre o app sempre em https://app.local/ (mesma origem, então os dados salvos
 * não se perdem). A página vem da última versão baixada da internet; se nunca
 * baixou, usa a cópia que está dentro do APK. Funciona sem internet.
 */
public class MainActivity extends Activity {
    // O GitHub Actions troca este texto pelo endereço do seu GitHub Pages.
    private static final String UPDATE_URL = "__UPDATE_URL__";
    private static final String HOST = "app.local";
    private WebView web;

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        web = new WebView(this);
        setContentView(web);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest r) {
                Uri u = r.getUrl();
                if (HOST.equals(u.getHost())) {
                    try {
                        File f = new File(getFilesDir(), "ota/index.html");
                        InputStream in = f.exists() ? new FileInputStream(f) : getAssets().open("index.html");
                        return new WebResourceResponse("text/html", "utf-8", in);
                    } catch (Exception e) {
                        return null;
                    }
                }
                return null;
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                Uri u = r.getUrl();
                if (HOST.equals(u.getHost())) return false;
                startActivity(new Intent(Intent.ACTION_VIEW, u));
                return true;
            }
        });
        web.loadUrl("https://" + HOST + "/index.html");
        checkUpdate();
    }

    /** Baixa a versão mais nova em segundo plano; ela aparece na próxima abertura. */
    private void checkUpdate() {
        if (UPDATE_URL.startsWith("__")) return;
        new Thread(() -> {
            try {
                HttpURLConnection c = (HttpURLConnection) new URL(UPDATE_URL + "index.html").openConnection();
                c.setConnectTimeout(8000);
                c.setReadTimeout(15000);
                if (c.getResponseCode() != 200) return;
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                InputStream in = c.getInputStream();
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                in.close();
                String text = out.toString("utf-8");
                if (text.length() < 1000 || !text.contains("<title>Panela de Bolso</title>")) return;
                File dir = new File(getFilesDir(), "ota");
                dir.mkdirs();
                File tmp = new File(dir, "index.tmp");
                FileOutputStream fo = new FileOutputStream(tmp);
                fo.write(out.toByteArray());
                fo.close();
                File dest = new File(dir, "index.html");
                if (dest.exists()) dest.delete();
                tmp.renameTo(dest);
            } catch (Exception ignored) {
                // sem internet: segue com a versão que já está no aparelho
            }
        }).start();
    }

    @Override
    public void onBackPressed() {
        if (web.canGoBack()) web.goBack(); else super.onBackPressed();
    }
}

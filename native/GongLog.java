package com.gauravguleria.gongtimer;

import android.content.Context;

import java.io.File;
import java.io.FileWriter;
import java.io.RandomAccessFile;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/** Tiny rolling log file (kept under ~100 KB) so problems can be diagnosed afterwards. */
final class GongLog {
    private static final long MAX = 100_000L;
    private static final long KEEP = 50_000L;

    private GongLog() {}

    private static File file(Context c) {
        return new File(c.getFilesDir(), "gong.log");
    }

    static boolean enabled(Context c) {
        return c.getSharedPreferences("gong", Context.MODE_PRIVATE).getBoolean("log_on", true);
    }

    static synchronized void add(Context c, String msg) {
        if (!enabled(c)) return;
        try {
            File f = file(c);
            if (f.length() > MAX) {
                String all = read(c);
                String tail = all.substring((int) Math.max(0, all.length() - KEEP));
                int nl = tail.indexOf('\n');
                if (nl >= 0) tail = tail.substring(nl + 1);
                try (FileWriter w = new FileWriter(f, false)) { w.write(tail); }
            }
            String ts = new SimpleDateFormat("MM-dd HH:mm:ss.SSS", Locale.US).format(new Date());
            try (FileWriter w = new FileWriter(f, true)) { w.write(ts + "  " + msg + "\n"); }
        } catch (Exception ignored) { /* logging must never break the app */ }
    }

    static synchronized String read(Context c) {
        try {
            File f = file(c);
            if (!f.exists()) return "";
            try (RandomAccessFile r = new RandomAccessFile(f, "r")) {
                byte[] b = new byte[(int) r.length()];
                r.readFully(b);
                return new String(b, "UTF-8");
            }
        } catch (Exception e) {
            return "(could not read log: " + e.getMessage() + ")";
        }
    }

    static synchronized void clear(Context c) {
        try { file(c).delete(); } catch (Exception ignored) { }
    }
}

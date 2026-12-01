package com.gauravguleria.gongtimer;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.media.AudioAttributes;
import android.media.AudioManager;
import android.media.MediaPlayer;
import android.media.audiofx.LoudnessEnhancer;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;

import java.util.ArrayList;
import java.util.List;

/**
 * Two jobs:
 *  - "start": keeps the app alive in the foreground for the whole session (shows a notification).
 *  - "ring":  fired by an alarm-clock alarm at the exact time; plays that part's gongs.
 * The alarms, not this service, are what guarantee the gongs ring with the screen off.
 */
public class GongService extends Service {
    static final String CHANNEL = "gong_session";
    static volatile boolean sessionActive = false;

    private Handler handler;
    private PowerManager.WakeLock wakeLock;
    private Runnable endRunnable;
    private final List<Runnable> pending = new ArrayList<>();
    private final List<MediaPlayer> players = new ArrayList<>();
    private final List<LoudnessEnhancer> enhancers = new ArrayList<>();

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (handler == null) handler = new Handler(Looper.getMainLooper());
        String action = intent == null ? null : intent.getAction();

        if (action == null || "stop".equals(action)) {
            shutdown();
            return START_NOT_STICKY;
        }
        if ("stop_all".equals(action)) {
            // "Stop" tapped on the notification: cancel every remaining gong
            GongLog.add(this, "STOP from notification, alarms cancelled");
            GongAlarms.cancelAll(this);
            prefs().edit().remove("session_end").apply();
            shutdown();
            return START_NOT_STICKY;
        }

        startInForeground();

        if ("start".equals(action)) {
            // keep the app process alive for the whole session
            // No wake lock here: the alarms wake the phone for each gong, so the CPU can sleep in between.
            cancelPlayback();
            sessionActive = true;
            long total = intent.getLongExtra("total", 0L);
            GongLog.add(this, "SERVICE start, session " + (total / 1000) + "s, volume " + volume());
            scheduleEnd(total + 40_000L);
        } else if ("ring".equals(action)) {
            long[] rel = intent.getLongArrayExtra("rel");
            long due = intent.getLongExtra("due", 0L);
            GongLog.add(this, "RING received, strikes=" + (rel == null ? 0 : rel.length)
                    + (due > 0 ? ", late " + (System.currentTimeMillis() - due) + " ms" : "")
                    + ", sessionActive=" + sessionActive);
            if (rel == null || rel.length == 0) return START_NOT_STICKY;
            long last = 0;
            for (long r : rel) last = Math.max(last, r);

            if (!sessionActive) {
                // service was restarted by the alarm: stay alive just long enough to ring
                scheduleEnd(last + 30_000L);
            }
            holdWakeLock(last + 60_000L);
            ring(rel);
        }
        return START_NOT_STICKY;
    }

    private void ring(long[] rel) {
        raiseAlarmVolume();
        final long base = SystemClock.uptimeMillis();
        for (final long off : rel) {
            final MediaPlayer[] holder = new MediaPlayer[1];
            final Runnable prepare = new Runnable() {
                @Override public void run() {
                    AudioAttributes attrs = new AudioAttributes.Builder()
                            .setUsage(forceVolume() ? AudioAttributes.USAGE_ALARM : AudioAttributes.USAGE_MEDIA)
                            .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                            .build();
                    holder[0] = MediaPlayer.create(GongService.this, R.raw.gong, attrs, AudioManager.AUDIO_SESSION_ID_GENERATE);
                    if (holder[0] != null) players.add(holder[0]);
                    else GongLog.add(GongService.this, "ERROR MediaPlayer.create returned null");
                }
            };
            Runnable strike = new Runnable() {
                @Override public void run() {
                    if (holder[0] == null) prepare.run();
                    play(holder[0]);
                }
            };
            pending.add(prepare);
            pending.add(strike);
            // the first gong plays immediately; later ones are prepared just ahead of time
            if (off > 4000) handler.postAtTime(prepare, base + off - 4000);
            handler.postAtTime(strike, base + off);
        }
    }

    private void play(MediaPlayer mp) {
        if (mp == null) return;
        try {
            float v = volume();
            if (v <= 1f) {
                mp.setVolume(v, v);
            } else {
                mp.setVolume(1f, 1f);
                try {
                    LoudnessEnhancer le = new LoudnessEnhancer(mp.getAudioSessionId());
                    le.setTargetGain((int) (2000 * Math.log10(v)));
                    le.setEnabled(true);
                    enhancers.add(le);
                } catch (Exception ignored) { /* fall back to normal volume */ }
            }
            mp.setOnCompletionListener(new MediaPlayer.OnCompletionListener() {
                @Override public void onCompletion(MediaPlayer m) {
                    m.release();
                    players.remove(m);
                }
            });
            mp.start();
            GongLog.add(this, "GONG played");
        } catch (Exception e) {
            GongLog.add(this, "ERROR playing gong: " + e);
        }
    }

    private SharedPreferences prefs() {
        return getSharedPreferences("gong", Context.MODE_PRIVATE);
    }

    /** Volume is stored, so it survives Android killing and restarting the app mid-session. */
    private float volume() {
        return prefs().getFloat("volume", 1f);
    }

    private boolean forceVolume() {
        return prefs().getBoolean("force", true);
    }

    /** Put the alarm stream at full so the app's own volume setting decides the loudness. */
    private void raiseAlarmVolume() {
        if (!forceVolume()) return;
        try {
            AudioManager am = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
            if (prefs().getInt("orig_alarm", -1) < 0) {
                prefs().edit().putInt("orig_alarm", am.getStreamVolume(AudioManager.STREAM_ALARM)).apply();
            }
            am.setStreamVolume(AudioManager.STREAM_ALARM, am.getStreamMaxVolume(AudioManager.STREAM_ALARM), 0);
        } catch (Exception e) {
            GongLog.add(this, "ERROR raising alarm volume: " + e);
        }
    }

    private void restoreAlarmVolume() {
        restoreAlarmVolume(this);
    }

    /** Put the user's own alarm volume back. Also called when the app opens, in case the app was killed. */
    static void restoreAlarmVolume(Context c) {
        SharedPreferences p = c.getSharedPreferences("gong", Context.MODE_PRIVATE);
        int orig = p.getInt("orig_alarm", -1);
        if (orig < 0) return;
        try {
            AudioManager am = (AudioManager) c.getSystemService(Context.AUDIO_SERVICE);
            am.setStreamVolume(AudioManager.STREAM_ALARM, orig, 0);
        } catch (Exception ignored) { }
        p.edit().remove("orig_alarm").apply();
    }

    private void holdWakeLock(long ms) {
        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        if (wakeLock == null) {
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "gongtimer:session");
            wakeLock.setReferenceCounted(false);
        }
        wakeLock.acquire(ms);
    }

    private void scheduleEnd(long afterMs) {
        if (endRunnable != null) handler.removeCallbacks(endRunnable);
        endRunnable = new Runnable() {
            @Override public void run() { shutdown(); }
        };
        handler.postDelayed(endRunnable, afterMs);
    }

    private void startInForeground() {
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, "Gong session", NotificationManager.IMPORTANCE_LOW);
            ch.setSound(null, null);
            nm.createNotificationChannel(ch);
        }
        Intent open = getPackageManager().getLaunchIntentForPackage(getPackageName());
        PendingIntent pi = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, CHANNEL) : new Notification.Builder(this);
        Intent stopAll = new Intent(this, GongService.class);
        stopAll.setAction("stop_all");
        PendingIntent stopPi = PendingIntent.getService(this, 200, stopAll, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification n = b.setContentTitle("Gong Timer")
                .setContentText("Session running")
                .setSmallIcon(android.R.drawable.ic_lock_idle_alarm)
                .setContentIntent(pi)
                .setOngoing(true)
                .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Stop session", stopPi)
                .build();
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(1, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
        } else {
            startForeground(1, n);
        }
    }

    private void cancelPlayback() {
        if (handler != null) {
            for (Runnable r : pending) handler.removeCallbacks(r);
        }
        pending.clear();
        for (MediaPlayer m : new ArrayList<>(players)) {
            try { m.stop(); } catch (Exception ignored) { }
            try { m.release(); } catch (Exception ignored) { }
        }
        players.clear();
        for (LoudnessEnhancer e : enhancers) {
            try { e.release(); } catch (Exception ignored) { }
        }
        enhancers.clear();
    }

    private void shutdown() {
        GongLog.add(this, "SERVICE stop");
        sessionActive = false;
        if (handler != null && endRunnable != null) handler.removeCallbacks(endRunnable);
        cancelPlayback();
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        restoreAlarmVolume();
        stopForeground(true);
        stopSelf();
    }

    @Override
    public void onDestroy() {
        sessionActive = false;
        cancelPlayback();
        restoreAlarmVolume();
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        super.onDestroy();
    }
}

package com.gauravguleria.gongtimer;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

/**
 * Schedules each part's gongs as a real alarm-clock alarm (like the Clock app's alarms).
 * Alarm-clock alarms fire on time even when the screen is off, the phone is in Doze,
 * or the app has been frozen in the background.
 */
final class GongAlarms {
    static final int MAX = 120;

    private GongAlarms() {}

    private static PendingIntent ringIntent(Context c, int index, long[] rel, long due, boolean create) {
        Intent i = new Intent(c, GongService.class);
        i.setAction("ring");
        if (rel != null) i.putExtra("rel", rel);
        i.putExtra("due", due);
        int flags = PendingIntent.FLAG_IMMUTABLE | (create ? PendingIntent.FLAG_UPDATE_CURRENT : PendingIntent.FLAG_NO_CREATE);
        if (Build.VERSION.SDK_INT >= 26) {
            return PendingIntent.getForegroundService(c, index, i, flags);
        }
        return PendingIntent.getService(c, index, i, flags);
    }

    static void cancelAll(Context c) {
        AlarmManager am = (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
        for (int i = 0; i < MAX; i++) {
            PendingIntent pi = ringIntent(c, i, null, 0L, false);
            if (pi != null) {
                am.cancel(pi);
                pi.cancel();
            }
        }
    }

    /** groups[g] = strike times in ms from now; the alarm fires at the first one. */
    static void schedule(Context c, long[][] groups) {
        cancelAll(c);
        AlarmManager am = (AlarmManager) c.getSystemService(Context.ALARM_SERVICE);
        Intent open = c.getPackageManager().getLaunchIntentForPackage(c.getPackageName());
        PendingIntent show = PendingIntent.getActivity(c, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        long now = System.currentTimeMillis();

        for (int g = 0; g < groups.length && g < MAX; g++) {
            long[] times = groups[g];
            if (times.length == 0) continue;
            long first = times[0];
            long[] rel = new long[times.length];
            for (int k = 0; k < times.length; k++) rel[k] = times[k] - first;
            PendingIntent pi = ringIntent(c, g, rel, now + first, true);
            GongLog.add(c, "ALARM set #" + g + " in " + (first / 1000) + "s, strikes=" + times.length);
            am.setAlarmClock(new AlarmManager.AlarmClockInfo(now + first, show), pi);
        }
    }
}

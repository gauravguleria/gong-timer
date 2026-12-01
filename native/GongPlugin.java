package com.gauravguleria.gongtimer;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;
import android.view.WindowManager;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;

@CapacitorPlugin(name = "Gong")
public class GongPlugin extends Plugin {

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences("gong", Context.MODE_PRIVATE);
    }

    private boolean sessionActive() {
        return prefs().getLong("session_end", 0L) > System.currentTimeMillis();
    }

    @Override
    public void load() {
        // if the app was killed mid-session, the alarm volume may still be at full: put it back
        if (!sessionActive()) GongService.restoreAlarmVolume(getContext());
    }

    /** Whether a session is still scheduled (false after Stop, including Stop on the notification). */
    @PluginMethod
    public void status(PluginCall call) {
        JSObject o = new JSObject();
        o.put("active", sessionActive());
        call.resolve(o);
    }

    @PluginMethod
    public void setLogging(PluginCall call) {
        prefs().edit().putBoolean("log_on", Boolean.TRUE.equals(call.getBoolean("on", true))).apply();
        call.resolve();
    }

    /**
     * groups: [[ms, ms, ...], ...]  one list per part, strike times in ms from now.
     * total:  length of the whole session in ms.
     */
    @PluginMethod
    public void start(PluginCall call) {
        JSArray arr = call.getArray("groups");
        if (arr == null || arr.length() == 0) {
            call.reject("No gong times given");
            return;
        }
        long[][] groups;
        try {
            groups = new long[arr.length()][];
            for (int g = 0; g < groups.length; g++) {
                JSONArray one = arr.getJSONArray(g);
                groups[g] = new long[one.length()];
                for (int k = 0; k < one.length(); k++) groups[g][k] = one.getLong(k);
            }
        } catch (Exception e) {
            call.reject("Bad gong times: " + e.getMessage());
            return;
        }
        // getLong() returns the default for numbers that fit in an int, so read it as a double
        long total = (long) (double) call.getDouble("total", 0.0);
        float volume = (float) (call.getDouble("volume", 100.0) / 100.0);
        prefs().edit()
                .putBoolean("force", Boolean.TRUE.equals(call.getBoolean("force", true)))
                .putFloat("volume", volume)
                .putLong("session_end", System.currentTimeMillis() + total + 30_000L)
                .apply();

        GongLog.add(getContext(), "---- START " + Build.MANUFACTURER + " " + Build.MODEL + ", Android " + Build.VERSION.RELEASE
                + " (API " + Build.VERSION.SDK_INT + "), groups=" + groups.length + ", total=" + (total / 1000) + "s");
        try {
            GongAlarms.schedule(getContext(), groups);
        } catch (Exception e) {
            call.reject("Could not set alarms: " + e.getMessage());
            return;
        }

        try {
            Intent intent = new Intent(getContext(), GongService.class);
            intent.setAction("start");
            intent.putExtra("total", total);
            ContextCompat.startForegroundService(getContext(), intent);
        } catch (Exception e) {
            // alarms are already set and will still ring; only the keep-alive service failed
            JSObject o = new JSObject();
            o.put("serviceError", String.valueOf(e.getMessage()));
            call.resolve(o);
            return;
        }
        call.resolve();
    }

    @PluginMethod
    public void stop(PluginCall call) {
        GongLog.add(getContext(), "STOP pressed, alarms cancelled");
        GongAlarms.cancelAll(getContext());
        prefs().edit().remove("session_end").apply();
        Intent intent = new Intent(getContext(), GongService.class);
        intent.setAction("stop");
        getContext().startService(intent);
        call.resolve();
    }

    @PluginMethod
    public void setVolume(PluginCall call) {
        prefs().edit().putFloat("volume", (float) (call.getDouble("volume", 100.0) / 100.0)).apply();
        call.resolve();
    }

    @PluginMethod
    public void keepAwake(PluginCall call) {
        final boolean on = Boolean.TRUE.equals(call.getBoolean("on", false));
        getActivity().runOnUiThread(new Runnable() {
            @Override public void run() {
                if (on) getActivity().getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                else getActivity().getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            }
        });
        call.resolve();
    }

    @PluginMethod
    public void batteryStatus(PluginCall call) {
        PowerManager pm = (PowerManager) getContext().getSystemService(Context.POWER_SERVICE);
        boolean ok = Build.VERSION.SDK_INT < 23 || pm.isIgnoringBatteryOptimizations(getContext().getPackageName());
        JSObject o = new JSObject();
        o.put("unrestricted", ok);
        call.resolve(o);
    }

    @PluginMethod
    public void requestBatteryExemption(PluginCall call) {
        try {
            Intent i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
            i.setData(Uri.parse("package:" + getContext().getPackageName()));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(i);
            call.resolve();
        } catch (Exception e) {
            call.reject("Could not open battery settings");
        }
    }

    @PluginMethod
    public void openAppSettings(PluginCall call) {
        try {
            Intent i = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
            i.setData(Uri.parse("package:" + getContext().getPackageName()));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(i);
            call.resolve();
        } catch (Exception e) {
            call.reject("Could not open app settings");
        }
    }

    @PluginMethod
    public void log(PluginCall call) {
        GongLog.add(getContext(), "app: " + call.getString("msg", ""));
        call.resolve();
    }

    @PluginMethod
    public void getLog(PluginCall call) {
        JSObject o = new JSObject();
        o.put("text", GongLog.read(getContext()));
        call.resolve(o);
    }

    @PluginMethod
    public void clearLog(PluginCall call) {
        GongLog.clear(getContext());
        call.resolve();
    }

    /** Plays one gong through the same path as a real session (alarm stream, forced volume). */
    @PluginMethod
    public void test(PluginCall call) {
        prefs().edit()
                .putBoolean("force", Boolean.TRUE.equals(call.getBoolean("force", true)))
                .putFloat("volume", (float) (call.getDouble("volume", 100.0) / 100.0))
                .apply();
        Intent intent = new Intent(getContext(), GongService.class);
        intent.setAction("ring");
        intent.putExtra("rel", new long[]{0L});
        ContextCompat.startForegroundService(getContext(), intent);
        call.resolve();
    }
}

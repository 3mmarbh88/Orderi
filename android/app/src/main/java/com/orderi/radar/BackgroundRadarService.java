package com.orderi.radar;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.os.Build;
import android.os.IBinder;
import android.util.Log;

public class BackgroundRadarService extends Service {
    public static final String PREFS = "orderi_runtime";
    public static final String KEY_ENABLED = "background_radar_enabled";
    public static final String KEY_LICENSED = "official_license_active";
    public static final String KEY_BACKGROUND_MODE = "background_mode_active";
    public static final String KEY_BRIDGE_KEEPALIVE_URL = "bridge_keepalive_url";
    private static final String CHANNEL_ID = "orderi_background_radar";
    private static final int NOTIFICATION_ID = 74021;
    private static final String TAG = "OrderiBackgroundRadar";
    private java.util.concurrent.ScheduledExecutorService keepAliveExecutor;

    @Override public void onCreate() {
        super.onCreate();
        createNotificationChannel();
        WhatsAppStyleOrderNotifier.ensureChannel(this);
        startKeepAliveScheduler();
    }

    private void startKeepAliveScheduler() {
        stopKeepAliveScheduler();
        keepAliveExecutor = java.util.concurrent.Executors.newSingleThreadScheduledExecutor();
        keepAliveExecutor.scheduleWithFixedDelay(() -> {
            try {
                android.content.SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
                boolean active = prefs.getBoolean(KEY_ENABLED, false) && prefs.getBoolean(KEY_LICENSED, false);
                String rawOrigin = prefs.getString(KEY_BRIDGE_KEEPALIVE_URL, "");
                if (!active || rawOrigin == null || !rawOrigin.startsWith("https://")) return;
                String baseUrl = rawOrigin.replaceAll("/+$", "");
                java.net.URL url = new java.net.URL(baseUrl + "/api/bridge/ping");
                java.net.HttpURLConnection conn = (java.net.HttpURLConnection) url.openConnection();
                conn.setRequestMethod("GET");
                conn.setConnectTimeout(5000);
                conn.setReadTimeout(5000);
                conn.setUseCaches(false);
                try {
                    conn.getResponseCode();
                } finally {
                    conn.disconnect();
                }
            } catch (Exception ignored) {
                // Silent keep-alive failure; next tick retries cleanly
            }
        }, 30, 90, java.util.concurrent.TimeUnit.SECONDS);
    }

    private void stopKeepAliveScheduler() {
        if (keepAliveExecutor != null) {
            try {
                keepAliveExecutor.shutdownNow();
            } catch (Exception ignored) {}
            keepAliveExecutor = null;
        }
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        android.content.SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        boolean enabled = prefs.getBoolean(KEY_ENABLED, false) && prefs.getBoolean(KEY_LICENSED, false);
        if (!enabled) {
            stopKeepAliveScheduler();
            stopForeground(true);
            stopSelf(startId);
            return START_NOT_STICKY;
        }
        if (keepAliveExecutor == null || keepAliveExecutor.isShutdown()) {
            startKeepAliveScheduler();
        }
        if (Build.VERSION.SDK_INT >= 29) {
            try {
                startForeground(NOTIFICATION_ID, buildNotification(),
                        android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
            } catch (RuntimeException e) {
                Log.e(TAG, "Could not promote radar service to foreground", e);
                stopSelf(startId);
                return START_NOT_STICKY;
            }
        } else startForeground(NOTIFICATION_ID, buildNotification());
        return START_STICKY;
    }

    @Override public void onDestroy() {
        stopKeepAliveScheduler();
        super.onDestroy();
    }

    @Override public void onTaskRemoved(Intent rootIntent) {
        android.content.SharedPreferences runtimePrefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        android.content.SharedPreferences filterPrefs = getSharedPreferences("orderi_filter_settings", MODE_PRIVATE);
        boolean licensed = runtimePrefs.getBoolean(KEY_LICENSED, false);
        boolean enabled = runtimePrefs.getBoolean(KEY_ENABLED, false);
        boolean notificationsEnabled = filterPrefs.getBoolean("notifications_enabled", true);

        if (licensed && enabled && notificationsEnabled) {
            Log.i(TAG, "Task removed; keeping radar active for closed-app WhatsApp heads-up notifications");
            super.onTaskRemoved(rootIntent);
            return;
        }

        Log.i(TAG, "Task removed; radar disabled or unlicensed, stopping foreground service");
        stopKeepAliveScheduler();
        runtimePrefs.edit().putBoolean(KEY_ENABLED, false).apply();
        stopForeground(true);
        stopSelf();
        super.onTaskRemoved(rootIntent);
    }
    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(CHANNEL_ID,
                    "Orderi background radar", NotificationManager.IMPORTANCE_LOW);
            channel.setDescription("Orderi radar active while the app is in the background");
            channel.setShowBadge(false);
            NotificationManager manager = getSystemService(NotificationManager.class);
            if (manager != null) manager.createNotificationChannel(channel);
        }
    }
    private Notification buildNotification() {
        Intent launch = getPackageManager().getLaunchIntentForPackage(getPackageName());
        PendingIntent pi = null;
        if (launch != null) {
            launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
            pi = PendingIntent.getActivity(this, NOTIFICATION_ID, launch, flags);
        }
        Notification.Builder b = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CHANNEL_ID) : new Notification.Builder(this);
        b.setSmallIcon(R.drawable.orderi_notification_icon)
                .setContentTitle("Orderi — الرادار يعمل")
                .setContentText("مراقبة الطلبات بالخلفية أثناء قفل الشاشة")
                .setOngoing(true).setCategory(Notification.CATEGORY_SERVICE)
                .setPriority(Notification.PRIORITY_LOW);
        if (pi != null) b.setContentIntent(pi);
        return b.build();
    }
    @Override public IBinder onBind(Intent intent) { return null; }
}
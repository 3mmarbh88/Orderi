package com.orderi.radar;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Typeface;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.text.TextUtils;

import androidx.core.app.NotificationCompat;
import androidx.core.app.Person;
import androidx.core.graphics.drawable.IconCompat;

import org.json.JSONArray;

/**
 * Renders incoming Orderi delivery alerts as native Android WhatsApp-style
 * MessagingStyle heads-up popup notifications, both when Orderi is open and
 * when the app is completely closed in the background.
 */
public final class WhatsAppStyleOrderNotifier {
    public static final String CHANNEL_ID = "orderi_whatsapp_headsup_v2";
    private static final String CHANNEL_NAME = "Orderi - تنبيهات الطلبات المنبثقة";
    private static final String CHANNEL_DESC = "إشعارات الطلبات المنبثقة بأسلوب واتساب حتى عند إغلاق التطبيق";
    private static final int WHATSAPP_GREEN = 0xFF25D366;
    private static final int PASSENGER_RED = 0xFFE11D48;
    private static final long[] WHATSAPP_VIBRATION = new long[]{0L, 180L, 90L, 180L};

    private WhatsAppStyleOrderNotifier() {}

    public static void ensureChannel(Context context) {
        if (context == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;

        NotificationChannel existing = manager.getNotificationChannel(CHANNEL_ID);
        if (existing != null && existing.getImportance() >= NotificationManager.IMPORTANCE_HIGH) {
            return;
        }

        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                CHANNEL_NAME,
                NotificationManager.IMPORTANCE_HIGH
        );
        channel.setDescription(CHANNEL_DESC);
        channel.enableVibration(true);
        channel.setVibrationPattern(WHATSAPP_VIBRATION);
        channel.enableLights(true);
        channel.setLightColor(WHATSAPP_GREEN);
        channel.setShowBadge(true);
        channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);

        Uri soundUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
        if (soundUri != null) {
            AudioAttributes audioAttrs = new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION_COMMUNICATION_INSTANT)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build();
            channel.setSound(soundUri, audioAttrs);
        }

        manager.createNotificationChannel(channel);
    }

    public static int showOrderHeadsUp(
            Context context,
            String orderId,
            String fromArea,
            String toArea,
            double price,
            String priceDisplay,
            String rawText,
            String groupName,
            String senderName,
            String senderPhone,
            boolean isGroup,
            boolean isPassenger,
            int passengerCount,
            long timestampMs
    ) {
        if (context == null || TextUtils.isEmpty(orderId)) return 0;
        NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return 0;

        ensureChannel(context);

        int notificationId = orderId.hashCode() & 0x7fffffff;
        if (notificationId == 0) notificationId = 1;

        long when = timestampMs > 0 ? timestampMs : System.currentTimeMillis();
        String safeFrom = TextUtils.isEmpty(fromArea) ? "البحرين" : fromArea.trim();
        String safeTo = TextUtils.isEmpty(toArea) ? "حسب الموقع" : toArea.trim();
        String cleanPrice = TextUtils.isEmpty(priceDisplay)
                ? ""
                : priceDisplay.replace(" د.ب", " دينار").trim();
        String routeLine = (isPassenger ? "🚨 نقل ركاب • " : "📍 ")
                + safeFrom + " ← " + safeTo
                + (cleanPrice.isEmpty() ? "" : " • " + cleanPrice);

        String normalizedRaw = rawText == null ? "" : rawText.trim().replaceAll("\\s+", " ");
        if (normalizedRaw.length() > 140) {
            normalizedRaw = normalizedRaw.substring(0, 140) + "...";
        }
        String messageBody = normalizedRaw.isEmpty()
                ? routeLine
                : routeLine + "\n" + normalizedRaw;

        String displaySender = !TextUtils.isEmpty(senderName)
                ? senderName.trim()
                : (!TextUtils.isEmpty(senderPhone) ? senderPhone.trim() : "معلن واتساب");
        String displayGroup = !TextUtils.isEmpty(groupName) ? groupName.trim() : "";

        int accentColor = isPassenger ? PASSENGER_RED : WHATSAPP_GREEN;
        Bitmap avatarBitmap = buildCircularAvatar(displaySender, accentColor, isPassenger);
        IconCompat avatarIcon = IconCompat.createWithBitmap(avatarBitmap);

        Person mePerson = new Person.Builder()
                .setName("Orderi")
                .build();

        Person senderPerson = new Person.Builder()
                .setName(displaySender)
                .setIcon(avatarIcon)
                .build();

        NotificationCompat.MessagingStyle messagingStyle = new NotificationCompat.MessagingStyle(mePerson)
                .addMessage(messageBody, when, senderPerson);

        if (isGroup && !displayGroup.isEmpty()) {
            messagingStyle.setConversationTitle(displayGroup);
            messagingStyle.setGroupConversation(true);
        } else if (!displayGroup.isEmpty() && !displayGroup.equals(displaySender)) {
            messagingStyle.setConversationTitle(displayGroup);
            messagingStyle.setGroupConversation(true);
        }

        PendingIntent openPendingIntent = buildLaunchIntent(
                context, notificationId, "open",
                orderId, safeFrom, safeTo, price, rawText,
                displayGroup, displaySender, senderPhone, isPassenger, passengerCount
        );

        PendingIntent acceptPendingIntent = buildLaunchIntent(
                context, notificationId + 100003, "accept",
                orderId, safeFrom, safeTo, price, rawText,
                displayGroup, displaySender, senderPhone, isPassenger, passengerCount
        );

        Intent delete = new Intent(context, OrderiOrderNotificationDismissReceiver.class);
        delete.setAction(OrderiOrderNotificationDismissReceiver.ACTION_DISMISSED);
        delete.putExtra("order_id", orderId);
        int piFlags = Build.VERSION.SDK_INT >= Build.VERSION_CODES.M
                ? PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
                : PendingIntent.FLAG_UPDATE_CURRENT;
        PendingIntent deleteIntent = PendingIntent.getBroadcast(context, notificationId, delete, piFlags);

        String fallbackTitle = !displayGroup.isEmpty()
                ? displaySender + " • " + displayGroup
                : displaySender;

        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(R.drawable.orderi_notification_icon)
                .setLargeIcon(avatarBitmap)
                .setColor(accentColor)
                .setContentTitle(fallbackTitle)
                .setContentText(routeLine)
                .setSubText(!displayGroup.isEmpty() ? displayGroup : "WhatsApp • Orderi")
                .setStyle(messagingStyle)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setPriority(NotificationCompat.PRIORITY_MAX)
                .setDefaults(NotificationCompat.DEFAULT_ALL)
                .setVibrate(WHATSAPP_VIBRATION)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setShowWhen(true)
                .setWhen(when)
                .setAutoCancel(true)
                .setOnlyAlertOnce(false)
                .setDeleteIntent(deleteIntent);

        if (openPendingIntent != null) {
            builder.setContentIntent(openPendingIntent);
            builder.addAction(0, "عرض التفاصيل", openPendingIntent);
        }
        if (acceptPendingIntent != null && !isPassenger) {
            builder.addAction(0, "قبول الطلب ✓", acceptPendingIntent);
        }

        manager.notify(notificationId, builder.build());
        trackNotificationId(context, orderId);
        return notificationId;
    }

    private static PendingIntent buildLaunchIntent(
            Context context,
            int requestCode,
            String quickAction,
            String orderId,
            String fromArea,
            String toArea,
            double price,
            String rawText,
            String groupName,
            String senderName,
            String senderPhone,
            boolean isPassenger,
            int passengerCount
    ) {
        Intent launch = context.getPackageManager().getLaunchIntentForPackage(context.getPackageName());
        if (launch == null) return null;
        launch.setAction(Intent.ACTION_VIEW);
        launch.setData(Uri.parse("orderi://order/" + Uri.encode(orderId) + "?action=" + Uri.encode(quickAction)));
        launch.putExtra("order_id", orderId);
        launch.putExtra("quick_action", quickAction);
        launch.putExtra("from_area", fromArea);
        launch.putExtra("to_area", toArea);
        launch.putExtra("price", (float) price);
        launch.putExtra("raw_text", rawText == null ? "" : rawText);
        launch.putExtra("group_name", groupName == null ? "" : groupName);
        launch.putExtra("sender_name", senderName == null ? "" : senderName);
        launch.putExtra("sender_phone", senderPhone == null ? "" : senderPhone);
        launch.putExtra("is_passenger", isPassenger);
        launch.putExtra("passenger_count", passengerCount);
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);

        int flags = Build.VERSION.SDK_INT >= Build.VERSION_CODES.M
                ? PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
                : PendingIntent.FLAG_UPDATE_CURRENT;
        return PendingIntent.getActivity(context, requestCode, launch, flags);
    }

    private static Bitmap buildCircularAvatar(String label, int bgColor, boolean isPassenger) {
        int size = 128;
        Bitmap bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(bmp);

        Paint bgPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        bgPaint.setColor(bgColor);
        canvas.drawCircle(size / 2f, size / 2f, size / 2f, bgPaint);

        String glyph = isPassenger ? "!" : "O";
        if (!isPassenger && !TextUtils.isEmpty(label)) {
            String trimmed = label.trim();
            for (int i = 0; i < trimmed.length(); i++) {
                char c = trimmed.charAt(i);
                if (Character.isLetterOrDigit(c)) {
                    glyph = String.valueOf(Character.toUpperCase(c));
                    break;
                }
            }
        }

        Paint textPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        textPaint.setColor(Color.WHITE);
        textPaint.setTextSize(56f);
        textPaint.setTypeface(Typeface.create(Typeface.DEFAULT, Typeface.BOLD));
        textPaint.setTextAlign(Paint.Align.CENTER);
        Paint.FontMetrics fm = textPaint.getFontMetrics();
        float y = (size / 2f) - ((fm.ascent + fm.descent) / 2f);
        canvas.drawText(glyph, size / 2f, y, textPaint);

        return bmp;
    }

    private static void trackNotificationId(Context context, String orderId) {
        try {
            SharedPreferences prefs = context.getSharedPreferences("orderi_radar_notification_ids", Context.MODE_PRIVATE);
            JSONArray ids = new JSONArray(prefs.getString("ids", "[]"));
            boolean found = false;
            for (int i = 0; i < ids.length(); i++) {
                if (orderId.equals(ids.optString(i))) {
                    found = true;
                    break;
                }
            }
            if (!found) {
                ids.put(orderId);
                prefs.edit().putString("ids", ids.toString()).apply();
            }
        } catch (Exception ignored) {}
    }
}

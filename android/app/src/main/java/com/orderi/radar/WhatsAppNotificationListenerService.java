package com.orderi.radar;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ComponentName;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.os.Parcelable;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;
import android.text.TextUtils;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.UUID;

/**
 * Native Android listener for WhatsApp notifications only.
 * It does not read WhatsApp's database or messages directly; it receives
 * whatever WhatsApp exposes in the Android notification shade.
 */
public class WhatsAppNotificationListenerService extends NotificationListenerService {
    public static final String PACKAGE_WHATSAPP = "com.whatsapp";
    public static final String PACKAGE_WHATSAPP_BUSINESS = "com.whatsapp.w4b";
    public static final String PREFS = "orderi_native_notifications";
    public static final String KEY_EVENTS = "events";
    public static final String ACTION_EVENT = "com.orderi.radar.WHATSAPP_NOTIFICATION";
    private static final String CHANNEL_ID = "orderi_orders";
    private static final String DEDUP_PREFS = "orderi_native_dedup";
    private static final long NATIVE_DEDUP_TTL_MS = 90_000L;

    public static boolean isWhatsAppPackage(String pkg) {
        return PACKAGE_WHATSAPP.equals(pkg) || PACKAGE_WHATSAPP_BUSINESS.equals(pkg);
    }

    public static class ReplyActionHolder {
        public PendingIntent pendingIntent;
        public android.app.RemoteInput[] remoteInputs;
        public long timestamp;
        public boolean isGroup;
        public String packageName;
        public String title;
        public String senderName;
        public String senderPhone;
        public String senderIdentityKey;
        public String senderUri;
        public String shortcutId;
    }
    private static final java.util.concurrent.ConcurrentHashMap<String, ReplyActionHolder> REPLY_ACTIONS = new java.util.concurrent.ConcurrentHashMap<>();

    public static class ChatIntentHolder {
        public PendingIntent contentIntent;
        public long timestamp;
        public boolean isGroup;
        public String title;
        public String packageName;
        public String senderName;
        public String senderPhone;
        public String senderIdentityKey;
        public String senderUri;
        public String shortcutId;
    }
    private static final java.util.concurrent.ConcurrentHashMap<String, ChatIntentHolder> CHAT_INTENTS = new java.util.concurrent.ConcurrentHashMap<>();

    public static class MarkAsReadHolder {
        public PendingIntent pendingIntent;
        public String key;
        public long timestamp;
        public String title;
        public boolean isGroup;
    }
    private static final java.util.concurrent.ConcurrentHashMap<String, MarkAsReadHolder> MARK_AS_READ_ACTIONS = new java.util.concurrent.ConcurrentHashMap<>();
    private static volatile WhatsAppNotificationListenerService instance;

    public static WhatsAppNotificationListenerService getInstance() {
        return instance;
    }

    public static boolean isServiceConnected() {
        return instance != null;
    }

    @Override
    public void onListenerConnected() {
        super.onListenerConnected();
        instance = this;
        com.orderi.whatsapp.WhatsAppServiceMonitor.setServiceConnected(true);
    }

    @Override
    public void onListenerDisconnected() {
        if (instance == this) instance = null;
        com.orderi.whatsapp.WhatsAppServiceMonitor.setServiceConnected(false);
        super.onListenerDisconnected();

        // Android may temporarily disconnect notification listeners. Ask the
        // system to rebind this listener when supported; if the user revoked the
        // notification-listener permission, Android still requires user action.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            try {
                requestRebind(new ComponentName(this, WhatsAppNotificationListenerService.class));
            } catch (RuntimeException error) {
                android.util.Log.w("WhatsAppNotificationListenerService",
                        "Could not request notification-listener rebind", error);
            }
        }
    }

    /**
     * Marks only the exact WhatsApp group that produced a confirmed parsed order.
     * Does not cancel notifications or execute actions for any other conversation.
     */
    public static int markWhatsAppGroupAsRead(String targetGroup) {
        if (TextUtils.isEmpty(targetGroup)) return 0;
        String normalizedTarget = targetGroup.trim().toLowerCase(java.util.Locale.ROOT);
        java.util.HashSet<PendingIntent> sentIntents = new java.util.HashSet<>();
        int count = 0;
        for (MarkAsReadHolder holder : MARK_AS_READ_ACTIONS.values()) {
            if (holder == null || !holder.isGroup || holder.pendingIntent == null || TextUtils.isEmpty(holder.title)) continue;
            String normalizedTitle = holder.title.trim().toLowerCase(java.util.Locale.ROOT);
            if (!normalizedTitle.equals(normalizedTarget)) continue;
            if (sentIntents.contains(holder.pendingIntent)) continue;
            try {
                holder.pendingIntent.send();
                sentIntents.add(holder.pendingIntent);
                count++;
            } catch (Exception e) {
                android.util.Log.w("WhatsAppNotificationListenerService", "Could not mark source group as read", e);
            }
        }
        return count;
    }

    private static String cleanGroupTitle(String s) {
        if (s == null) return "";
        return s.trim().toLowerCase(java.util.Locale.ROOT)
                .replaceAll("[إأآا]", "ا")
                .replaceAll("ة", "ه")
                .replaceAll("ى", "ي")
                .replaceAll("[^\\p{L}\\p{N}\\s]", "")
                .replaceAll("\\s+", " ").trim();
    }

    private static boolean matchesTargetGroup(String title, java.util.HashSet<String> wantedGroups) {
        if (wantedGroups == null || wantedGroups.isEmpty()) return true;
        String clean = cleanGroupTitle(title);
        if (clean.isEmpty()) return false;
        if (wantedGroups.contains(clean)) return true;
        for (String w : wantedGroups) {
            if (w.isEmpty()) continue;
            if (clean.contains(w) || w.contains(clean)) return true;
        }
        return false;
    }

    public static int markAllWhatsAppAsRead(android.content.Context context) {
        return markAllWhatsAppAsRead(context, null);
    }

    /**
     * Marks group notifications as read.
     * When targetGroups is provided, matches those groups flexibly.
     * When targetGroups is empty or null, marks all active WhatsApp group notifications as read,
     * while strictly protecting and excluding personal private chats.
     */
    public static int markAllWhatsAppAsRead(android.content.Context context, java.util.List<String> targetGroups) {
        // A null/empty target list is the explicit Read All mode: mark every
        // notification that Android positively identifies as a WhatsApp group.
        // Private 1-on-1 notifications remain excluded by the isGroup checks below.
        boolean matchAnyGroup = targetGroups == null || targetGroups.isEmpty();
        java.util.HashSet<String> wantedGroups = new java.util.HashSet<>();
        if (targetGroups != null) {
            for (String group : targetGroups) {
                if (group != null && !group.trim().isEmpty()) {
                    String cleaned = cleanGroupTitle(group);
                    if (!cleaned.isEmpty()) wantedGroups.add(cleaned);
                }
            }
        }
        if (!matchAnyGroup && wantedGroups.isEmpty()) return 0;

        java.util.HashSet<PendingIntent> sentIntents = new java.util.HashSet<>();
        int count = 0;

        // 1. Use cached actions for active WhatsApp groups
        for (MarkAsReadHolder holder : MARK_AS_READ_ACTIONS.values()) {
            if (holder == null || !holder.isGroup || holder.pendingIntent == null || TextUtils.isEmpty(holder.title)) continue;
            if (!matchAnyGroup && !matchesTargetGroup(holder.title, wantedGroups)) continue;
            if (sentIntents.contains(holder.pendingIntent)) continue;
            try {
                holder.pendingIntent.send();
                sentIntents.add(holder.pendingIntent);
                count++;
            } catch (Exception e) {
                android.util.Log.w("WhatsAppNotificationListenerService", "Could not mark requested group as read", e);
            }
        }

        // 2. Inspect active notifications and execute explicit Mark-as-read action on matching groups
        if (instance != null) {
            try {
                StatusBarNotification[] active = instance.getActiveNotifications();
                if (active != null) {
                    for (StatusBarNotification sbn : active) {
                        if (sbn == null || !isWhatsAppPackage(sbn.getPackageName())) continue;
                        Notification notification = sbn.getNotification();
                        if (notification == null || notification.extras == null) continue;
                        android.os.Bundle extras = notification.extras;
                        CharSequence conversationTitle = extras.getCharSequence(Notification.EXTRA_CONVERSATION_TITLE);
                        if (TextUtils.isEmpty(conversationTitle)) conversationTitle = extras.getCharSequence(Notification.EXTRA_TITLE);
                        String resolvedTitle = conversationTitle == null ? "" : conversationTitle.toString().trim();
                        boolean isGroup = extras.getBoolean(Notification.EXTRA_IS_GROUP_CONVERSATION, false)
                                || extras.getBoolean("is_group_conversation", false);
                        // Strictly protect private 1-on-1 personal chats from being mass-marked
                        if (!isGroup) continue;
                        if (!matchAnyGroup && !matchesTargetGroup(resolvedTitle, wantedGroups)) continue;

                        java.util.List<Notification.Action> actions = new java.util.ArrayList<>();
                        if (notification.actions != null) {
                            for (Notification.Action action : notification.actions) if (action != null) actions.add(action);
                        }
                        for (Notification.Action action : actions) {
                            if (action.actionIntent == null || sentIntents.contains(action.actionIntent)) continue;
                            String label = action.title == null ? "" : action.title.toString().toLowerCase(java.util.Locale.ROOT);
                            boolean markRead = label.contains("read") || label.contains("مقروء")
                                    || label.contains("قراءة") || label.contains("تمييز")
                                    || label.contains("تعليم") || label.contains("mark");
                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                                    && action.getSemanticAction() == Notification.Action.SEMANTIC_ACTION_MARK_AS_READ) {
                                markRead = true;
                            }
                            if (!markRead) continue;
                            try {
                                action.actionIntent.send();
                                sentIntents.add(action.actionIntent);
                                count++;
                            } catch (Exception e) {
                                android.util.Log.w("WhatsAppNotificationListenerService", "Could not execute group mark-as-read action", e);
                            }
                        }
                    }
                }
            } catch (Exception e) {
                android.util.Log.w("WhatsAppNotificationListenerService", "Could not inspect active WhatsApp notifications", e);
            }
        }
        return count;
    }

    /**
     * Checks and counts active unread WhatsApp notifications currently in the status bar/shade.
     * Only counts group notifications; strictly excludes private 1-on-1 chats.
     */
    public static int getUnreadWhatsAppNotificationCount() {
        int count = 0;
        if (instance != null) {
            try {
                StatusBarNotification[] active = instance.getActiveNotifications();
                if (active != null) {
                    for (StatusBarNotification sbn : active) {
                        if (sbn == null || !isWhatsAppPackage(sbn.getPackageName())) continue;
                        Notification notification = sbn.getNotification();
                        if (notification == null || notification.extras == null) continue;
                        android.os.Bundle extras = notification.extras;
                        boolean isGroup = extras.getBoolean(Notification.EXTRA_IS_GROUP_CONVERSATION, false)
                                || extras.getBoolean("is_group_conversation", false);
                        if (!isGroup) continue;
                        count++;
                    }
                }
            } catch (Exception e) {
                android.util.Log.w("WhatsAppNotificationListenerService", "Could not check unread WhatsApp notifications", e);
            }
        }
        if (count == 0 && !MARK_AS_READ_ACTIONS.isEmpty()) {
            for (MarkAsReadHolder holder : MARK_AS_READ_ACTIONS.values()) {
                if (holder != null && holder.isGroup && holder.pendingIntent != null) {
                    count++;
                }
            }
        }
        return count;
    }

    private static String normalizePrivateIdentity(String raw) {
        if (raw == null) return "";
        String s = raw.replaceAll("[\\u200E\\u200F\\u202A-\\u202E\\u2066-\\u2069]", "").trim();
        if (s.isEmpty()) return "";
        boolean hasLetterOrDigit = false;
        for (int i = 0; i < s.length();) {
            int cp = s.codePointAt(i);
            if (Character.isLetterOrDigit(cp)) {
                hasLetterOrDigit = true;
                break;
            }
            i += Character.charCount(cp);
        }
        if (hasLetterOrDigit) {
            s = s.replaceAll("^[\\s~@+：:،,؛;\\p{So}\\p{Sk}]+", "")
                 .replaceAll("[\\s~@+：:،,؛;\\p{So}\\p{Sk}]+$", "").trim();
        } else {
            s = s.replaceAll("^[\\s~@+：:،,؛;]+", "")
                 .replaceAll("[\\s~@+：:،,؛;]+$", "").trim();
        }
        s = java.text.Normalizer.normalize(s, java.text.Normalizer.Form.NFKC);
        s = s.replaceAll("[\\u064B-\\u065F\\u0670]", "");
        return s.toLowerCase(java.util.Locale.ROOT).replaceAll("\\s+", " ").trim();
    }

    private static String normalizeBahrainDigits(String raw) {
        if (raw == null) return "";
        String digits = raw.replaceAll("\\D", "");
        if (digits.startsWith("00973") && digits.length() == 13) {
            digits = digits.substring(2);
        }
        if (digits.length() == 8) {
            digits = "973" + digits;
        }
        return digits;
    }

    private static boolean digitsMatchExactBahrain(String a, String b) {
        String na = normalizeBahrainDigits(a);
        String nb = normalizeBahrainDigits(b);
        return na.length() >= 8 && nb.length() >= 8 && na.equals(nb);
    }

    private static boolean isGenericPlaceholderName(String normalizedIdentity) {
        if (TextUtils.isEmpty(normalizedIdentity)) return true;
        return normalizedIdentity.equals("صاحب الاعلان")
                || normalizedIdentity.equals("صاحب الإعلان")
                || normalizedIdentity.equals("واتساب")
                || normalizedIdentity.equals("whatsapp")
                || normalizedIdentity.equals("whatsapp messenger")
                || normalizedIdentity.equals("معلن بالقروب")
                || normalizedIdentity.equals("معلن في القروب")
                || normalizedIdentity.equals("معلن بالقروب المؤرشف")
                || normalizedIdentity.equals("مجهول");
    }

    private static boolean matchesPrivateHolder(
            String packageName,
            boolean isGroup,
            long timestamp,
            String holderTitle,
            String holderSenderName,
            String holderSenderPhone,
            String holderSenderIdentityKey,
            String holderSenderUri,
            String targetPhone,
            String targetName,
            String targetSenderKey,
            String targetSenderUri) {
        if (isGroup || !PACKAGE_WHATSAPP.equals(packageName)) return false;
        long now = System.currentTimeMillis();
        if (timestamp <= 0L || now - timestamp < 0L || now - timestamp > 900_000L) return false;

        if (!TextUtils.isEmpty(targetSenderKey) && !TextUtils.isEmpty(holderSenderIdentityKey)
                && targetSenderKey.trim().equals(holderSenderIdentityKey.trim())) {
            return true;
        }
        if (!TextUtils.isEmpty(targetSenderUri) && !TextUtils.isEmpty(holderSenderUri)
                && targetSenderUri.trim().equals(holderSenderUri.trim())) {
            return true;
        }

        String cleanPhone = normalizeBahrainDigits(targetPhone);
        if (cleanPhone.length() >= 8 && cleanPhone.length() <= 15) {
            if (digitsMatchExactBahrain(holderSenderPhone, cleanPhone)
                    || digitsMatchExactBahrain(holderTitle, cleanPhone)
                    || digitsMatchExactBahrain(holderSenderName, cleanPhone)) {
                return true;
            }
        }

        String wantedIdentity = normalizePrivateIdentity(targetName);
        if (!isGenericPlaceholderName(wantedIdentity)) {
            String normSender = normalizePrivateIdentity(holderSenderName);
            String normTitle = normalizePrivateIdentity(holderTitle);
            if ((!TextUtils.isEmpty(normSender) && normSender.equals(wantedIdentity))
                    || (!TextUtils.isEmpty(normTitle) && normTitle.equals(wantedIdentity))) {
                return true;
            }
        }
        return false;
    }

    public static boolean openWhatsAppConversation(android.content.Context context, String targetTitle) {
        return openWhatsAppGroupConversation(context, targetTitle);
    }

    /**
     * Open a group only when a cached notification intent matches its name exactly
     * and that notification was identified as a group.
     */
    public static boolean openWhatsAppGroupConversation(android.content.Context context, String targetTitle) {
        if (TextUtils.isEmpty(targetTitle)) return false;
        String targetNormalized = targetTitle.trim().toLowerCase(java.util.Locale.ROOT).replaceAll("\\s+", " ");
        long now = System.currentTimeMillis();
        for (java.util.Map.Entry<String, ChatIntentHolder> entry : CHAT_INTENTS.entrySet()) {
            ChatIntentHolder holder = entry.getValue();
            if (holder == null || !holder.isGroup || holder.contentIntent == null
                    || holder.timestamp <= 0L || now - holder.timestamp < 0L
                    || now - holder.timestamp > 900_000L) continue;
            if (!PACKAGE_WHATSAPP.equals(holder.packageName)) continue;
            String title = holder.title != null ? holder.title : entry.getKey();
            if (title == null || !title.trim().toLowerCase(java.util.Locale.ROOT).replaceAll("\\s+", " ").equals(targetNormalized)) continue;
            try {
                holder.contentIntent.send();
                return true;
            } catch (Exception e) {
                android.util.Log.w("WhatsAppNotificationListenerService", "Unable to open cached WhatsApp group intent", e);
            }
        }
        return false;
    }

    /**
     * Open only a recent, exactly named private conversation from regular WhatsApp Messenger (com.whatsapp).
     * Group intents, WhatsApp Business, and fuzzy/partial title matches are deliberately rejected.
     */
    public static boolean openWhatsAppPrivateConversation(android.content.Context context, String targetTitle) {
        if (TextUtils.isEmpty(targetTitle)) return false;
        for (ChatIntentHolder holder : CHAT_INTENTS.values()) {
            if (holder == null || holder.contentIntent == null) continue;
            if (!matchesPrivateHolder(
                    holder.packageName,
                    holder.isGroup,
                    holder.timestamp,
                    holder.title,
                    holder.senderName,
                    holder.senderPhone,
                    holder.senderIdentityKey,
                    holder.senderUri,
                    "",
                    targetTitle,
                    "",
                    "")) {
                continue;
            }
            try {
                holder.contentIntent.send();
                return true;
            } catch (Exception e) {
                android.util.Log.w("WhatsAppNotificationListenerService", "Unable to open exact private WhatsApp conversation", e);
            }
        }
        return false;
    }

    public static boolean sendQuickReply(android.content.Context context, String targetGroupOrPhone, String replyText) {
        if (TextUtils.isEmpty(targetGroupOrPhone) || TextUtils.isEmpty(replyText)) return false;
        return sendPrivateNotificationReply(context, targetGroupOrPhone, replyText);
    }

    public static boolean hasPrivateNotificationChatIntent(
            android.content.Context context,
            String targetPhone,
            String targetName,
            String targetSenderKey,
            String targetSenderUri) {
        for (ChatIntentHolder holder : CHAT_INTENTS.values()) {
            if (holder == null || holder.contentIntent == null) continue;
            if (matchesPrivateHolder(
                    holder.packageName,
                    holder.isGroup,
                    holder.timestamp,
                    holder.title,
                    holder.senderName,
                    holder.senderPhone,
                    holder.senderIdentityKey,
                    holder.senderUri,
                    targetPhone,
                    targetName,
                    targetSenderKey,
                    targetSenderUri)) {
                return true;
            }
        }
        return false;
    }

    public static boolean hasPrivateNotificationReplyAction(android.content.Context context, String targetPhone, String targetName) {
        return hasPrivateNotificationReplyAction(context, targetPhone, targetName, "", "");
    }

    public static boolean hasPrivateNotificationReplyAction(
            android.content.Context context,
            String targetPhone,
            String targetName,
            String targetSenderKey,
            String targetSenderUri) {
        for (ReplyActionHolder holder : REPLY_ACTIONS.values()) {
            if (holder == null || holder.pendingIntent == null
                    || holder.remoteInputs == null || holder.remoteInputs.length == 0) continue;
            if (matchesPrivateHolder(
                    holder.packageName,
                    holder.isGroup,
                    holder.timestamp,
                    holder.title,
                    holder.senderName,
                    holder.senderPhone,
                    holder.senderIdentityKey,
                    holder.senderUri,
                    targetPhone,
                    targetName,
                    targetSenderKey,
                    targetSenderUri)) {
                return true;
            }
        }
        return false;
    }

    public static boolean sendPrivateNotificationReply(
            android.content.Context context,
            String targetPhone,
            String targetName,
            String replyText) {
        return sendPrivateNotificationReply(context, targetPhone, targetName, "", "", replyText);
    }

    public static boolean sendPrivateNotificationReply(
            android.content.Context context,
            String targetPhone,
            String targetName,
            String targetSenderKey,
            String targetSenderUri,
            String replyText) {
        if (TextUtils.isEmpty(replyText)) return false;
        ReplyActionHolder bestHolder = null;
        for (ReplyActionHolder holder : REPLY_ACTIONS.values()) {
            if (holder == null || holder.pendingIntent == null
                    || holder.remoteInputs == null || holder.remoteInputs.length == 0) continue;
            if (!matchesPrivateHolder(
                    holder.packageName,
                    holder.isGroup,
                    holder.timestamp,
                    holder.title,
                    holder.senderName,
                    holder.senderPhone,
                    holder.senderIdentityKey,
                    holder.senderUri,
                    targetPhone,
                    targetName,
                    targetSenderKey,
                    targetSenderUri)) {
                continue;
            }
            if (bestHolder == null || holder.timestamp > bestHolder.timestamp) {
                bestHolder = holder;
            }
        }
        return bestHolder != null && executeReply(context, bestHolder, replyText);
    }

    /**
     * Try to reply to a specifically identified private-chat notification in regular WhatsApp (com.whatsapp)
     * without bringing WhatsApp to the foreground. Never falls back to an unrelated chat.
     */
    public static boolean sendPrivateNotificationReply(android.content.Context context, String target, String replyText) {
        if (TextUtils.isEmpty(target) || TextUtils.isEmpty(replyText)) return false;
        String strippedLetters = target.replaceAll("[\\d\\s+\\-()]", "");
        String digits = target.replaceAll("\\D", "");
        String phoneTarget = (digits.length() >= 8 && digits.length() <= 15 && strippedLetters.isEmpty()) ? digits : "";
        String nameTarget = TextUtils.isEmpty(phoneTarget) ? target : "";
        return sendPrivateNotificationReply(context, phoneTarget, nameTarget, "", "", replyText);
    }

    /**
     * Submit a reply only through a recent RemoteInput action belonging to the
     * exact requested WhatsApp group. This does not launch WhatsApp.
     *
     * Note: Android/WhatsApp expose reply actions only for some notifications.
     * A successful PendingIntent send means the action was submitted, not that
     * WhatsApp delivered or the group received the message.
     */
    public static boolean sendGroupNotificationReply(android.content.Context context, String targetGroup, String message) {
        if (TextUtils.isEmpty(targetGroup) || TextUtils.isEmpty(message)) return false;
        String wanted = targetGroup.toLowerCase(java.util.Locale.ROOT).replaceAll("\\s+", " ").trim();
        long now = System.currentTimeMillis();
        for (java.util.Map.Entry<String, ReplyActionHolder> entry : REPLY_ACTIONS.entrySet()) {
            ReplyActionHolder holder = entry.getValue();
            if (holder == null || !holder.isGroup || holder.pendingIntent == null
                    || holder.remoteInputs == null || holder.remoteInputs.length == 0
                    || holder.timestamp <= 0L || now - holder.timestamp < 0L
                    || now - holder.timestamp > 900_000L) continue;
            String title = holder.title != null ? holder.title : entry.getKey();
            if (title == null) continue;
            String normalizedKey = title.toLowerCase(java.util.Locale.ROOT).replaceAll("\\s+", " ").trim();
            if (!normalizedKey.equals(wanted)) continue;
            if (executeReply(context, holder, message)) return true;
        }
        return false;
    }

    private static boolean executeReply(android.content.Context context, ReplyActionHolder holder, String replyText) {
        if (holder == null || holder.pendingIntent == null || holder.remoteInputs == null) return false;
        try {
            Intent intent = new Intent();
            Bundle bundle = new Bundle();
            for (android.app.RemoteInput remoteInput : holder.remoteInputs) {
                bundle.putCharSequence(remoteInput.getResultKey(), replyText);
            }
            android.app.RemoteInput.addResultsToIntent(holder.remoteInputs, intent, bundle);
            holder.pendingIntent.send(context, 0, intent);
            return true;
        } catch (Exception ignored) {
            return false;
        }
    }

    @Override
    public void onNotificationPosted(StatusBarNotification sbn) {
        if (sbn == null) return;
        String pkg = sbn.getPackageName();
        if (pkg == null) return;
        boolean isWhatsApp = PACKAGE_WHATSAPP.equals(pkg) || PACKAGE_WHATSAPP_BUSINESS.equals(pkg) || pkg.contains("whatsapp");
        if (!isWhatsApp) return;

        // Background radar monitoring: defaults to true so WhatsApp orders and closures
        // are consistently processed even when Orderi is in the background.
        android.content.SharedPreferences runtimePrefs = getSharedPreferences(BackgroundRadarService.PREFS, MODE_PRIVATE);
        if (!runtimePrefs.getBoolean(BackgroundRadarService.KEY_LICENSED, false)
                || !runtimePrefs.getBoolean(BackgroundRadarService.KEY_ENABLED, false)) {
            return;
        }

        Notification n = sbn.getNotification();
        if (n == null) return;
        Bundle extras = n.extras;
        if (extras == null) return;

        String title = safe(extras.getCharSequence(Notification.EXTRA_TITLE));
        String text = safe(extras.getCharSequence(Notification.EXTRA_TEXT));
        String bigText = safe(extras.getCharSequence(Notification.EXTRA_BIG_TEXT));
        String subText = safe(extras.getCharSequence(Notification.EXTRA_SUB_TEXT));
        
        CharSequence convTitleCs = extras.getCharSequence("android.conversationTitle");
        if (convTitleCs == null) convTitleCs = extras.getCharSequence(Notification.EXTRA_CONVERSATION_TITLE);
        String conversationTitle = safe(convTitleCs);

        CharSequence summaryCs = extras.getCharSequence(Notification.EXTRA_SUMMARY_TEXT);
        String summaryText = safe(summaryCs);

        boolean isExplicitGroupFlag = extras.getBoolean("android.isGroupConversation", false)
                || extras.getBoolean(Notification.EXTRA_IS_GROUP_CONVERSATION, false);

        String category = n.category == null ? "" : n.category;

        // Robust group-name extraction across WhatsApp/Android notification layouts.
        // Prefer explicit MessagingStyle conversation metadata; then inspect title/text
        // formats without assuming every group name contains a keyword such as "توصيل".
        String detectedGroupName = "";
        // Do not assume a group notification's title is the message sender.
        // A group with no exposed sender must remain unidentified, not be matched to its owner.
        String detectedSenderName = "";
        String detectedSenderPhone = "";
        String detectedSenderIdentityKey = "";
        String detectedSenderUri = "";
        long detectedMessageTimestamp = sbn.getPostTime();
        String shortcutId = Build.VERSION.SDK_INT >= 29 ? safe(n.getShortcutId()) : "";
        boolean detectedSticker = false;
        String combinedVisibleText = !TextUtils.isEmpty(bigText) ? bigText : text;
        if (TextUtils.isEmpty(combinedVisibleText)) combinedVisibleText = subText;

        if (!TextUtils.isEmpty(conversationTitle)) {
            detectedGroupName = conversationTitle.trim();
        } else if (isExplicitGroupFlag && !TextUtils.isEmpty(title)) {
            detectedGroupName = title.trim();
        } else if (!TextUtils.isEmpty(title) && title.contains(" @ ")) {
            String[] parts = title.split(" @ ", 2);
            if (parts.length == 2) {
                detectedSenderName = parts[0].trim();
                detectedGroupName = parts[1].trim();
            }
        }

        // Some WhatsApp versions put "sender: message" in text and the chat/group
        // title in title. Other versions put "group: sender: message" in the text.
        if (TextUtils.isEmpty(detectedGroupName) && !TextUtils.isEmpty(title)
                && !TextUtils.isEmpty(combinedVisibleText)) {
            int colonIdx = combinedVisibleText.indexOf(':');
            if (colonIdx > 0 && colonIdx < 70) {
                String prefix = combinedVisibleText.substring(0, colonIdx).trim();
                String normalizedPrefix = prefix.toLowerCase(java.util.Locale.ROOT);
                String normalizedTitle = title.trim().toLowerCase(java.util.Locale.ROOT);
                boolean prefixIsTitle = normalizedPrefix.equals(normalizedTitle);
                boolean looksLikeGenericSummary = normalizedPrefix.matches("\\d+\\s+.*")
                        || normalizedPrefix.contains("رسالة") || normalizedPrefix.contains("messages");
                int secondColon = combinedVisibleText.indexOf(':', colonIdx + 1);
                if (!prefixIsTitle && !looksLikeGenericSummary && secondColon > colonIdx) {
                    // Layout: "Group: Sender: message" (title may be the sender).
                    detectedGroupName = prefix;
                    if (secondColon > colonIdx + 1) {
                        detectedSenderName = combinedVisibleText.substring(colonIdx + 1, secondColon).trim();
                    }
                } else if (!prefixIsTitle && !looksLikeGenericSummary) {
                    // Layout: title="Group name", text="Sender: message".
                    // Keep the title as the group, and preserve the sender from the text.
                    detectedGroupName = title.trim();
                    detectedSenderName = prefix;
                } else if (prefixIsTitle) {
                    detectedSenderName = prefix;
                }
            }
        }

        // Inspect subText which frequently holds the WhatsApp group title on newer Android builds
        if (TextUtils.isEmpty(detectedGroupName) && !TextUtils.isEmpty(subText)) {
            String normSub = subText.trim();
            if (!normSub.equals(title) && !normSub.matches("\\d+\\s+.*") && !normSub.contains("رسائل") && !normSub.contains("messages")) {
                detectedGroupName = normSub;
            }
        }

        // Colon layout in title: "Group Name: Sender Name"
        if (TextUtils.isEmpty(detectedGroupName) && !TextUtils.isEmpty(title) && title.contains(":")) {
            int tColon = title.indexOf(':');
            if (tColon > 1 && tColon < title.length() - 1) {
                detectedGroupName = title.substring(0, tColon).trim();
                detectedSenderName = title.substring(tColon + 1).trim();
            }
        }

        if (TextUtils.isEmpty(detectedGroupName) && !TextUtils.isEmpty(title)) {
            String lowerTitle = title.toLowerCase(java.util.Locale.ROOT);
            if (lowerTitle.contains("قروب") || lowerTitle.contains("جروب") || lowerTitle.contains("مجموعة") || lowerTitle.contains("مجموعه")
                || lowerTitle.contains("مندوب") || lowerTitle.contains("مناديب") || lowerTitle.contains("توصيل") || lowerTitle.contains("كباتن") || lowerTitle.contains("كابتن")
                || lowerTitle.contains("طلبات") || lowerTitle.contains("طلب") || lowerTitle.contains("بحرين") || lowerTitle.contains("مؤرشف")
                || lowerTitle.contains("أرشيف") || lowerTitle.contains("ارشيف") || lowerTitle.contains("archive")
                || lowerTitle.contains("سوق") || lowerTitle.contains("تجار") || lowerTitle.contains("متجر") || lowerTitle.contains("مشاوير")
                || lowerTitle.contains("شبكة") || lowerTitle.contains("شبكه") || lowerTitle.contains("حراج") || lowerTitle.contains("اعلانات") || lowerTitle.contains("إعلانات")
                || lowerTitle.contains("بزنس") || lowerTitle.contains("منتجة") || lowerTitle.contains("أوردرات") || lowerTitle.contains("اوردرات")
                || lowerTitle.contains("المنامة") || lowerTitle.contains("المحرق") || lowerTitle.contains("الرفاع") || lowerTitle.contains("سترة")
                || lowerTitle.contains("حمد") || lowerTitle.contains("عيسى") || lowerTitle.contains("سار") || lowerTitle.contains("الجنبية")
                || lowerTitle.contains("البديع") || lowerTitle.contains("سند") || lowerTitle.contains("توبلي") || lowerTitle.contains("سلماباد")
                || lowerTitle.contains("الحد") || lowerTitle.contains("عراد") || lowerTitle.contains("قلالي") || lowerTitle.contains("الديه") || lowerTitle.contains("جدحفص")) {
                detectedGroupName = title.trim();
            }
        }

        if (TextUtils.isEmpty(detectedGroupName) && !TextUtils.isEmpty(summaryText)) {
            String lowerSummary = summaryText.toLowerCase(java.util.Locale.ROOT);
            if (lowerSummary.contains("قروب") || lowerSummary.contains("مجموعة") || lowerSummary.contains("مجموعه")
                || lowerSummary.contains("توصيل") || lowerSummary.contains("كباتن") || lowerSummary.contains("مناديب")
                || lowerSummary.contains("طلبات") || lowerSummary.contains("سوق")
                || lowerSummary.contains("مؤرشف") || lowerSummary.contains("archive")) {
                detectedGroupName = summaryText.trim();
            }
        }

        // Strict source discrimination: NEVER treat a chat as a group merely because
        // the text mentions delivery keywords, Bahrain areas, or prices.

        // MessagingStyle can expose the actual sender separately from the visible title.
        // Extract Person name, key (e.g. JID/LID), URI, and message timestamp strictly for this current order.
        if (!TextUtils.isEmpty(title) && Build.VERSION.SDK_INT >= 24) {
            try {
                Object messages = extras.get(Notification.EXTRA_MESSAGES);
                if (messages instanceof Parcelable[]) {
                    String latestSender = "";
                    String latestSenderPhone = "";
                    String latestSenderKey = "";
                    String latestSenderUri = "";
                    long latestMsgTime = sbn.getPostTime();
                    for (Parcelable item : (Parcelable[]) messages) {
                        if (!(item instanceof Bundle)) continue;
                        Bundle message = (Bundle) item;
                        long msgTime = message.getLong("time", 0L);
                        if (msgTime > 0L) latestMsgTime = msgTime;
                        String senderName = "";
                        String messageMimeType = safe(message.getString("dataMimeType"));
                        if (messageMimeType.toLowerCase(java.util.Locale.ROOT).contains("sticker")
                                || message.getBoolean("is_sticker", false)) {
                            detectedSticker = true;
                        }
                        if (Build.VERSION.SDK_INT >= 28) {
                            Parcelable senderParcelable = message.getParcelable("sender_person");
                            if (senderParcelable instanceof android.app.Person) {
                                android.app.Person person = (android.app.Person) senderParcelable;
                                senderName = safe(person.getName());
                                String key = safe(person.getKey());
                                String uri = safe(person.getUri());
                                if (!TextUtils.isEmpty(key)) latestSenderKey = key.trim();
                                if (!TextUtils.isEmpty(uri)) latestSenderUri = uri.trim();
                                if (!TextUtils.isEmpty(key) && key.contains("@s.whatsapp.net")) {
                                    String digits = key.substring(0, key.indexOf('@')).replaceAll("\\D", "");
                                    if (digits.length() >= 8 && digits.length() <= 15) {
                                        latestSenderPhone = digits;
                                    }
                                }
                                if (TextUtils.isEmpty(latestSenderPhone) && !TextUtils.isEmpty(uri) && uri.startsWith("tel:")) {
                                    latestSenderPhone = uri.substring(4).replaceAll("\\D", "");
                                }
                            }
                        }
                        if (TextUtils.isEmpty(senderName)) {
                            senderName = safe(message.getCharSequence("sender"));
                        }
                        if (!TextUtils.isEmpty(senderName)) latestSender = senderName.trim();
                    }
                    if (!TextUtils.isEmpty(latestSender)
                            && !latestSender.equalsIgnoreCase(title.trim())) {
                        // Keep an explicit conversation title as the group name, but always
                        // retain the actual sender for matching short "تم"/sticker closures.
                        if (TextUtils.isEmpty(detectedGroupName)) {
                            detectedGroupName = title.trim();
                        }
                        detectedSenderName = latestSender;
                    }
                    if (!TextUtils.isEmpty(latestSenderPhone)) {
                        detectedSenderPhone = latestSenderPhone;
                    }
                    if (!TextUtils.isEmpty(latestSenderKey)) {
                        detectedSenderIdentityKey = latestSenderKey;
                    }
                    if (!TextUtils.isEmpty(latestSenderUri)) {
                        detectedSenderUri = latestSenderUri;
                    }
                    if (latestMsgTime > 0L) {
                        detectedMessageTimestamp = latestMsgTime;
                    }
                }
            } catch (Exception ignored) {}
        }

        String sbnTag = safe(sbn.getTag());
        String sbnKey = safe(sbn.getKey());
        boolean hasGroupJid = sbnTag.contains("@g.us") || sbnKey.contains("@g.us");
        boolean hasUserJid = sbnTag.contains("@s.whatsapp.net") || sbnKey.contains("@s.whatsapp.net");

        boolean looksLikeGroup;
        if (hasUserJid) {
            looksLikeGroup = false;
            if (TextUtils.isEmpty(detectedSenderPhone)) {
                String jidSource = sbnTag.contains("@s.whatsapp.net") ? sbnTag : sbnKey;
                int atIdx = jidSource.indexOf("@s.whatsapp.net");
                if (atIdx > 0) {
                    String beforeAt = jidSource.substring(0, atIdx);
                    String digits = beforeAt.replaceAll("\\D", "");
                    if (digits.length() >= 8 && digits.length() <= 15) {
                        detectedSenderPhone = digits;
                    }
                }
            }
        } else if (hasGroupJid) {
            looksLikeGroup = true;
        } else {
            // A contact display name can populate conversationTitle just like
            // a group title. Trust only Android's explicit group flag here.
            looksLikeGroup = isExplicitGroupFlag;
        }
        if (!looksLikeGroup && TextUtils.isEmpty(detectedSenderName)) {
            detectedSenderName = title;
        }

        String resolvedTitle = !TextUtils.isEmpty(detectedGroupName) ? detectedGroupName
                : (!TextUtils.isEmpty(conversationTitle) ? conversationTitle : title);
        String rawText = !TextUtils.isEmpty(bigText) ? bigText : text;
        // Do not use subText as message content: Android often places the group title there.

        // WhatsApp commonly uses Android MessagingStyle. On those devices the
        // actual message body is exposed through Notification.EXTRA_MESSAGES,
        // not EXTRA_TEXT/EXTRA_BIG_TEXT. Read all available message bundles.
        if (TextUtils.isEmpty(rawText)) {
            try {
                Object messages = extras.get(Notification.EXTRA_MESSAGES);
                if (messages instanceof Parcelable[]) {
                    StringBuilder builder = new StringBuilder();
                    for (Parcelable item : (Parcelable[]) messages) {
                        if (!(item instanceof Bundle)) continue;
                        Bundle message = (Bundle) item;
                        CharSequence body = message.getCharSequence("text");
                        if (body != null && body.length() > 0) {
                            if (builder.length() > 0) builder.append("\n");
                            builder.append(body);
                        }
                    }
                    rawText = builder.toString();
                }
            } catch (Exception ignored) {}
        }
        // Only explicit WhatsApp sticker metadata is promoted to a closure signal.
        // Generic images/media are never treated as proof that an order was taken.
        if (TextUtils.isEmpty(rawText) && detectedSticker) rawText = "[sticker]";
        // Never substitute the conversation title for a missing message body.
        if (TextUtils.isEmpty(rawText)) return;

        JSONObject event = new JSONObject();
        try {
            // Stable identity: the same Android notification update can be delivered more than once.
            String stableIdentity = pkg + "|" + safe(sbn.getKey()) + "|" + rawText + "|" + sbn.getPostTime();
            String stableId = UUID.nameUUIDFromBytes(stableIdentity.getBytes(java.nio.charset.StandardCharsets.UTF_8)).toString();
            event.put("schemaVersion", 1);
            event.put("id", stableId);
            event.put("messageId", stableId);
            event.put("source", "whatsapp_notification");
            event.put("sourcePackage", pkg);
            event.put("packageName", pkg);
            event.put("chatId", safe(sbn.getKey()));
            event.put("sourceMessageId", safe(sbn.getKey()) + ":" + sbn.getPostTime());
            event.put("contentHash", java.util.UUID.nameUUIDFromBytes(rawText.getBytes(java.nio.charset.StandardCharsets.UTF_8)).toString());
            event.put("title", resolvedTitle);
            event.put("groupName", detectedGroupName);
            event.put("senderName", detectedSenderName);
            event.put("senderPhone", detectedSenderPhone);
            event.put("senderIdentityKey", detectedSenderIdentityKey);
            event.put("senderUri", detectedSenderUri);
            event.put("sourceMessageTimestamp", detectedMessageTimestamp);
            event.put("sourceNotificationKey", sbnKey);
            event.put("shortcutId", shortcutId);
            event.put("text", text);
            event.put("bigText", bigText);
            event.put("subText", subText);
            event.put("summaryText", summaryText);
            event.put("rawText", rawText);
            event.put("receivedAt", sbn.getPostTime());
            event.put("key", sbn.getKey());
            event.put("conversationTitle", conversationTitle);
            event.put("category", category);
            event.put("isGroup", looksLikeGroup);
            event.put("isDirectPrivate", hasUserJid || (!looksLikeGroup && TextUtils.isEmpty(detectedGroupName) && TextUtils.isEmpty(conversationTitle)));
            event.put("isSticker", detectedSticker);
            event.put("tag", sbnTag);
            event.put("chatJid", hasGroupJid ? "@g.us" : (hasUserJid ? "@s.whatsapp.net" : ""));
            event.put("isExplicitGroup", isExplicitGroupFlag);
            event.put("hasConversationTitle", !TextUtils.isEmpty(conversationTitle));

            // Cache WhatsApp direct reply action from notification if present (n.actions + WearableExtender)
            String holderCacheKey = pkg + "|" + (!TextUtils.isEmpty(sbnKey) ? sbnKey : resolvedTitle);
            java.util.List<Notification.Action> candidateActions = new java.util.ArrayList<>();
            if (n.actions != null) {
                for (Notification.Action a : n.actions) {
                    if (a != null) candidateActions.add(a);
                }
            }
            try {
                Notification.WearableExtender wearableExtender = new Notification.WearableExtender(n);
                if (wearableExtender.getActions() != null) {
                    candidateActions.addAll(wearableExtender.getActions());
                }
            } catch (Exception ignored) {}

            for (Notification.Action action : candidateActions) {
                if (action == null || action.actionIntent == null) continue;

                // Reply action (Note: group reply actions stay marked isGroup=true and are NEVER used for private outreach)
                if (action.getRemoteInputs() != null && action.getRemoteInputs().length > 0) {
                    ReplyActionHolder holder = new ReplyActionHolder();
                    holder.pendingIntent = action.actionIntent;
                    holder.remoteInputs = action.getRemoteInputs();
                    holder.timestamp = sbn.getPostTime();
                    holder.isGroup = looksLikeGroup;
                    holder.packageName = pkg;
                    holder.title = resolvedTitle;
                    holder.senderName = detectedSenderName;
                    holder.senderPhone = detectedSenderPhone;
                    holder.senderIdentityKey = detectedSenderIdentityKey;
                    holder.senderUri = detectedSenderUri;
                    holder.shortcutId = shortcutId;
                    REPLY_ACTIONS.put(holderCacheKey, holder);
                } else {
                    // Mark as read action (تمييز كمقروء)
                    CharSequence aTitle = action.title;
                    String aTitleStr = aTitle != null ? aTitle.toString().toLowerCase() : "";
                    boolean isMarkRead = aTitleStr.contains("read") ||
                                         aTitleStr.contains("مقروء") ||
                                         aTitleStr.contains("قراءة") ||
                                         aTitleStr.contains("تمييز") ||
                                         aTitleStr.contains("تعليم") ||
                                         aTitleStr.contains("mark");
                    if (isMarkRead) {
                        MarkAsReadHolder readHolder = new MarkAsReadHolder();
                        readHolder.pendingIntent = action.actionIntent;
                        readHolder.key = sbn.getKey();
                        readHolder.timestamp = sbn.getPostTime();
                        readHolder.title = resolvedTitle;
                        readHolder.isGroup = looksLikeGroup;
                        if (!TextUtils.isEmpty(resolvedTitle)) MARK_AS_READ_ACTIONS.put(resolvedTitle, readHolder);
                        if (!TextUtils.isEmpty(title)) MARK_AS_READ_ACTIONS.put(title, readHolder);
                        if (!TextUtils.isEmpty(conversationTitle)) MARK_AS_READ_ACTIONS.put(conversationTitle, readHolder);
                        MARK_AS_READ_ACTIONS.put(sbn.getKey(), readHolder);
                    }
                }
            }

            // Cache WhatsApp chat launch Intent for direct private outreach
            if (n.contentIntent != null) {
                ChatIntentHolder intentHolder = new ChatIntentHolder();
                intentHolder.contentIntent = n.contentIntent;
                intentHolder.timestamp = sbn.getPostTime();
                intentHolder.isGroup = looksLikeGroup;
                intentHolder.title = resolvedTitle;
                intentHolder.packageName = pkg;
                intentHolder.senderName = detectedSenderName;
                intentHolder.senderPhone = detectedSenderPhone;
                intentHolder.senderIdentityKey = detectedSenderIdentityKey;
                intentHolder.senderUri = detectedSenderUri;
                intentHolder.shortcutId = shortcutId;
                CHAT_INTENTS.put(holderCacheKey, intentHolder);
            }

            // Persist before broadcasting. If the WebView is suspended or closed, startup can
            // resume the same event from the queue without losing it.
            if (appendEvent(event)) {
                Intent broadcast = new Intent(ACTION_EVENT);
                broadcast.setPackage(getPackageName());
                broadcast.putExtra("event", event.toString());
                sendBroadcast(broadcast);

                // When Orderi's Activity/WebView is closed, fire a native WhatsApp-style
                // heads-up notification directly from this background service so incoming
                // orders pop up immediately just like WhatsApp even while the app is closed.
                if (NotificationListenerPlugin.getInstance() == null) {
                    maybeShowOrderNotification(
                            resolvedTitle,
                            detectedGroupName,
                            detectedSenderName,
                            detectedSenderPhone,
                            rawText,
                            sbn.getPostTime(),
                            looksLikeGroup
                    );
                }
            }
        } catch (Exception ignored) {
        }
    }

    private void maybeShowOrderNotification(
            String title,
            String groupName,
            String senderName,
            String senderPhone,
            String rawText,
            long postTime,
            boolean isGroup
    ) {
        String normalized = safe(rawText).toLowerCase()
                .replace('إ', 'ا').replace('أ', 'ا').replace('آ', 'ا')
                .replaceAll("\\s+", " ").trim();

        // Avoid turning every WhatsApp chat message into an Orderi alert.
        boolean looksLikeOrder =
                (normalized.contains("توصيل") || normalized.contains("طلب") ||
                 normalized.contains("استلام") || normalized.contains("بيك اب") ||
                 normalized.contains("مشوار") || normalized.contains("توصيلة") ||
                 normalized.contains("نقل") || normalized.contains("ركاب") ||
                 normalized.contains("pickup") || normalized.contains("delivery"))
                && (normalized.contains("من ") || normalized.contains("الى") ||
                    normalized.contains("إلى") || normalized.contains("لـ") ||
                    normalized.contains("لل") || normalized.contains("مطار") ||
                    normalized.contains("سلمانية") || normalized.contains("جسر") ||
                    normalized.matches(".*\\d+(?:\\.\\d+)?\\s*(?:د\\.ب|دب|دينار|bd|bhd).*"));

        if (!looksLikeOrder) return;

        SharedPreferences filterPrefs = getSharedPreferences("orderi_filter_settings", MODE_PRIVATE);
        boolean notificationsEnabled = filterPrefs.getBoolean("notifications_enabled", true);
        if (!notificationsEnabled) return; // تم إيقاف الإشعارات في الإعدادات

        // استبعاد إعلانات المستخدم الشخصية إذا كان الخيار مفعلاً
        boolean excludeOwnAds = filterPrefs.getBoolean("exclude_my_own_ads", true);
        String ownPhoneDigits = safe(filterPrefs.getString("own_phone", "")).replaceAll("\\D", "");
        if (excludeOwnAds && ownPhoneDigits.length() >= 8) {
            String ownShort = ownPhoneDigits.length() > 8
                    ? ownPhoneDigits.substring(ownPhoneDigits.length() - 8)
                    : ownPhoneDigits;
            String senderDigits = safe(senderPhone).replaceAll("\\D", "");
            String textDigits = normalized.replaceAll("\\D", "");
            if (senderDigits.endsWith(ownShort) || textDigits.contains(ownShort)) {
                return;
            }
        }

        // احترام فلتر القروبات المحددة إذا كان وضع القروبات المحددة مفعلاً
        boolean allJoinedGroupsMode = filterPrefs.getBoolean("all_joined_groups_mode", true);
        if (isGroup && !allJoinedGroupsMode) {
            String selectedJson = filterPrefs.getString("selected_groups", "[]");
            try {
                org.json.JSONArray selected = new org.json.JSONArray(selectedJson);
                if (selected.length() > 0) {
                    String candidateGroup = (!TextUtils.isEmpty(groupName) ? groupName : safe(title))
                            .toLowerCase(java.util.Locale.ROOT).trim();
                    boolean matchedGroup = false;
                    for (int i = 0; i < selected.length(); i++) {
                        String g = safe(selected.optString(i, "")).toLowerCase(java.util.Locale.ROOT).trim();
                        if (!g.isEmpty() && (candidateGroup.equals(g) || candidateGroup.contains(g) || g.contains(candidateGroup))) {
                            matchedGroup = true;
                            break;
                        }
                    }
                    if (!matchedGroup) return;
                }
            } catch (Exception ignored) {}
        }

        // فحص حظر نقل الركاب حسب إعدادات الفلتر
        boolean blockPassenger = filterPrefs.getBoolean("block_passenger", true);
        boolean isPassengerBlocked = normalized.contains("شخص") || normalized.contains("اشخاص") ||
                normalized.contains("أشخاص") || normalized.contains("راكب") ||
                normalized.contains("ركاب") || normalized.contains("توصيل بنات") ||
                normalized.contains("توصيل طالب") || normalized.contains("توصيل طالبة") ||
                normalized.contains("توصيل موظف") || normalized.contains("مشوار ركاب");

        if (blockPassenger && isPassengerBlocked) {
            return; // حجب إشعار نقل الركاب لأن السائق مفعّل حظر الركاب في الإعدادات
        }

        // Check if ignore_non_matching is active in native SharedPreferences
        boolean ignoreNonMatching = filterPrefs.getBoolean("ignore_non_matching", false);
        float minPrice = filterPrefs.getFloat("min_price", 0.0f);

        if (ignoreNonMatching && minPrice > 0) {
            java.util.regex.Matcher priceMatcher = java.util.regex.Pattern.compile("(\\d+(?:\\.\\d+)?)\\s*(?:د\\.ب|دب|دينار|bd|bhd)").matcher(normalized);
            if (priceMatcher.find()) {
                try {
                    float parsedPrice = Float.parseFloat(priceMatcher.group(1));
                    if (parsedPrice < minPrice) {
                        return; // حجب الطلب غير المطابق في السعر في الخلفية
                    }
                } catch (Exception ignored) {}
            }
        }

        // Check distance against coverage radius if driver location is set
        if (ignoreNonMatching) {
            float coverageKm = filterPrefs.getFloat("coverage_km", 10.0f);
            float driverLat = filterPrefs.getFloat("driver_lat", 0.0f);
            float driverLon = filterPrefs.getFloat("driver_lon", 0.0f);

            if (driverLat != 0.0f && driverLon != 0.0f) {
                Double targetLat = null;
                Double targetLon = null;

                if (normalized.contains("مودا") || normalized.contains("مودامول") || normalized.contains("شيراتون")) {
                    targetLat = 26.2370; targetLon = 50.5820; // مودا مول / المنامة
                } else if (normalized.contains("سيف") || normalized.contains("السيف")) {
                    targetLat = 26.2410; targetLon = 50.5360; // مجمع السيف
                } else if (normalized.contains("سيتي سنتر") || normalized.contains("ستي سنتر")) {
                    targetLat = 26.2345; targetLon = 50.5510; // سيتي سنتر
                } else if (normalized.contains("افنيوز") || normalized.contains("الأفنيوز")) {
                    targetLat = 26.2425; targetLon = 50.5780; // الأفنيوز
                } else if (normalized.contains("مراسي") || normalized.contains("ديار المحرق")) {
                    targetLat = 26.2940; targetLon = 50.6410; // مراسي جاليريا
                } else if (normalized.contains("انماء") || normalized.contains("الإنماء")) {
                    targetLat = 26.1260; targetLon = 50.5740; // مجمع الإنماء
                } else if (normalized.contains("رملي") || normalized.contains("الرملي")) {
                    targetLat = 26.1710; targetLon = 50.5400; // مجمع الرملي
                } else if (normalized.contains("دلمونيا")) {
                    targetLat = 26.2910; targetLon = 50.6650; // مجمع دلمونيا
                } else if (normalized.contains("ليوان") || normalized.contains("الليوان")) {
                    targetLat = 26.1680; targetLon = 50.4850; // مجمع الليوان
                } else if (normalized.contains("سلمانية") || normalized.contains("السلمانية")) {
                    targetLat = 26.2120; targetLon = 50.5840; // مستشفى السلمانية
                } else if (normalized.contains("مطار")) {
                    targetLat = 26.2708; targetLon = 50.6332; // مطار البحرين
                } else if (normalized.contains("جسر") || normalized.contains("كوزواي")) {
                    targetLat = 26.1770; targetLon = 50.4610; // جسر الملك فهد
                } else if (normalized.contains("مطار")) {
                    targetLat = 26.2708; targetLon = 50.6332; // مطار البحرين
                } else if (normalized.contains("لوزي") || normalized.contains("اللوزي") || normalized.contains("الوزي")) {
                    targetLat = 26.1550; targetLon = 50.4900; // اللوزي
                } else if (normalized.contains("بو قوة") || normalized.contains("ابو قوة") || normalized.contains("أبو قوة")) {
                    targetLat = 26.2139; targetLon = 50.5186; // أبو قوة
                } else if (normalized.contains("بو كوارة") || normalized.contains("بوكوارة") || normalized.contains("ابو كوارة") || normalized.contains("أبو كوارة")) {
                    targetLat = 26.1360; targetLon = 50.5600; // بو كوارة
                } else if (normalized.contains("منامه") || normalized.contains("المنامة")) {
                    targetLat = 26.2235; targetLon = 50.5876;
                } else if (normalized.contains("محرق") || normalized.contains("المحرق")) {
                    targetLat = 26.2572; targetLon = 50.6119;
                } else if (normalized.contains("رفاع") || normalized.contains("الرفاع")) {
                    targetLat = 26.1300; targetLon = 50.5550;
                } else if (normalized.contains("حمد") || normalized.contains("مدينة حمد")) {
                    targetLat = 26.1150; targetLon = 50.5069;
                } else if (normalized.contains("عيسى") || normalized.contains("مدينة عيسى")) {
                    targetLat = 26.1736; targetLon = 50.5478;
                } else if (normalized.contains("ستره") || normalized.contains("سترة")) {
                    targetLat = 26.1547; targetLon = 50.6206;
                } else if (normalized.contains("سار")) {
                    targetLat = 26.2050; targetLon = 50.5100;
                }

                if (targetLat != null && targetLon != null) {
                    double dLat = Math.toRadians(targetLat - driverLat);
                    double dLon = Math.toRadians(targetLon - driverLon);
                    double a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
                            Math.cos(Math.toRadians(driverLat)) * Math.cos(Math.toRadians(targetLat)) *
                            Math.sin(dLon / 2) * Math.sin(dLon / 2);
                    double c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
                    double distKm = 6371.0 * c;

                    if (distKm > coverageKm) {
                        return; // حجب الطلب خارج نطاق التغطية في الخلفية
                    }
                }
            }
        }

        String fingerprint = normalized
                .replaceAll("(?:\\+?973|00973)?\\s*[36]\\d{7}", "")
                .replaceAll("\\d{1,2}[:.]\\d{2}", "")
                .trim();

        SharedPreferences dedup = getSharedPreferences(DEDUP_PREFS, MODE_PRIVATE);
        String previous = dedup.getString("last_" + fingerprint.hashCode(), "");
        long previousAt = 0L;
        try { previousAt = Long.parseLong(previous); } catch (Exception ignored) {}
        if (postTime - previousAt >= 0 && postTime - previousAt < NATIVE_DEDUP_TTL_MS) return;
        dedup.edit().putString("last_" + fingerprint.hashCode(), String.valueOf(postTime)).apply();

        // 1. Identify Areas
        String fromArea = "البحرين";
        String toArea = "البحرين";
        if (normalized.contains("سيف")) fromArea = "السيف";
        else if (normalized.contains("مطار")) fromArea = "مطار البحرين";
        else if (normalized.contains("لوزي") || normalized.contains("اللوزي") || normalized.contains("الوزي")) fromArea = "اللوزي";
        else if (normalized.contains("بو قوة") || normalized.contains("ابو قوة") || normalized.contains("أبو قوة")) fromArea = "أبو قوة";
        else if (normalized.contains("بو كوارة") || normalized.contains("بوكوارة") || normalized.contains("ابو كوارة")) fromArea = "بو كوارة";
        else if (normalized.contains("منامه")) fromArea = "المنامة";
        else if (normalized.contains("محرق")) fromArea = "المحرق";
        else if (normalized.contains("عدلية") || normalized.contains("عدليه")) fromArea = "العدلية";
        else if (normalized.contains("رفاع")) fromArea = "الرفاع";
        else if (normalized.contains("ستره")) fromArea = "سترة";
        else if (normalized.contains("عيسى")) fromArea = "مدينة عيسى";
        else if (normalized.contains("حمد")) fromArea = "مدينة حمد";
        else if (normalized.contains("سار")) fromArea = "سار";

        if (normalized.contains("الى مطار") || normalized.contains("إلى المطار") || normalized.contains("للمطار") || normalized.contains("مشوار مطار")) toArea = "مطار البحرين";
        else if (normalized.contains("الى لوزي") || normalized.contains("إلى اللوزي") || normalized.contains("للوزي")) toArea = "اللوزي";
        else if (normalized.contains("الى بو قوة") || normalized.contains("إلى أبو قوة") || normalized.contains("لأبو قوة")) toArea = "أبو قوة";
        else if (normalized.contains("الى بو كوارة") || normalized.contains("إلى بوكوارة")) toArea = "بو كوارة";
        else if (normalized.contains("الى رفاع") || normalized.contains("إلى الرفاع") || normalized.contains("للرفاع")) toArea = "الرفاع";
        else if (normalized.contains("الى محرق") || normalized.contains("إلى المحرق") || normalized.contains("للمحرق")) toArea = "المحرق";
        else if (normalized.contains("الى منامه") || normalized.contains("إلى المنامة") || normalized.contains("للمنامة")) toArea = "المنامة";
        else if (normalized.contains("الى سار") || normalized.contains("إلى سار") || normalized.contains("لسار")) toArea = "سار";
        else if (normalized.contains("الى حمد") || normalized.contains("إلى مدينة حمد")) toArea = "مدينة حمد";
        else if (normalized.contains("الى عيسى") || normalized.contains("إلى مدينة عيسى")) toArea = "مدينة عيسى";
        else if (normalized.contains("الى عدلية") || normalized.contains("إلى العدلية")) toArea = "العدلية";

        // 2. Identify Passenger Status & Count
        boolean isPassenger = normalized.contains("أشخاص") || normalized.contains("اشخاص") || 
                              normalized.contains("ركاب") || normalized.contains("مشوار خاص") || 
                              normalized.contains("توصيل شخص");
        int passengerCount = 0;
        java.util.regex.Matcher pCountMatcher = java.util.regex.Pattern.compile("(\\d+)\\s*(?:أشخاص|اشخاص|ركاب|أفراد|ناس)").matcher(normalized);
        if (pCountMatcher.find()) {
            try { passengerCount = Integer.parseInt(pCountMatcher.group(1)); } catch (Exception ignored) {}
        }

        // 3. Identify Price
        String priceDisplay = "";
        float priceVal = 0.0f;
        java.util.regex.Matcher priceMatcher = java.util.regex.Pattern.compile("(\\d+(?:\\.\\d+)?)\\s*(?:د\\.ب|دب|دينار|bd|bhd)").matcher(normalized);
        if (priceMatcher.find()) {
            try {
                priceVal = Float.parseFloat(priceMatcher.group(1));
                if (priceVal > 0) priceDisplay = (priceVal == Math.floor(priceVal) ? String.valueOf((int) priceVal) : String.valueOf(priceVal)) + " دينار";
            } catch (Exception ignored) {}
        }

        String orderId = "ord-notif-" + Math.abs(fingerprint.hashCode());
        String resolvedGroup = !TextUtils.isEmpty(groupName) ? groupName : (isGroup ? safe(title) : "");
        String resolvedSender = !TextUtils.isEmpty(senderName) ? senderName : (!isGroup ? safe(title) : "");

        WhatsAppStyleOrderNotifier.showOrderHeadsUp(
                this,
                orderId,
                fromArea,
                toArea,
                priceVal,
                priceDisplay,
                rawText,
                resolvedGroup,
                resolvedSender,
                safe(senderPhone),
                isGroup,
                isPassenger,
                passengerCount,
                postTime
        );
    }

    private void createOrderChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (manager == null) return;
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID, "Orderi - طلبات التوصيل", NotificationManager.IMPORTANCE_HIGH);
        channel.setDescription("تنبيهات طلبات التوصيل من واتساب");
        channel.enableVibration(true);
        channel.setLightColor(Color.GREEN);
        channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        manager.createNotificationChannel(channel);
    }

    private boolean appendEvent(JSONObject event) {
        if (event == null) return false;
        try {
            // The listener writes through the same durable store used by the
            // Orderi WhatsApp client bridge and the existing Capacitor queue API.
            com.orderi.whatsapp.OrderiWhatsAppClient client =
                    com.orderi.whatsapp.OrderiWhatsAppClient.getInstance(getApplicationContext());
            boolean stored = client.getEventStore().enqueue(event);
            if (stored) {
                com.orderi.whatsapp.WhatsAppServiceMonitor.recordEventReceived();
            }
            return stored;
        } catch (Exception error) {
            com.orderi.whatsapp.WhatsAppServiceMonitor.recordError(
                    error.getMessage() == null ? "Could not persist WhatsApp event" : error.getMessage());
            android.util.Log.e("WhatsAppNotificationListenerService",
                    "Could not enqueue WhatsApp event in Orderi client store", error);
            return false;
        }
    }

    /** Acknowledge only events the JavaScript pipeline finished handling. */
    public static int acknowledgePendingEvents(android.content.Context context, java.util.Set<String> ids) {
        if (context == null || ids == null || ids.isEmpty()) return 0;
        synchronized (WhatsAppNotificationListenerService.class) {
            SharedPreferences prefs = context.getSharedPreferences(PREFS, MODE_PRIVATE);
            JSONArray existing;
            try { existing = new JSONArray(prefs.getString(KEY_EVENTS, "[]")); }
            catch (Exception ignored) { existing = new JSONArray(); }
            JSONArray remaining = new JSONArray();
            int removed = 0;
            for (int i = 0; i < existing.length(); i++) {
                JSONObject event = existing.optJSONObject(i);
                if (event == null) continue;
                if (ids.contains(event.optString("id", ""))) removed++;
                else remaining.put(event);
            }
            prefs.edit().putString(KEY_EVENTS, remaining.toString()).commit();
            return removed;
        }
    }

    private String safe(CharSequence value) {
        return value == null ? "" : value.toString();
    }

    /**
     * Dispatch an event discovered from archived chats or accessibility scraping directly to Orderi pipeline
     */
    public static boolean dispatchCustomWhatsAppEvent(android.content.Context context, String groupName, String senderName, String rawText, boolean isGroup) {
        if (context == null || TextUtils.isEmpty(rawText)) return false;
        try {
            long receivedAt = System.currentTimeMillis();
            long dedupBucket = receivedAt / (5L * 60L * 1000L);
            String stableIdentity = "archived_scraper|" + (groupName == null ? "" : groupName) + "|" + (senderName == null ? "" : senderName)
                    + "|" + rawText.trim().replaceAll("\\s+", " ") + "|" + dedupBucket;
            String stableId = UUID.nameUUIDFromBytes(stableIdentity.getBytes(java.nio.charset.StandardCharsets.UTF_8)).toString();

            JSONObject event = new JSONObject();
            event.put("schemaVersion", 1);
            event.put("id", stableId);
            event.put("messageId", stableId);
            event.put("source", "whatsapp_archived_scraper");
            event.put("sourcePackage", PACKAGE_WHATSAPP);
            event.put("packageName", PACKAGE_WHATSAPP);
            event.put("chatId", groupName);
            event.put("sourceMessageId", stableId);
            event.put("contentHash", UUID.nameUUIDFromBytes(rawText.getBytes(java.nio.charset.StandardCharsets.UTF_8)).toString());
            event.put("title", groupName);
            event.put("groupName", groupName);
            event.put("senderName", senderName);
            event.put("text", rawText);
            event.put("bigText", rawText);
            event.put("subText", "مؤرشف 📦");
            event.put("summaryText", groupName);
            event.put("rawText", rawText);
            event.put("receivedAt", receivedAt);
            event.put("key", stableId);
            event.put("conversationTitle", groupName);
            event.put("category", "msg");
            event.put("isGroup", isGroup);

            boolean stored = com.orderi.whatsapp.OrderiWhatsAppClient.getInstance(context)
                    .getEventStore().enqueue(event);
            if (!stored) return false;
            com.orderi.whatsapp.WhatsAppServiceMonitor.recordEventReceived();

            Intent broadcast = new Intent(ACTION_EVENT);
            broadcast.setPackage(context.getPackageName());
            broadcast.putExtra("event", event.toString());
            context.sendBroadcast(broadcast);
            return true;
        } catch (Exception e) {
            android.util.Log.w("WhatsAppNotificationListenerService", "Could not dispatch custom WhatsApp event", e);
            return false;
        }
    }

    public static boolean isEnabled(android.content.Context context) {
        String flat = android.provider.Settings.Secure.getString(
                context.getContentResolver(), "enabled_notification_listeners");
        if (flat == null) return false;
        ComponentName expected = new ComponentName(context, WhatsAppNotificationListenerService.class);
        for (String item : flat.split(":")) {
            ComponentName cn = ComponentName.unflattenFromString(item);
            if (expected.equals(cn)) return true;
        }
        return false;
    }
}

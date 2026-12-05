import { registerPlugin, Capacitor } from '@capacitor/core';

export interface WhatsAppNativeEvent {
  id: string;
  schemaVersion?: number;
  messageId?: string;
  source?: string;
  sourcePackage?: string;
  chatId?: string;
  sourceMessageId?: string;
  contentHash?: string;
  packageName: string;
  title?: string;
  text?: string;
  bigText?: string;
  subText?: string;
  rawText?: string;
  receivedAt: number;
  key?: string;
  isGroup?: boolean;
  conversationTitle?: string;
  groupName?: string;
  senderName?: string;
  senderPhone?: string;
  senderIdentityKey?: string;
  senderUri?: string;
  sourceMessageTimestamp?: number;
  sourceNotificationKey?: string;
  shortcutId?: string;
  summaryText?: string;
  category?: string;
  tag?: string;
  chatJid?: string;
  isDirectPrivate?: boolean;
  hasConversationTitle?: boolean;
  isExplicitGroup?: boolean;
}

interface OrderiNotificationListenerPlugin {
  isEnabled(): Promise<{ enabled: boolean }>;
  getDiagnosticStatus?(): Promise<{
    listenerEnabled: boolean;
    serviceConnected: boolean;
    accessibilityEnabled: boolean;
    accessibilityRunning: boolean;
    batteryOptimizationIgnored: boolean;
    unreadGroupsCount: number;
    pendingEventsCount: number;
    isWhatsAppInstalled?: boolean;
    lastEventTimestamp?: number;
    totalEventsIngested?: number;
    lastError?: string | null;
  }>;
  openWhatsAppGroupConversation(options: { groupName: string }): Promise<{ success: boolean; method: string }>;
  openWhatsAppPrivateConversation(options: { phone?: string; memberName?: string }): Promise<{ success: boolean; method: string }>;
  openSettings(): Promise<void>;
  isAccessibilityEnabled(): Promise<{ enabled: boolean }>;
  openAccessibilitySettings(): Promise<void>;
  getPrivateOutreachStatus(): Promise<{
    operationId?: string;
    executionState?: string;
    status: string;
    statusLabel?: string;
    retryBlocked?: boolean;
    sentVerifiedInUi?: boolean;
    deliveryConfirmed?: boolean;
    updatedAt?: number;
  }>;
  checkPrivateOutreachCapability?(options?: {
    phone?: string;
    memberName?: string;
    senderIdentityKey?: string;
    senderUri?: string;
    groupName?: string;
  }): Promise<{
    regularWhatsAppInstalled: boolean;
    notificationListenerEnabled: boolean;
    accessibilityEnabled: boolean;
    hasPrivateNotificationReplyAction: boolean;
    privateChatResolved?: boolean;
    backgroundSendAvailable: boolean;
    reasonCode?: string;
  }>;
  reachAdvertiserPrivateChat(options: {
    operationId?: string;
    orderId?: string;
    phone?: string;
    memberName?: string;
    senderIdentityKey?: string;
    senderUri?: string;
    sourceNotificationKey?: string;
    sourceMessageId?: string;
    shortcutId?: string;
    originalMessageRef?: string;
    sourceMessageTimestamp?: number;
    groupName?: string;
    sourceMessageText?: string;
    message: string;
    autoSend?: boolean;
    backgroundOnly?: boolean;
    allowUiFallback?: boolean;
  }): Promise<{
    success: boolean;
    method: string;
    operationId?: string;
    executionState?: string;
    status?: string;
    reasonCode?: string;
    packageName?: string;
    deliveryConfirmed?: boolean;
    sentVerifiedInUi?: boolean;
    retryBlocked?: boolean;
    asyncPending?: boolean;
    statusLabel?: string;
    accessibilityRequired?: boolean;
    submitted?: boolean;
  }>;
  sendPrivateNotificationReply(options: {
    target: string;
    message: string;
  }): Promise<{ success: boolean; method: string }>;
  replyDoneToOriginalAd(options: {
    targetGroup: string;
    message?: string;
  }): Promise<{ success: boolean; method: string; targetGroup?: string; message?: string }>;
  publishToWhatsAppGroups(options: {
    groupNames: string[];
    message: string;
  }): Promise<{ success: boolean; method: string; groupCount?: number }>;
  sendQuickReply(options: {
    groupName?: string;
    phone?: string;
    message: string;
  }): Promise<{ success: boolean; method: string }>;
  /** Returns durable unacknowledged events without deleting them. */
  getPending(): Promise<{ events: WhatsAppNativeEvent[] }>;
  /** Acknowledge events only after processing succeeds or a deliberate filter decision is made. */
  acknowledgeEvents(options: { ids: string[] }): Promise<{ acknowledged: number }>;
  getClickedOrder?(): Promise<{ order?: any }>;
  showOrderNotification(options: {
    orderId: string;
    from: string;
    to: string;
    price?: number;
    priceDisplay?: string;
    rawText?: string;
    groupName?: string;
    senderName?: string;
    senderPhone?: string;
    isGroup?: boolean;
    isPassenger?: boolean;
    passengerCount?: number;
  }): Promise<void>;
  cancelOrderNotification(options: { orderId: string }): Promise<void>;
  cancelAllOrderNotifications(): Promise<void>;
  syncOrderNotifications(options: { orderIds: string[] }): Promise<void>;
  getDismissedOrderIds(): Promise<{ orderIds: string[]; allDismissed?: boolean }>;
  moveToBackground(): Promise<void>;
  updateFilterSettings?(options: {
    ignoreNonMatching: boolean;
    minPrice: number;
    coverageKm: number;
    driverLat?: number;
    driverLon?: number;
    blockPassenger?: boolean;
    notificationsEnabled?: boolean;
    allJoinedGroupsMode?: boolean;
    selectedGroups?: string[];
    excludeMyOwnAds?: boolean;
    ownPhone?: string;
    bridgeKeepAliveUrl?: string;
  }): Promise<void>;
  markAllAsRead(options?: { groupNames?: string[]; includeArchived?: boolean }): Promise<{ success: boolean; markedCount: number; archivedAutomationStarted?: boolean; accessibilityRequired?: boolean; whatsAppOpened?: boolean; archivedChatsVisited?: number }>;
  getReadAllStatus(): Promise<{ status: string; visited: number; detail?: string; updatedAt?: number }>;
  hasUnreadNotifications(): Promise<{ hasUnread: boolean; unreadCount: number }>;
  markGroupAsRead(options: { groupName: string }): Promise<{ success: boolean; markedCount: number; method: string }>;
  dryRunLocateOriginalSender?(options: {
    orderId: string;
    rawText: string;
    groupName: string;
    senderDisplayName: string;
    sourceMessageTimestamp?: number;
    sourceNotificationKey?: string;
    sourceMessageId?: string;
    shortcutId?: string;
    senderIdentityKey?: string;
    senderUri?: string;
    senderPhone?: string;
  }): Promise<{
    status: string;
    resolved: boolean;
    matchedRowIndex?: number;
    boundHeaderRowIndex?: number;
    boundSenderLabel?: string;
    recommendedInteraction?: string;
    originalMessageRef?: string;
    reason?: string;
  }>;
  addListener(
    eventName: 'whatsappNotification',
    listenerFunc: (event: WhatsAppNativeEvent) => void,
  ): Promise<{ remove: () => Promise<void> }>;
  addListener(
    eventName: 'openOrderDetail',
    listenerFunc: (event: any) => void,
  ): Promise<{ remove: () => Promise<void> }>;
  addListener(
    eventName: 'orderNotificationDismissed',
    listenerFunc: (event: { orderId?: string; allDismissed?: boolean }) => void,
  ): Promise<{ remove: () => Promise<void> }>;
  addListener(
    eventName: 'allOrderNotificationsDismissed',
    listenerFunc: () => void,
  ): Promise<{ remove: () => Promise<void> }>;
  addListener(
    eventName: 'markAllAsReadComplete',
    listenerFunc: (event: { success: boolean; markedCount: number; activeCount: number; archivedCount: number; failedCount: number; reason?: string }) => void,
  ): Promise<{ remove: () => Promise<void> }>;
}

export const OrderiNotificationListener = registerPlugin<OrderiNotificationListenerPlugin>(
  'OrderiNotificationListener'
);

export const isNativeAndroid = () => Capacitor.getPlatform() === 'android';

/** Send completion/quote reply through a recent notification action for the exact source group. */
export async function replyDoneToOriginalAd(targetGroup: string, message?: string): Promise<{ success: boolean; method: string }> {
  if (!isNativeAndroid()) return { success: false, method: 'not_native' };
  const name = targetGroup.trim();
  if (!name) return { success: false, method: 'missing_target_group' };
  try {
    return await OrderiNotificationListener.replyDoneToOriginalAd({ targetGroup: name, message: message || 'تم' });
  } catch (error: any) {
    return { success: false, method: error?.message || 'error' };
  }
}

/** Start sequential multi-group publishing through Android Accessibility. */
export async function publishToWhatsAppGroups(groupNames: string[], message: string): Promise<{ success: boolean; method: string; groupCount?: number }> {
  if (!isNativeAndroid()) return { success: false, method: 'not_native' };
  const names = Array.from(new Set(groupNames.map((name) => name.trim()).filter(Boolean)));
  if (!names.length || !message.trim()) return { success: false, method: 'missing_groups_or_message' };
  try {
    return await OrderiNotificationListener.publishToWhatsAppGroups({ groupNames: names, message });
  } catch (error: any) {
    return { success: false, method: error?.message || 'error' };
  }
}

/** Open the exact WhatsApp group using its cached Android notification intent. */
export async function openWhatsAppGroupConversation(groupName: string): Promise<{ success: boolean; method: string }> {
  if (!isNativeAndroid()) return { success: false, method: 'not_native' };
  const name = groupName.trim();
  if (!name) return { success: false, method: 'missing_group_name' };
  try {
    return await OrderiNotificationListener.openWhatsAppGroupConversation({ groupName: name });
  } catch {
    return { success: false, method: 'error' };
  }
}

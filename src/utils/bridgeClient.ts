import { getAuthToken, getCurrentUser } from './authManager';

export type WhatsAppBridgeConnectionState =
  | 'Disconnected'
  | 'Connecting'
  | 'Waiting for Pairing'
  | 'Connected'
  | 'Reconnecting'
  | 'Session Expired'
  | 'Error';

export interface BridgeSessionStatus {
  userId: string;
  state: WhatsAppBridgeConnectionState;
  phoneNumber: string | null;
  pairingMethod?: 'pairing_code' | 'qr' | null;
  pairingCode: string | null;
  qrCodeDataUrl?: string | null;
  pairingCodeExpiresAt: string | null;
  connectedJid: string | null;
  lastConnectedAt: string | null;
  lastDisconnectedAt: string | null;
  lastMessageAt: string | null;
  receivedMessagesCount: number;
  sentMessagesCount: number;
  messageIngestionActive: boolean;
  reconnectAttempts: number;
  errorMessage: string | null;
  errorCode: string | null;
  unofficialLibraryWarning: string;
}

export interface BridgeGroupMessagePayload {
  eventId: string;
  userId: string;
  messageId: string;
  groupJid: string;
  groupName: string;
  senderJid: string;
  senderPhone: string;
  senderName: string;
  rawText: string;
  messageType: 'text' | 'image' | 'sticker' | 'reply' | 'video_caption' | 'document_caption' | 'other';
  isSticker: boolean;
  isImage: boolean;
  quotedStanzaId?: string;
  quotedParticipant?: string;
  quotedText?: string;
  timestamp: number;
  receivedAtIso: string;
  isFromMe: boolean;
  isPrivateChat: false;
  ignoredForOrderExtraction: false;
}

export interface BridgePrivateReplyPayload {
  eventId: string;
  userId: string;
  messageId: string;
  senderJid: string;
  senderPhone: string;
  senderName: string;
  rawText: string;
  timestamp: number;
  receivedAtIso: string;
  isFromMe: boolean;
  isPrivateChat: true;
  ignoredForOrderExtraction: true;
}

export interface BridgeSendOutreachParams {
  orderId: string;
  operationId: string;
  targetJid?: string;
  senderPhone?: string;
  groupJid?: string;
  originalMessageId?: string;
  originalSenderName?: string;
  originalMessageText?: string;
  sourceMessageTimestamp?: number;
  message: string;
}

export interface BridgeSendOutreachResult {
  success: boolean;
  alreadySent?: boolean;
  sentMessageId?: string;
  targetJid?: string;
  errorCode?: string;
  errorMessage?: string;
  timestamp: string;
}

const STORAGE_BRIDGE_TOKEN_KEY = 'orderi_bridge_auth_token_v1';
const STORAGE_BRIDGE_TOKEN_USER_KEY = 'orderi_bridge_auth_user_v1';
const STORAGE_LAST_SEEN_TS_KEY = 'orderi_bridge_last_msg_ts_v1';
const STORAGE_SERVER_OVERRIDE_KEY = 'orderi_bridge_server_url_override';

export const DEFAULT_BRIDGE_WARNING =
  'تنبيه أمني: يعتمد WhatsApp Bridge على مكتبة Baileys غير الرسمية لمحاكاة WhatsApp Web؛ قد يؤدي الاستخدام المكثف أو تغييرات واتساب إلى تقييد الحساب أو انتهاء الجلسة تلقائياً.';

export function createInitialBridgeStatus(userId = ''): BridgeSessionStatus {
  return {
    userId,
    state: 'Disconnected',
    phoneNumber: null,
    pairingMethod: null,
    pairingCode: null,
    qrCodeDataUrl: null,
    pairingCodeExpiresAt: null,
    connectedJid: null,
    lastConnectedAt: null,
    lastDisconnectedAt: null,
    lastMessageAt: null,
    receivedMessagesCount: 0,
    sentMessagesCount: 0,
    messageIngestionActive: false,
    reconnectAttempts: 0,
    errorMessage: null,
    errorCode: null,
    unofficialLibraryWarning: DEFAULT_BRIDGE_WARNING,
  };
}

export function resolveBridgeApiOrigin(): string {
  try {
    const customOverride = localStorage.getItem(STORAGE_SERVER_OVERRIDE_KEY)?.trim();
    if (customOverride) {
      return customOverride.replace(/\/+$/, '');
    }
  } catch {}

  const envUrl = ((import.meta as any)?.env?.VITE_WHATSAPP_BRIDGE_URL || '').trim();
  if (envUrl) {
    return envUrl.replace(/\/+$/, '');
  }

  // Prefer the current Cloud Run / web hosting origin when served over HTTP(S)
  // (avoiding Capacitor's local WebView origin https://localhost or capacitor://).
  if (typeof window !== 'undefined' && window.location) {
    const { protocol, hostname, origin } = window.location;
    const isHttp = protocol === 'https:' || protocol === 'http:';
    const isCapacitorLocal =
      (window as any)?.Capacitor?.isNativePlatform?.() &&
      (hostname === 'localhost' || hostname === '127.0.0.1');
    if (isHttp && origin && !isCapacitorLocal) {
      return origin.replace(/\/+$/, '');
    }
  }

  const fallbackApiBase = ((import.meta as any)?.env?.VITE_ORDERI_API_BASE_URL || '').trim();
  if (fallbackApiBase) {
    return fallbackApiBase.replace(/\/+$/, '');
  }

  return 'https://orderi-bridge-gcmz.onrender.com';
}

export function setBridgeServerUrlOverride(url: string): void {
  try {
    const clean = (url || '').trim().replace(/\/+$/, '');
    if (!clean) {
      localStorage.removeItem(STORAGE_SERVER_OVERRIDE_KEY);
    } else {
      localStorage.setItem(STORAGE_SERVER_OVERRIDE_KEY, clean);
    }
  } catch {}
}

export function getBridgeServerUrlOverride(): string {
  try {
    return localStorage.getItem(STORAGE_SERVER_OVERRIDE_KEY) || '';
  } catch {
    return '';
  }
}

export function resolveBridgeUserId(): string {
  const user = getCurrentUser();
  if (user?.id) return String(user.id);
  return '';
}

export interface BridgeClientListeners {
  onStatus?: (status: BridgeSessionStatus) => void;
  onGroupMessage?: (msg: BridgeGroupMessagePayload) => void;
  onPrivateReply?: (msg: BridgePrivateReplyPayload) => void;
  onSessionExpired?: (reason: string) => void;
}

class OrderiBridgeClient {
  private currentStatus: BridgeSessionStatus = createInitialBridgeStatus();
  private ws: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private transitionPollTimer: ReturnType<typeof setInterval> | null = null;
  private wsHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private wsPongTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private keepAliveTimer: ReturnType<typeof setInterval> | null = null;
  private backgroundSyncTimer: ReturnType<typeof setInterval> | null = null;
  private wsReconnectAttempt = 0;
  private lastWsActivityAt = 0;
  private sessionExpiredNotified = false;
  private lifecycleListenersBound = false;
  private bridgeToken: string | null = null;
  private tokenUserId: string | null = null;
  private enabled = false;
  private readonly listeners = new Set<BridgeClientListeners>();
  private readonly processedEventIds = new Set<string>();
  private handshakePromise: Promise<string> | null = null;

  public getStatusSnapshot(): BridgeSessionStatus {
    return this.currentStatus;
  }

  public isConnected(): boolean {
    return this.enabled && this.currentStatus.state === 'Connected';
  }

  public subscribe(listener: BridgeClientListeners): () => void {
    this.listeners.add(listener);
    listener.onStatus?.(this.currentStatus);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitSessionExpiredOnce(reason: string): void {
    if (this.sessionExpiredNotified) return;
    this.sessionExpiredNotified = true;
    for (const l of this.listeners) {
      try {
        l.onSessionExpired?.(reason);
      } catch {}
    }
  }

  private emitStatus(next: BridgeSessionStatus): void {
    const prevState = this.currentStatus.state;
    this.currentStatus = next;
    if (next.state === 'Connected' || next.state === 'Waiting for Pairing') {
      this.sessionExpiredNotified = false;
    }
    if (next.state !== 'Connecting' && next.state !== 'Reconnecting') {
      this.stopTransitionPoll();
    }
    for (const l of this.listeners) {
      try {
        l.onStatus?.(next);
      } catch {}
    }
    if (next.state === 'Session Expired' && prevState !== 'Session Expired') {
      this.emitSessionExpiredOnce(next.errorMessage || 'انتهت صلاحية جلسة WhatsApp Bridge');
    }
  }

  private stopTransitionPoll(): void {
    if (this.transitionPollTimer) {
      clearInterval(this.transitionPollTimer);
      this.transitionPollTimer = null;
    }
  }

  private readonly handleVisibilityOrResume = (): void => {
    if (!this.enabled) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    void this.resumeFromWakeup();
  };

  private readonly handleNetworkOnline = (): void => {
    if (!this.enabled) return;
    void this.resumeFromWakeup();
  };

  private bindLifecycleListeners(): void {
    if (this.lifecycleListenersBound || typeof window === 'undefined') return;
    this.lifecycleListenersBound = true;
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibilityOrResume);
    }
    window.addEventListener('online', this.handleNetworkOnline);
    window.addEventListener('pageshow', this.handleVisibilityOrResume);
    window.addEventListener('focus', this.handleVisibilityOrResume);
  }

  private unbindLifecycleListeners(): void {
    if (!this.lifecycleListenersBound || typeof window === 'undefined') return;
    this.lifecycleListenersBound = false;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.handleVisibilityOrResume);
    }
    window.removeEventListener('online', this.handleNetworkOnline);
    window.removeEventListener('pageshow', this.handleVisibilityOrResume);
    window.removeEventListener('focus', this.handleVisibilityOrResume);
  }

  private startKeepAliveLoop(): void {
    this.stopKeepAliveLoop();
    if (typeof window === 'undefined') return;
    // Periodic lightweight keep-alive (90s) to keep persistent WhatsApp Bridge warm
    // even while the app runs in the background or screen is locked.
    this.keepAliveTimer = setInterval(() => {
      if (!this.enabled) return;
      void this.sendKeepAlivePing();
    }, 90 * 1000);

    // Continuous background catch-up loop (15s) so new orders AND closure/deletion
    // messages ("تم" / "انحجز") are still ingested immediately even if a mobile OS
    // throttles or briefly suspends the foreground WebSocket.
    this.backgroundSyncTimer = setInterval(() => {
      if (!this.enabled) return;
      const wsDead =
        !this.ws ||
        this.ws.readyState === WebSocket.CLOSED ||
        this.ws.readyState === WebSocket.CLOSING;
      if (wsDead) {
        void this.syncAndConnectWs();
      }
      void this.catchUpMissedMessages();
    }, 15 * 1000);
  }

  private stopKeepAliveLoop(): void {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
    if (this.backgroundSyncTimer) {
      clearInterval(this.backgroundSyncTimer);
      this.backgroundSyncTimer = null;
    }
  }

  private async sendKeepAlivePing(): Promise<void> {
    try {
      const resp = await this.authedFetch('/api/bridge/keepalive', { method: 'GET' });
      if (!resp.ok) {
        const origin = resolveBridgeApiOrigin();
        await fetch(`${origin}/api/bridge/ping`, { method: 'GET' }).catch(() => {});
      }
    } catch {
      // Silent keep-alive failure; reconnect loop handles recovery
    }
  }

  private async catchUpMissedMessages(): Promise<void> {
    const missed = await this.fetchMissedMessagesSince();
    for (const msg of missed) {
      this.handleIncomingGroupMessage(msg);
    }
  }

  public async resumeFromWakeup(): Promise<void> {
    if (!this.enabled) return;
    this.wsReconnectAttempt = 0;

    // If socket was silently killed by OS screen lock / doze, close and reopen immediately
    const wsDead =
      !this.ws ||
      this.ws.readyState === WebSocket.CLOSED ||
      this.ws.readyState === WebSocket.CLOSING ||
      (this.ws.readyState === WebSocket.OPEN && Date.now() - this.lastWsActivityAt > 45_000);

    if (wsDead) {
      this.teardownWsOnly();
      await this.syncAndConnectWs();
    } else if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'PING' }));
      } catch {
        this.teardownWsOnly();
        await this.syncAndConnectWs();
      }
      void this.refreshStatus();
    }

    await this.catchUpMissedMessages();
  }

  private startTransitionPoll(): void {
    this.stopTransitionPoll();
    if (typeof window === 'undefined') return;
    let ticks = 0;
    this.transitionPollTimer = setInterval(() => {
      ticks += 1;
      if (
        !this.enabled ||
        ticks > 100 ||
        (this.currentStatus.state !== 'Connecting' && this.currentStatus.state !== 'Reconnecting')
      ) {
        this.stopTransitionPoll();
        return;
      }
      void this.refreshStatus();
    }, 650);
  }

  private handleIncomingGroupMessage(msg: BridgeGroupMessagePayload): void {
    if (!msg?.eventId || this.processedEventIds.has(msg.eventId)) return;
    this.processedEventIds.add(msg.eventId);
    if (this.processedEventIds.size > 1500) {
      const first = this.processedEventIds.values().next().value;
      if (first) this.processedEventIds.delete(first);
    }

    try {
      const prevTs = Number(localStorage.getItem(STORAGE_LAST_SEEN_TS_KEY) || 0);
      if (msg.timestamp > prevTs) {
        localStorage.setItem(STORAGE_LAST_SEEN_TS_KEY, String(msg.timestamp));
      }
    } catch {}

    for (const l of this.listeners) {
      try {
        l.onGroupMessage?.(msg);
      } catch {}
    }
  }

  private async ensureAuthToken(forceRefresh = false): Promise<string> {
    const userId = resolveBridgeUserId();
    if (!forceRefresh && this.bridgeToken && this.tokenUserId === userId) {
      return this.bridgeToken;
    }

    if (!forceRefresh) {
      try {
        const storedTok = localStorage.getItem(STORAGE_BRIDGE_TOKEN_KEY);
        const storedUser = localStorage.getItem(STORAGE_BRIDGE_TOKEN_USER_KEY);
        if (storedTok && storedUser === userId) {
          this.bridgeToken = storedTok;
          this.tokenUserId = storedUser;
          return storedTok;
        }
      } catch {}
    }

    if (this.handshakePromise) {
      return this.handshakePromise;
    }

    this.handshakePromise = (async () => {
      if (!userId) {
        throw new Error('يرجى تسجيل الدخول إلى حساب Orderi قبل ربط واتساب.');
      }
      const orderiToken = getAuthToken();
      if (!orderiToken) {
        throw new Error('انتهت جلسة Orderi؛ سجّل الدخول مجدداً قبل ربط واتساب.');
      }
      if (orderiToken.startsWith('ORD-BIO-')) {
        throw new Error('جلسة البصمة محلية فقط — يلزم تسجيل الدخول برقم الهاتف وكلمة المرور لتوثيق ربط WhatsApp Bridge مع الخادم.');
      }
      const isLocalPlaceholderUserId = /^(captain_|capt-)/i.test(userId);
      const origin = resolveBridgeApiOrigin();
      const resp = await fetch(`${origin}/api/bridge/auth/session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${orderiToken}`,
        },
        body: JSON.stringify(isLocalPlaceholderUserId ? {} : { userId }),
      });
      let data: any = null;
      try {
        data = await resp.json();
      } catch {
        throw new Error(`خدمة WhatsApp Bridge أعادت استجابة غير صالحة (HTTP ${resp.status}). تحقق من عنوان الخدمة ونشرها.`);
      }
      if (!resp.ok || !data?.bridgeToken) {
        if (resp.status === 401) {
          throw new Error(data?.error || 'انتهت صلاحية جلسة حساب Orderi؛ يرجى إعادة تسجيل الدخول ثم ربط واتساب.');
        }
        throw new Error(data?.error || `تعذرت مصادقة جلسة WhatsApp Bridge (HTTP ${resp.status}).`);
      }
      this.bridgeToken = data.bridgeToken;
      this.tokenUserId = userId;
      try {
        localStorage.setItem(STORAGE_BRIDGE_TOKEN_KEY, data.bridgeToken);
        localStorage.setItem(STORAGE_BRIDGE_TOKEN_USER_KEY, userId);
      } catch {}
      if (data.status) {
        this.emitStatus(data.status);
      }
      return data.bridgeToken as string;
    })();

    try {
      return await this.handshakePromise;
    } finally {
      this.handshakePromise = null;
    }
  }

  private async authedFetch(path: string, init: RequestInit = {}, retried = false): Promise<Response> {
    const token = await this.ensureAuthToken(retried);
    const origin = resolveBridgeApiOrigin();
    const headers = new Headers(init.headers || {});
    headers.set('Authorization', `Bearer ${token}`);
    if (!headers.has('Content-Type') && init.body) {
      headers.set('Content-Type', 'application/json');
    }

    const resp = await fetch(`${origin}${path}`, { ...init, headers });
    if (resp.status === 401 && !retried) {
      this.bridgeToken = null;
      return this.authedFetch(path, init, true);
    }
    return resp;
  }

  public start(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.unbindLifecycleListeners();
      this.stopKeepAliveLoop();
      this.stopWebSocket();
      return;
    }
    this.wsReconnectAttempt = 0;
    this.bindLifecycleListeners();
    this.startKeepAliveLoop();
    void this.syncAndConnectWs();
  }

  public async refreshStatus(): Promise<BridgeSessionStatus> {
    try {
      const resp = await this.authedFetch('/api/bridge/session', { method: 'GET' });
      const data = await resp.json();
      if (resp.ok && data?.status) {
        this.emitStatus(data.status);
        return data.status as BridgeSessionStatus;
      }
    } catch {
      // Preserve last known status if server temporarily unreachable
    }
    return this.currentStatus;
  }

  public async connectWithPhoneNumber(
    phoneNumber: string,
    pairingMethod: 'pairing_code' | 'qr' = 'pairing_code'
  ): Promise<BridgeSessionStatus> {
    this.enabled = true;
    const method: 'pairing_code' | 'qr' = pairingMethod === 'qr' ? 'qr' : 'pairing_code';
    try {
      console.info(`[Orderi Bridge] Starting pairing request (${method}) against ${new URL(resolveBridgeApiOrigin()).host}.`);
    } catch {
      console.warn('[Orderi Bridge] Bridge API origin is invalid.');
    }
    this.emitStatus({
      ...this.currentStatus,
      state: 'Connecting',
      pairingMethod: method,
      pairingCode: null,
      qrCodeDataUrl: null,
      pairingCodeExpiresAt: null,
      errorCode: null,
      errorMessage: null,
    });
    try {
      const resp = await this.authedFetch('/api/bridge/session/connect', {
        method: 'POST',
        body: JSON.stringify({ phoneNumber, pairingMethod: method }),
      });
      let data: any = null;
      try {
        data = await resp.json();
      } catch {
        throw new Error(`خدمة WhatsApp Bridge أعادت استجابة غير صالحة (HTTP ${resp.status}).`);
      }
      if (!resp.ok || !data?.status) {
        const apiError: any = new Error(data?.error || data?.errorMessage || `تعذر بدء الربط (HTTP ${resp.status}).`);
        if (data?.errorCode) apiError.errorCode = data.errorCode;
        throw apiError;
      }
      this.emitStatus(data.status);
      void this.syncAndConnectWs();
      if (data.status.state === 'Connecting' || data.status.state === 'Reconnecting') {
        this.startTransitionPoll();
      }
      return data.status as BridgeSessionStatus;
    } catch (err: any) {
      const errStatus: BridgeSessionStatus = {
        ...this.currentStatus,
        state: 'Error',
        pairingMethod: method,
        pairingCode: null,
        qrCodeDataUrl: null,
        pairingCodeExpiresAt: null,
        errorCode: String(err?.errorCode || 'CONNECT_REQUEST_FAILED'),
        errorMessage: String(err?.message || 'تعذر الاتصال بخدمة WhatsApp Bridge.'),
      };
      this.emitStatus(errStatus);
      return errStatus;
    }
  }

  public async reconnect(): Promise<BridgeSessionStatus> {
    this.enabled = true;
    const resp = await this.authedFetch('/api/bridge/session/reconnect', { method: 'POST' });
    const data = await resp.json();
    if (!resp.ok && !data?.status) {
      throw new Error(data?.error || data?.errorMessage || `تعذر إعادة الاتصال بـ Bridge (HTTP ${resp.status}).`);
    }
    if (data?.status) {
      this.emitStatus(data.status);
      void this.syncAndConnectWs();
      if (data.status.state === 'Connecting' || data.status.state === 'Reconnecting') {
        this.startTransitionPoll();
      }
      return data.status as BridgeSessionStatus;
    }
    return this.currentStatus;
  }

  public async disconnect(logout = true): Promise<BridgeSessionStatus> {
    this.stopTransitionPoll();
    const resp = await this.authedFetch('/api/bridge/session/disconnect', {
      method: 'POST',
      body: JSON.stringify({ logout }),
    });
    const data = await resp.json();
    if (data?.status) {
      this.emitStatus(data.status);
      return data.status as BridgeSessionStatus;
    }
    return this.currentStatus;
  }

  public async fetchMissedMessagesSince(afterMs?: number): Promise<BridgeGroupMessagePayload[]> {
    let since = afterMs;
    if (since === undefined) {
      try {
        since = Number(localStorage.getItem(STORAGE_LAST_SEEN_TS_KEY) || 0);
      } catch {
        since = 0;
      }
    }
    try {
      const resp = await this.authedFetch(`/api/bridge/messages/since?after=${encodeURIComponent(String(since || 0))}`, {
        method: 'GET',
      });
      const data = await resp.json();
      if (resp.ok && Array.isArray(data?.messages)) {
        return data.messages;
      }
    } catch {}
    return [];
  }

  public async markRecentGroupsRead(): Promise<{
    success: boolean; markedCount: number; skippedCount: number; groupsAttempted: number;
    errorCode?: string; errorMessage?: string;
  }> {
    try {
      const resp = await this.authedFetch('/api/bridge/messages/mark-groups-read', { method: 'POST', body: JSON.stringify({}) });
      const data = await resp.json();
      return { success: Boolean(data?.success), markedCount: Number(data?.markedCount || 0),
        skippedCount: Number(data?.skippedCount || 0), groupsAttempted: Number(data?.groupsAttempted || 0),
        errorCode: data?.errorCode, errorMessage: data?.errorMessage || data?.error };
    } catch (err: any) {
      return { success: false, markedCount: 0, skippedCount: 0, groupsAttempted: 0,
        errorCode: 'BRIDGE_NETWORK_ERROR', errorMessage: err?.message || 'تعذر الوصول إلى WhatsApp Bridge لقراءة المجموعات.' };
    }
  }

  public async sendPrivateMessage(params: BridgeSendOutreachParams): Promise<BridgeSendOutreachResult> {
    try {
      const resp = await this.authedFetch('/api/bridge/outreach/send', {
        method: 'POST',
        body: JSON.stringify(params),
      });
      const data = await resp.json();
      return {
        success: Boolean(data?.success),
        alreadySent: Boolean(data?.alreadySent),
        sentMessageId: data?.sentMessageId,
        targetJid: data?.targetJid,
        errorCode: data?.errorCode,
        errorMessage: data?.errorMessage || data?.error,
        timestamp: data?.timestamp || new Date().toISOString(),
      };
    } catch (err: any) {
      return {
        success: false,
        errorCode: 'BRIDGE_NETWORK_ERROR',
        errorMessage: err?.message || 'تعذر الوصول إلى خادم WhatsApp Bridge.',
        timestamp: new Date().toISOString(),
      };
    }
  }

  private stopWsHeartbeat(): void {
    if (this.wsHeartbeatTimer) {
      clearInterval(this.wsHeartbeatTimer);
      this.wsHeartbeatTimer = null;
    }
    if (this.wsPongTimeoutTimer) {
      clearTimeout(this.wsPongTimeoutTimer);
      this.wsPongTimeoutTimer = null;
    }
  }

  private startWsHeartbeat(socket: WebSocket): void {
    this.stopWsHeartbeat();
    this.lastWsActivityAt = Date.now();
    this.wsHeartbeatTimer = setInterval(() => {
      if (!this.enabled || this.ws !== socket || socket.readyState !== WebSocket.OPEN) {
        this.stopWsHeartbeat();
        return;
      }
      try {
        socket.send(JSON.stringify({ type: 'PING' }));
        if (this.wsPongTimeoutTimer) clearTimeout(this.wsPongTimeoutTimer);
        this.wsPongTimeoutTimer = setTimeout(() => {
          if (this.ws === socket && this.enabled) {
            this.teardownWsOnly();
            this.scheduleWsReconnect();
          }
        }, 10_000);
      } catch {
        this.teardownWsOnly();
        this.scheduleWsReconnect();
      }
    }, 25_000);
  }

  private teardownWsOnly(): void {
    this.stopWsHeartbeat();
    if (this.ws) {
      try {
        this.ws.onopen = null;
        this.ws.onmessage = null;
        this.ws.onclose = null;
        this.ws.onerror = null;
        this.ws.close();
      } catch {}
      this.ws = null;
    }
  }

  private async syncAndConnectWs(): Promise<void> {
    if (!this.enabled || typeof window === 'undefined' || typeof WebSocket === 'undefined') {
      return;
    }

    try {
      const token = await this.ensureAuthToken();
      await this.refreshStatus();
      const activeToken = this.bridgeToken || token;

      if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
        return;
      }

      const origin = resolveBridgeApiOrigin();
      const wsBase = origin.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
      let lastSeenTs = 0;
      try {
        lastSeenTs = Number(localStorage.getItem(STORAGE_LAST_SEEN_TS_KEY) || 0);
      } catch {}
      const afterQuery = lastSeenTs > 0 ? `&after=${encodeURIComponent(String(lastSeenTs))}` : '';
      const wsUrl = `${wsBase}/api/bridge/ws?token=${encodeURIComponent(activeToken)}${afterQuery}`;

      const socket = new WebSocket(wsUrl);
      this.ws = socket;

      socket.onopen = () => {
        if (this.ws !== socket) return;
        this.wsReconnectAttempt = 0;
        this.lastWsActivityAt = Date.now();
        this.startWsHeartbeat(socket);
        void this.refreshStatus();
      };

      socket.onmessage = (ev) => {
        this.lastWsActivityAt = Date.now();
        if (this.wsPongTimeoutTimer) {
          clearTimeout(this.wsPongTimeoutTimer);
          this.wsPongTimeoutTimer = null;
        }
        try {
          const msg = JSON.parse(String(ev.data || '{}'));
          if (msg.type === 'PONG') {
            return;
          } else if (msg.type === 'BRIDGE_STATUS' && msg.status) {
            this.emitStatus(msg.status);
          } else if (msg.type === 'BRIDGE_GROUP_MESSAGE' && msg.event) {
            this.handleIncomingGroupMessage(msg.event);
          } else if (msg.type === 'BRIDGE_MISSED_MESSAGES' && Array.isArray(msg.messages)) {
            for (const m of msg.messages) {
              this.handleIncomingGroupMessage(m);
            }
          } else if (msg.type === 'BRIDGE_PRIVATE_REPLY' && msg.event) {
            for (const l of this.listeners) {
              l.onPrivateReply?.(msg.event);
            }
          } else if (msg.type === 'BRIDGE_SESSION_EXPIRED') {
            this.emitSessionExpiredOnce(msg.reason || 'انتهت صلاحية جلسة WhatsApp Bridge');
          }
        } catch {}
      };

      socket.onclose = (ev) => {
        if (this.ws === socket) {
          this.ws = null;
          this.stopWsHeartbeat();
        }
        if (ev.code === 4001 || ev.code === 1008) {
          this.bridgeToken = null;
        }
        if (this.enabled) {
          this.scheduleWsReconnect();
        }
      };

      socket.onerror = () => {
        // Error triggers onclose cleanly
      };
    } catch {
      if (this.enabled) {
        this.scheduleWsReconnect();
      }
    }
  }

  private scheduleWsReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.wsReconnectAttempt += 1;
    const baseDelay = Math.min(30_000, 1500 * Math.pow(2, Math.min(this.wsReconnectAttempt - 1, 4)));
    const jitter = Math.floor(Math.random() * 900);
    this.reconnectTimer = setTimeout(() => {
      if (this.enabled) {
        void this.syncAndConnectWs();
      }
    }, baseDelay + jitter);
  }

  private stopWebSocket(): void {
    this.stopTransitionPoll();
    this.stopWsHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.teardownWsOnly();
  }
}

export const orderiBridgeClient = new OrderiBridgeClient();

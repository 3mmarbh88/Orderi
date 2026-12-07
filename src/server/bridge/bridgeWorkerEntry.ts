import path from 'path';
import QRCode from 'qrcode';
import { Boom } from '@hapi/boom';
import makeWASocket, {
  Browsers,
  BufferJSON,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  initAuthCreds,
  makeCacheableSignalKeyStore,
  proto,
} from '@whiskeysockets/baileys';
import { useEncryptedAuthState } from './encryptedAuthState';
import {
  BridgeMessageDeduper,
  extractPhoneFromJid,
  isGroupJid,
  mapBaileysMessage,
  normalizePrivateUserJid,
  resolveTimestampMs,
} from './baileysMessageMapper';
import { sanitizeForLog } from './whatsappBridgeCrypto';
import type {
  BridgeMarkGroupsReadResult,
  BridgeReadGroupTarget,
  BridgeSendPrivateRequest,
  BridgeSendPrivateResult,
  SupervisorToWorkerMessage,
  WhatsAppBridgeConnectionState,
  WorkerToSupervisorMessage,
} from './types';

function createSilentLogger(): any {
  const noop = () => {};
  const logger: any = {
    level: 'silent',
    trace: noop,
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    fatal: noop,
    child: () => logger,
  };
  return logger;
}

const silentLogger = createSilentLogger();

let activeUserId = '';
let activeSessionDir = '';
let activeMasterSecret = '';
let activePhoneNumber = '';
let activePairingMethod: 'pairing_code' | 'qr' = 'pairing_code';
let wantsPairingCode = false;
let pairingCodeRequestedForSocket = false;
let pairSucceededForSocket = false;
let manualDisconnectRequested = false;
let currentState: WhatsAppBridgeConnectionState = 'Disconnected';
let activeSocket: ReturnType<typeof makeWASocket> | null = null;
let authController: Awaited<ReturnType<typeof useEncryptedAuthState>> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let pairingFallbackTimer: ReturnType<typeof setTimeout> | null = null;
let socketWatchdogTimer: ReturnType<typeof setInterval> | null = null;
let authNotifyTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempts = 0;
let socketGeneration = 0;
let lastSocketActivityAt = 0;
let lastQrValue = '';
let consecutiveWatchdogFailures = 0;

function isCredsPaired(creds: any): boolean {
  return Boolean(creds?.registered || creds?.account);
}

const groupNameCache = new Map<string, string>();
const messageDeduper = new BridgeMessageDeduper(2500);

function emitToSupervisor(msg: WorkerToSupervisorMessage): void {
  if (typeof process.send === 'function') {
    process.send(msg);
  }
}

function scheduleAuthStateNotify(immediate = false): void {
  if (!activeUserId) return;
  if (immediate) {
    if (authNotifyTimer) {
      clearTimeout(authNotifyTimer);
      authNotifyTimer = null;
    }
    emitToSupervisor({ type: 'AUTH_STATE_UPDATED', userId: activeUserId });
    return;
  }
  if (authNotifyTimer) return;
  authNotifyTimer = setTimeout(() => {
    authNotifyTimer = null;
    if (activeUserId) {
      emitToSupervisor({ type: 'AUTH_STATE_UPDATED', userId: activeUserId });
    }
  }, 250);
  authNotifyTimer.unref?.();
}

function emitState(
  state: WhatsAppBridgeConnectionState,
  extras?: {
    pairingCode?: string | null;
    qrCodeDataUrl?: string | null;
    pairingCodeExpiresAt?: string | null;
    connectedJid?: string | null;
    errorCode?: string | null;
    errorMessage?: string | null;
    reconnectAttempts?: number;
  }
): void {
  currentState = state;
  emitToSupervisor({
    type: 'STATE_UPDATE',
    userId: activeUserId,
    state,
    ...extras,
  });
}

function sanitizePhoneForPairing(rawPhone?: string): string {
  let digits = (rawPhone || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('00')) {
    digits = digits.replace(/^00+/, '');
  } else if (digits.length === 9 && /^0[1367]\d{7}$/.test(digits)) {
    digits = digits.slice(1);
  }
  if (digits.length === 8 && /^[1367]/.test(digits)) {
    return `973${digits}`;
  }
  return digits;
}

function clearReconnectTimer(): void {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function clearPairingFallbackTimer(): void {
  if (pairingFallbackTimer) {
    clearTimeout(pairingFallbackTimer);
    pairingFallbackTimer = null;
  }
}

function clearSocketWatchdog(): void {
  if (socketWatchdogTimer) {
    clearInterval(socketWatchdogTimer);
    socketWatchdogTimer = null;
  }
  consecutiveWatchdogFailures = 0;
}

async function teardownSocket(): Promise<void> {
  socketGeneration++;
  clearReconnectTimer();
  clearPairingFallbackTimer();
  clearSocketWatchdog();
  lastQrValue = '';
  const sock = activeSocket;
  activeSocket = null;
  if (sock) {
    try {
      sock.ev.removeAllListeners('connection.update');
      sock.ev.removeAllListeners('creds.update');
      sock.ev.removeAllListeners('messages.upsert');
      sock.ev.removeAllListeners('groups.update');
      sock.end(undefined);
    } catch {
      // Ignore socket close error during teardown
    }
  }
}

async function resolveGroupName(sock: ReturnType<typeof makeWASocket>, groupJid: string): Promise<string> {
  const cached = groupNameCache.get(groupJid);
  if (cached) return cached;
  try {
    const metadata = await sock.groupMetadata(groupJid);
    const subject = (metadata?.subject || '').trim();
    if (subject) {
      groupNameCache.set(groupJid, subject);
      return subject;
    }
  } catch {
    // Fallback cleanly if group metadata lookup is rate-limited
  }
  return groupJid;
}

async function requestPairingCodeSafely(
  sock: ReturnType<typeof makeWASocket>,
  generation: number
): Promise<void> {
  if (pairingCodeRequestedForSocket || generation !== socketGeneration) return;
  const cleanPhone = sanitizePhoneForPairing(activePhoneNumber);
  if (cleanPhone.length < 10 || cleanPhone.length > 15) {
    emitState('Error', {
      errorCode: 'INVALID_PHONE_NUMBER',
      errorMessage: 'رقم الهاتف غير صالح للربط؛ يرجى إدخال رقم واتساب كامل بالرمز الدولي (مثال: 97339123456).',
    });
    return;
  }

  pairingCodeRequestedForSocket = true;
  try {
    const code = await sock.requestPairingCode(cleanPhone);
    if (generation !== socketGeneration) return;
    const formatted = code && code.length === 8 && !code.includes('-')
      ? `${code.slice(0, 4)}-${code.slice(4)}`
      : code;
    emitState('Waiting for Pairing', {
      pairingCode: formatted || code,
      pairingCodeExpiresAt: new Date(Date.now() + 180_000).toISOString(),
      errorCode: null,
      errorMessage: null,
    });
  } catch (err: any) {
    if (generation !== socketGeneration) return;
    pairingCodeRequestedForSocket = false;
    emitState('Error', {
      errorCode: 'PAIRING_CODE_FAILED',
      errorMessage: `تعذر استخراج رمز الربط من واتساب: ${sanitizeForLog(err?.message || 'خطأ غير متوقع')}`,
    });
  }
}

async function loadEncryptedAuth(): Promise<Awaited<ReturnType<typeof useEncryptedAuthState>>> {
  return useEncryptedAuthState(
    activeSessionDir,
    activeMasterSecret,
    {
      initAuthCreds,
      BufferJSON,
      fromAppStateSyncKeyObject: (val) => proto.Message.AppStateSyncKeyData.fromObject(val),
    },
    {
      onAuthStateUpdated: () => scheduleAuthStateNotify(false),
    }
  );
}

async function ensureCleanAuthForPairing(): Promise<void> {
  authController = await loadEncryptedAuth();
  // Never discard or regenerate QR/Pairing Code when a valid paired session already exists.
  if (isCredsPaired(authController.state.creds)) {
    wantsPairingCode = false;
    return;
  }
  // Baileys requestPairingCode() mutates creds.me before pairing completes.
  // If an earlier pairing attempt did not finish (!registered && !account),
  // clear that half-baked state so validateConnection() sends generateRegistrationNode()
  // instead of attempting generateLoginNode() with an unregistered JID.
  if (authController.state.creds?.me || authController.state.creds?.pairingCode) {
    await authController.clearAll().catch(() => {});
    authController = await loadEncryptedAuth();
  }
}

function startSocketWatchdog(sock: ReturnType<typeof makeWASocket>, generation: number): void {
  clearSocketWatchdog();
  lastSocketActivityAt = Date.now();
  socketWatchdogTimer = setInterval(async () => {
    if (generation !== socketGeneration || manualDisconnectRequested || currentState !== 'Connected') {
      return;
    }
    const wsOpen = (sock as any)?.ws?.isOpen;
    if (wsOpen === false) {
      await forceWatchdogReconnect('WA_408', 'تم اكتشاف انقطاع قناة واتساب في الخلفية — جاري إعادة الاتصال تلقائياً...');
      return;
    }

    const idleMs = Date.now() - lastSocketActivityAt;
    if (idleMs < 90_000) {
      consecutiveWatchdogFailures = 0;
      return;
    }

    try {
      await Promise.race([
        sock.query({
          tag: 'iq',
          attrs: { to: 's.whatsapp.net', type: 'get', xmlns: 'w:p' },
          content: [{ tag: 'ping', attrs: {} }],
        }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('WA_PING_TIMEOUT')), 10_000)),
      ]);
      if (generation !== socketGeneration) return;
      lastSocketActivityAt = Date.now();
      consecutiveWatchdogFailures = 0;
    } catch {
      if (generation !== socketGeneration || manualDisconnectRequested) return;
      consecutiveWatchdogFailures += 1;
      if (consecutiveWatchdogFailures >= 2) {
        await forceWatchdogReconnect('WA_408', 'توقف استلام نبضات واتساب (WA_408) — جاري إعادة الاتصال تلقائياً...');
      }
    }
  }, 30_000);
  socketWatchdogTimer.unref?.();
}

async function forceWatchdogReconnect(errorCode: string, errorMessage: string): Promise<void> {
  clearSocketWatchdog();
  reconnectAttempts += 1;
  await teardownSocket();
  emitState('Reconnecting', {
    pairingCode: null,
    qrCodeDataUrl: null,
    pairingCodeExpiresAt: null,
    reconnectAttempts,
    errorCode,
    errorMessage,
  });
  const delayMs = Math.min(30_000, 2000 * Math.pow(2, Math.min(reconnectAttempts - 1, 4)));
  clearReconnectTimer();
  reconnectTimer = setTimeout(() => {
    if (!manualDisconnectRequested) {
      void startSocketConnection();
    }
  }, delayMs);
}

async function startSocketConnection(): Promise<void> {
  await teardownSocket();
  const generation = ++socketGeneration;
  manualDisconnectRequested = false;
  pairingCodeRequestedForSocket = false;
  pairSucceededForSocket = false;
  lastSocketActivityAt = Date.now();

  emitState(reconnectAttempts > 0 ? 'Reconnecting' : 'Connecting', {
    reconnectAttempts,
    errorCode: null,
    errorMessage: null,
  });

  try {
    if (!authController) {
      if (wantsPairingCode) {
        await ensureCleanAuthForPairing();
      } else {
        authController = await loadEncryptedAuth();
      }
    } else if (wantsPairingCode && isCredsPaired(authController.state.creds)) {
      wantsPairingCode = false;
    }

    let version: [number, number, number] | undefined;
    try {
      const liveWa = await fetchLatestWaWebVersion({});
      if (liveWa?.isLatest && Array.isArray(liveWa?.version) && liveWa.version.length === 3) {
        version = liveWa.version;
      }
    } catch {
      // Fallback to fetchLatestBaileysVersion below
    }
    if (!version) {
      try {
        const latest = await fetchLatestBaileysVersion();
        if (Array.isArray(latest?.version) && latest.version.length === 3) {
          version = latest.version;
        }
      } catch {
        // Baileys falls back to bundled WA Web version if version fetch is offline
      }
    }

    if (generation !== socketGeneration) return;

    const sock = makeWASocket({
      version,
      auth: {
        creds: authController.state.creds,
        keys: makeCacheableSignalKeyStore(authController.state.keys, silentLogger),
      },
      logger: silentLogger,
      printQRInTerminal: false,
      browser: Browsers.ubuntu('Chrome'),
      syncFullHistory: false,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
      qrTimeout: 45_000,
      connectTimeoutMs: 30_000,
      defaultQueryTimeoutMs: 25_000,
      keepAliveIntervalMs: 25_000,
    });

    activeSocket = sock;

    try {
      (sock as any)?.ws?.on?.('frame', () => {
        lastSocketActivityAt = Date.now();
      });
    } catch {
      // Ignore if transport does not expose frame emitter
    }

    sock.ev.on('creds.update', async () => {
      lastSocketActivityAt = Date.now();
      if (authController) {
        await authController.saveCreds().catch(() => {});
        scheduleAuthStateNotify(true);
      }
    });

    sock.ev.on('groups.update', (updates) => {
      lastSocketActivityAt = Date.now();
      for (const update of updates) {
        if (update?.id && update?.subject) {
          groupNameCache.set(update.id, update.subject.trim());
        }
      }
    });

    sock.ev.on('connection.update', async (update) => {
      if (generation !== socketGeneration) return;
      lastSocketActivityAt = Date.now();
      const { connection, lastDisconnect, qr, isNewLogin } = update;

      if (isNewLogin || isCredsPaired(sock.authState.creds)) {
        pairSucceededForSocket = true;
        wantsPairingCode = false;
        clearPairingFallbackTimer();
        if (authController) {
          await authController.saveCreds().catch(() => {});
          scheduleAuthStateNotify(true);
        }
      }

      if (qr && wantsPairingCode && !isCredsPaired(sock.authState.creds) && currentState !== 'Connected') {
        clearPairingFallbackTimer();
        if (activePairingMethod === 'qr') {
          if (qr !== lastQrValue) {
            lastQrValue = qr;
            try {
              const qrCodeDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 });
              if (generation !== socketGeneration || isCredsPaired(sock.authState.creds) || (currentState as string) === 'Connected') {
                return;
              }
              emitState('Waiting for Pairing', {
                pairingCode: null,
                qrCodeDataUrl,
                pairingCodeExpiresAt: new Date(Date.now() + 45_000).toISOString(),
                errorCode: null,
                errorMessage: null,
              });
            } catch (err: any) {
              if (generation !== socketGeneration) return;
              emitState('Error', {
                errorCode: 'QR_GENERATION_FAILED',
                errorMessage: `تعذر إنشاء رمز QR للربط: ${sanitizeForLog(err?.message || 'خطأ غير متوقع')}`,
              });
            }
          }
        } else if (!pairingCodeRequestedForSocket) {
          await requestPairingCodeSafely(sock, generation);
        }
      }

      if (connection === 'connecting') {
        if (currentState !== 'Waiting for Pairing') {
          emitState(reconnectAttempts > 0 ? 'Reconnecting' : 'Connecting', { reconnectAttempts });
        }
        if (
          wantsPairingCode &&
          activePairingMethod === 'pairing_code' &&
          !isCredsPaired(sock.authState.creds) &&
          !pairingCodeRequestedForSocket &&
          !pairingFallbackTimer
        ) {
          // Wait for Noise handshake & pair-device QR first; only use a fallback timer
          // if the socket is open after 5s without emitting qr.
          pairingFallbackTimer = setTimeout(() => {
            pairingFallbackTimer = null;
            if (
              generation === socketGeneration &&
              wantsPairingCode &&
              activePairingMethod === 'pairing_code' &&
              !pairingCodeRequestedForSocket &&
              !isCredsPaired(sock.authState.creds) &&
              (sock as any)?.ws?.isOpen
            ) {
              void requestPairingCodeSafely(sock, generation);
            }
          }, 5000);
        }
      }

      if (connection === 'open') {
        const connectedJid = normalizePrivateUserJid(sock.user?.id || sock.authState?.creds?.me?.id || '');
        if (!connectedJid || !isCredsPaired(sock.authState.creds)) {
          // Never report Connected until WhatsApp confirms an authenticated linked identity
          return;
        }
        clearPairingFallbackTimer();
        lastQrValue = '';
        reconnectAttempts = 0;
        wantsPairingCode = false;
        pairingCodeRequestedForSocket = false;
        pairSucceededForSocket = true;
        if (authController) {
          await authController.saveCreds().catch(() => {});
          scheduleAuthStateNotify(true);
        }
        startSocketWatchdog(sock, generation);
        emitState('Connected', {
          pairingCode: null,
          qrCodeDataUrl: null,
          pairingCodeExpiresAt: null,
          connectedJid,
          reconnectAttempts: 0,
          errorCode: null,
          errorMessage: null,
        });
      }

      if (connection === 'close') {
        clearPairingFallbackTimer();
        clearSocketWatchdog();
        lastQrValue = '';
        if (manualDisconnectRequested) {
          emitState('Disconnected', {
            pairingCode: null,
            qrCodeDataUrl: null,
            pairingCodeExpiresAt: null,
            errorCode: null,
            errorMessage: null,
          });
          return;
        }

        const err = lastDisconnect?.error as Boom | undefined;
        const statusCode = err?.output?.statusCode;
        const paired = pairSucceededForSocket || isCredsPaired(sock.authState.creds);
        const isLoggedOut =
          statusCode === DisconnectReason.loggedOut ||
          statusCode === 401 ||
          statusCode === DisconnectReason.badSession;
        const isReplaced = statusCode === DisconnectReason.connectionReplaced || statusCode === 440;
        const isTimedOut = statusCode === DisconnectReason.timedOut || statusCode === 408;
        const isPostPairingRestart =
          (statusCode === DisconnectReason.restartRequired || statusCode === 515) && paired;

        if (isPostPairingRestart) {
          wantsPairingCode = false;
          reconnectAttempts = 0;
          if (authController) {
            await authController.saveCreds().catch(() => {});
            scheduleAuthStateNotify(true);
          }
          emitState('Connecting', {
            pairingCode: null,
            qrCodeDataUrl: null,
            pairingCodeExpiresAt: null,
            reconnectAttempts: 0,
            errorCode: null,
            errorMessage: null,
          });
          clearReconnectTimer();
          reconnectTimer = setTimeout(() => {
            if (!manualDisconnectRequested) {
              void startSocketConnection();
            }
          }, 150);
          return;
        }

        if (isLoggedOut) {
          wantsPairingCode = false;
          if (authController) {
            await authController.clearAll().catch(() => {});
            authController = null;
          }
          scheduleAuthStateNotify(true);
          emitToSupervisor({
            type: 'SESSION_EXPIRED',
            userId: activeUserId,
            reason: 'تم فصل الجهاز المرتبط من WhatsApp Messenger أو انتهت صلاحية الجلسة (401).',
          });
          emitState('Session Expired', {
            pairingCode: null,
            qrCodeDataUrl: null,
            pairingCodeExpiresAt: null,
            errorCode: 'SESSION_EXPIRED',
            errorMessage: 'انتهت صلاحية جلسة واتساب — يرجى إعادة الربط بجلسة جديدة.',
          });
          return;
        }

        if (isReplaced) {
          emitState('Error', {
            pairingCode: null,
            qrCodeDataUrl: null,
            pairingCodeExpiresAt: null,
            errorCode: 'CONNECTION_REPLACED',
            errorMessage: 'تم استبدال اتصال الجسر بجلسة أخرى لنفس الحساب؛ أعد الاتصال عند الحاجة.',
          });
          return;
        }

        // If the registration socket closed while Waiting for Pairing before WhatsApp confirmed
        // the link, never silently rotate/change the pairing code or QR underneath the user.
        if (!paired && (currentState === 'Waiting for Pairing' || pairingCodeRequestedForSocket)) {
          wantsPairingCode = false;
          pairingCodeRequestedForSocket = false;
          if (authController) {
            await authController.clearAll().catch(() => {});
            authController = null;
          }
          emitState('Error', {
            pairingCode: null,
            qrCodeDataUrl: null,
            pairingCodeExpiresAt: null,
            errorCode: isTimedOut ? 'PAIRING_TIMEOUT' : 'PAIRING_CONNECTION_CLOSED',
            errorMessage: 'انتهت مهلة الربط أو انقطع الاتصال قبل تأكيده في واتساب — اضغط "ربط واتساب" للمحاولة مجدداً.',
          });
          return;
        }

        if (!paired && wantsPairingCode) {
          reconnectAttempts += 1;
          if (reconnectAttempts > 2) {
            wantsPairingCode = false;
            if (authController) {
              await authController.clearAll().catch(() => {});
              authController = null;
            }
            emitState('Error', {
              pairingCode: null,
              qrCodeDataUrl: null,
              pairingCodeExpiresAt: null,
              errorCode: statusCode ? `WA_${statusCode}` : 'PAIRING_CONNECT_FAILED',
              errorMessage: 'تعذر إكمال الاتصال بخادم واتساب لاستخراج بيانات الربط — يرجى المحاولة مرة أخرى.',
            });
            return;
          }
          if (authController) {
            await authController.clearAll().catch(() => {});
            authController = null;
          }
          emitState('Connecting', {
            qrCodeDataUrl: null,
            reconnectAttempts,
            errorCode: null,
            errorMessage: null,
          });
          clearReconnectTimer();
          reconnectTimer = setTimeout(() => {
            if (!manualDisconnectRequested) {
              void startSocketConnection();
            }
          }, 1500);
          return;
        }

        reconnectAttempts += 1;
        const delayMs = isTimedOut
          ? Math.min(20_000, 1500 * Math.pow(2, Math.min(reconnectAttempts - 1, 3)))
          : Math.min(30_000, 2000 * Math.pow(2, Math.min(reconnectAttempts - 1, 4)));
        emitState('Reconnecting', {
          reconnectAttempts,
          qrCodeDataUrl: null,
          errorCode: statusCode ? `WA_${statusCode}` : isTimedOut ? 'WA_408' : 'NETWORK_RECONNECTING',
          errorMessage: isTimedOut
            ? `انتهت مهلة اتصال واتساب (WA_408) — جاري إعادة الاتصال تلقائياً (${reconnectAttempts})...`
            : `انقطع الاتصال مؤقتاً — جاري إعادة المحاولة تلقائياً (${reconnectAttempts})...`,
        });

        clearReconnectTimer();
        reconnectTimer = setTimeout(() => {
          if (!manualDisconnectRequested) {
            void startSocketConnection();
          }
        }, delayMs);
      }
    });

    sock.ev.on('messages.upsert', async (upsert) => {
      if (generation !== socketGeneration) return;
      lastSocketActivityAt = Date.now();
      const isRealtime = upsert.type === 'notify';
      const isRecentAppend = upsert.type === 'append';
      if (!isRealtime && !isRecentAppend) return;

      for (const msg of upsert.messages) {
        try {
          const remoteJid = String(msg?.key?.remoteJid || '');
          const messageId = String(msg?.key?.id || '');
          if (!remoteJid || !messageId) continue;
          if (isRecentAppend) {
            const msgTs = resolveTimestampMs(msg.messageTimestamp);
            if (Date.now() - msgTs > 15 * 60 * 1000) continue;
          }

          const dedupeKey = `${remoteJid}::${messageId}`;
          if (messageDeduper.hasSeen(dedupeKey)) continue;
          messageDeduper.markSeen(dedupeKey);

          let groupName: string | undefined;
          if (isGroupJid(remoteJid)) {
            groupName = await resolveGroupName(sock, remoteJid);
          }

          let resolvedPnJid: string | undefined;
          const keyExtras = msg?.key as {
            participantPn?: string;
            senderPn?: string;
            participantAlt?: string;
            remoteJidAlt?: string;
          } | undefined;
          const directPnCandidate = isGroupJid(remoteJid)
            ? String(keyExtras?.participantPn || keyExtras?.participantAlt || '')
            : String(keyExtras?.senderPn || keyExtras?.remoteJidAlt || '');
          if (directPnCandidate.endsWith('@s.whatsapp.net')) {
            resolvedPnJid = normalizePrivateUserJid(directPnCandidate);
          } else {
            const candidateLid = isGroupJid(remoteJid)
              ? String(msg?.key?.participant || msg?.participant || '')
              : remoteJid;

            if (candidateLid.endsWith('@lid') && sock.signalRepository?.lidMapping) {
              try {
                const pn = await sock.signalRepository.lidMapping.getPNForLID(candidateLid);
                if (pn) resolvedPnJid = pn;
              } catch {
                // Keep original JID if LID-to-PN mapping isn't populated yet
              }
            }
          }

          const mapped = mapBaileysMessage({
            userId: activeUserId,
            msg,
            groupName,
            resolvedPnJid,
          });

          if (mapped.kind === 'group_message' && mapped.groupEvent) {
            emitToSupervisor({
              type: 'GROUP_MESSAGE',
              userId: activeUserId,
              payload: mapped.groupEvent,
            });
          } else if (mapped.kind === 'private_reply' && mapped.privateEvent) {
            emitToSupervisor({
              type: 'PRIVATE_REPLY',
              userId: activeUserId,
              payload: mapped.privateEvent,
            });
          }
        } catch (err: any) {
          // Never allow one malformed message to kill the worker loop
          emitToSupervisor({
            type: 'STATE_UPDATE',
            userId: activeUserId,
            state: currentState,
            errorCode: 'MESSAGE_PARSE_WARNING',
            errorMessage: sanitizeForLog(err?.message || 'Message handling warning'),
          });
        }
      }
    });
  } catch (err: any) {
    if (generation !== socketGeneration) return;
    emitState('Error', {
      errorCode: 'BRIDGE_INIT_FAILED',
      errorMessage: `تعذر تهيئة WhatsApp Web Bridge: ${sanitizeForLog(err?.message || 'خطأ غير متوقع')}`,
    });
  }
}

async function resolveVerifiedTargetJid(
  sock: ReturnType<typeof makeWASocket>,
  payload: BridgeSendPrivateRequest
): Promise<{ jid?: string; errorCode?: string; errorMessage?: string }> {
  const candidateJid = normalizePrivateUserJid(payload.targetJid);
  if (candidateJid) {
    if (candidateJid.endsWith('@s.whatsapp.net')) {
      return { jid: candidateJid };
    }
    if (candidateJid.endsWith('@lid')) {
      try {
        const mappedPn = await sock.signalRepository?.lidMapping?.getPNForLID(candidateJid);
        if (mappedPn && mappedPn.endsWith('@s.whatsapp.net')) {
          return { jid: normalizePrivateUserJid(mappedPn) };
        }
      } catch {
        // Fall through to sending via LID directly
      }
      return { jid: candidateJid };
    }
  }

  const normalizedPhone = sanitizePhoneForPairing(payload.senderPhone);
  if (normalizedPhone.length >= 10) {
    const pnJid = `${normalizedPhone}@s.whatsapp.net`;
    try {
      const check = await sock.onWhatsApp(normalizedPhone);
      if (Array.isArray(check) && check.length > 0 && check[0]?.exists && check[0]?.jid) {
        return { jid: normalizePrivateUserJid(check[0].jid) };
      }
    } catch {
      // Fallback to canonical PN JID
    }
    return { jid: pnJid };
  }

  return {
    errorCode: 'IDENTITY_NOT_VERIFIED',
    errorMessage:
      'لا يتوفر معرف حقيقي (JID) أو رقم هاتف موثق للمعلن في الرسالة الأصلية؛ لن يتم التخمين أو البحث بالاسم منعاً لمراسلة شخص خطأ.',
  };
}

async function handleSendPrivateMessage(
  requestId: string,
  payload: BridgeSendPrivateRequest
): Promise<BridgeSendPrivateResult> {
  const sock = activeSocket;
  if (!sock || currentState !== 'Connected') {
    return {
      success: false,
      errorCode: 'BRIDGE_NOT_CONNECTED',
      errorMessage: 'WhatsApp Bridge غير متصل حالياً بالخادم — يرجى التحقق من حالة الاتصال.',
      timestamp: new Date().toISOString(),
    };
  }

  const resolved = await resolveVerifiedTargetJid(sock, payload);
  if (!resolved.jid) {
    return {
      success: false,
      errorCode: resolved.errorCode || 'IDENTITY_NOT_VERIFIED',
      errorMessage: resolved.errorMessage || 'تعذر التحقق من هوية المستلم.',
      timestamp: new Date().toISOString(),
    };
  }

  const cleanMessage = (payload.message || '').trim();
  if (!cleanMessage) {
    return {
      success: false,
      errorCode: 'EMPTY_MESSAGE',
      errorMessage: 'نص رسالة القبول فارغ.',
      timestamp: new Date().toISOString(),
    };
  }

  try {
    const sent = await sock.sendMessage(resolved.jid, { text: cleanMessage });
    const sentMessageId = sent?.key?.id || '';
    if (!sentMessageId) {
      return {
        success: false,
        targetJid: resolved.jid,
        errorCode: 'SEND_ACK_MISSING',
        errorMessage: 'لم يؤكد خادم واتساب استلام الرسالة الخاصة؛ بقي الطلب بدون تسجيل قبول.',
        timestamp: new Date().toISOString(),
      };
    }

    return {
      success: true,
      sentMessageId,
      targetJid: resolved.jid,
      timestamp: new Date().toISOString(),
    };
  } catch (err: any) {
    return {
      success: false,
      targetJid: resolved.jid,
      errorCode: 'BRIDGE_SEND_FAILED',
      errorMessage: `تعذر إرسال الرسالة الخاصة عبر Bridge: ${sanitizeForLog(err?.message || 'خطأ غير متوقع')}`,
      timestamp: new Date().toISOString(),
    };
  }
}

async function handleMarkGroupsRead(groups: BridgeReadGroupTarget[]): Promise<BridgeMarkGroupsReadResult> {
  const sock = activeSocket;
  if (!sock || currentState !== 'Connected') {
    return {
      success: false,
      markedCount: 0,
      skippedCount: groups.length,
      groupsAttempted: groups.length,
      errorCode: 'BRIDGE_NOT_CONNECTED',
      errorMessage: 'WhatsApp Bridge غير متصل حالياً.',
    };
  }

  let markedCount = 0;
  let skippedCount = 0;
  for (const target of groups) {
    try {
      await sock.readMessages([
        {
          remoteJid: target.groupJid,
          id: target.messageId,
          fromMe: target.fromMe,
        },
      ]);
      markedCount += 1;
    } catch {
      skippedCount += 1;
    }
  }

  return {
    success: markedCount > 0 || groups.length === 0,
    markedCount,
    skippedCount,
    groupsAttempted: groups.length,
  };
}

process.on('message', async (raw: SupervisorToWorkerMessage) => {
  if (!raw || typeof raw !== 'object') return;

  switch (raw.type) {
    case 'INIT_AND_START': {
      activeUserId = raw.userId;
      activeSessionDir = raw.sessionDir;
      activeMasterSecret = raw.masterSecret;
      activePhoneNumber = raw.phoneNumber || '';
      activePairingMethod = raw.pairingMethod === 'qr' ? 'qr' : 'pairing_code';
      wantsPairingCode = raw.requestPairingCode;
      reconnectAttempts = 0;
      authController = null;
      emitToSupervisor({ type: 'WORKER_READY', userId: activeUserId });
      await startSocketConnection();
      break;
    }

    case 'RECONNECT': {
      if (raw.phoneNumber) activePhoneNumber = raw.phoneNumber;
      if (raw.pairingMethod) {
        activePairingMethod = raw.pairingMethod === 'qr' ? 'qr' : 'pairing_code';
      }
      wantsPairingCode = Boolean(raw.requestPairingCode);
      reconnectAttempts = 0;
      if (!authController && activeSessionDir && activeMasterSecret) {
        authController = await loadEncryptedAuth();
      }
      if (!wantsPairingCode && !isCredsPaired(authController?.state?.creds)) {
        emitState('Disconnected', {
          pairingCode: null,
          qrCodeDataUrl: null,
          pairingCodeExpiresAt: null,
          errorCode: null,
          errorMessage: 'الجلسة غير مقترنة بعد — يرجى استخدام زر "ربط واتساب" لإجراء الربط.',
        });
        break;
      }
      await startSocketConnection();
      break;
    }

    case 'DISCONNECT': {
      manualDisconnectRequested = true;
      wantsPairingCode = false;
      clearReconnectTimer();
      clearSocketWatchdog();
      const sock = activeSocket;
      if (raw.logout && sock) {
        await sock.logout().catch(() => {});
      }
      await teardownSocket();
      if (raw.logout && authController) {
        await authController.clearAll().catch(() => {});
        authController = null;
      }
      scheduleAuthStateNotify(true);
      emitState('Disconnected', {
        pairingCode: null,
        qrCodeDataUrl: null,
        pairingCodeExpiresAt: null,
        connectedJid: null,
        errorCode: null,
        errorMessage: null,
      });
      break;
    }

    case 'SEND_PRIVATE_MESSAGE': {
      const result = await handleSendPrivateMessage(raw.requestId, raw.payload);
      emitToSupervisor({
        type: 'SEND_RESULT',
        userId: activeUserId,
        requestId: raw.requestId,
        result,
      });
      break;
    }

    case 'MARK_GROUPS_READ': {
      const result = await handleMarkGroupsRead(raw.groups);
      emitToSupervisor({
        type: 'MARK_GROUPS_READ_RESULT',
        userId: activeUserId,
        requestId: raw.requestId,
        result,
      });
      break;
    }

    case 'PING': {
      emitToSupervisor({ type: 'PONG', userId: activeUserId });
      break;
    }
  }
});

process.on('uncaughtException', (err) => {
  if (activeUserId) {
    emitState('Error', {
      errorCode: 'WORKER_EXCEPTION',
      errorMessage: sanitizeForLog(err?.message || 'Worker exception'),
    });
  }
});

process.on('unhandledRejection', (reason: any) => {
  if (activeUserId) {
    emitState('Error', {
      errorCode: 'WORKER_REJECTION',
      errorMessage: sanitizeForLog(reason?.message || String(reason || 'Worker rejection')),
    });
  }
});

// Keep IPC loop alive cleanly
void extractPhoneFromJid;
void path;

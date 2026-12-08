import { ChildProcess, fork, spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  decryptBridgePayload,
  deriveUserSessionFolder,
  encryptBridgePayload,
  resolveBridgeMasterSecret,
  sanitizeForLog,
} from './whatsappBridgeCrypto';
import type {
  BridgeGroupMessageEvent,
  BridgeOutreachLedgerRecord,
  BridgePrivateReplyEvent,
  BridgeSendPrivateRequest,
  BridgeSendPrivateResult,
  BridgeReadGroupTarget,
  BridgeMarkGroupsReadResult,
  BridgeSessionPublicStatus,
  SupervisorToWorkerMessage,
  WhatsAppBridgeConnectionState,
  WorkerToSupervisorMessage,
} from './types';

function normalizeOutreachMatchText(value: string): string {
  return String(value || '')
    .normalize('NFKC')
    .replace(/[\u200e\u200f\u202a-\u202e]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLocaleLowerCase();
}

const UNOFFICIAL_LIBRARY_WARNING =
  'تنبيه أمني: يعتمد WhatsApp Bridge على مكتبة Baileys غير الرسمية لمحاكاة WhatsApp Web؛ قد يؤدي الاستخدام المكثف أو تغييرات واتساب إلى تقييد الحساب أو انتهاء الجلسة تلقائياً.';

export interface BridgeWorkerHandle {
  send: (msg: SupervisorToWorkerMessage) => void;
  onMessage: (cb: (msg: WorkerToSupervisorMessage) => void) => void;
  onExit: (cb: (code: number | null, signal: string | null) => void) => void;
  kill: () => void;
}

export type BridgeWorkerFactory = (userId: string) => BridgeWorkerHandle;

interface PersistedSessionMeta {
  userId: string;
  phoneNumber: string | null;
  autoResume: boolean;
  licensedUntil?: number | null;
  lastConnectedAt: string | null;
  lastDisconnectedAt: string | null;
  lastMessageAt: string | null;
  receivedMessagesCount: number;
  sentMessagesCount: number;
}

interface PendingSendResolver {
  resolve: (result: BridgeSendPrivateResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingReadResolver {
  resolve: (result: BridgeMarkGroupsReadResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface UserSessionRecord {
  userId: string;
  sessionDir: string;
  status: BridgeSessionPublicStatus;
  autoResume: boolean;
  licensedUntil: number | null;
  worker: BridgeWorkerHandle | null;
  lastPongAt: number;
  missedPings: number;
  pairingStartupTimer: ReturnType<typeof setTimeout> | null;
  errorRecoveryTimer: ReturnType<typeof setTimeout> | null;
  errorRecoveryAttempts: number;
  recentGroupMessages: BridgeGroupMessageEvent[];
  pendingSends: Map<string, PendingSendResolver>;
  pendingReadOps: Map<string, PendingReadResolver>;
  outreachLedger: {
    byOperationId: Record<string, BridgeOutreachLedgerRecord>;
    byOrderId: Record<string, BridgeOutreachLedgerRecord>;
  };
  inFlightOrderIds: Set<string>;
}

export interface BridgeSupervisorEvents {
  onStatusChange?: (userId: string, status: BridgeSessionPublicStatus) => void;
  onGroupMessage?: (userId: string, event: BridgeGroupMessageEvent) => void;
  onPrivateReply?: (userId: string, event: BridgePrivateReplyEvent) => void;
  onSessionExpired?: (userId: string, reason: string) => void;
  onAuthStateUpdated?: (userId: string) => void;
}

function defaultWorkerFactory(): BridgeWorkerHandle {
  const distWorkerPath = path.resolve(process.cwd(), 'dist', 'bridge-worker.mjs');
  const tsWorkerPath = path.resolve(process.cwd(), 'src', 'server', 'bridge', 'bridgeWorkerEntry.ts');
  const isCompiledBundle =
    typeof __filename === 'string' && __filename.endsWith('.cjs') && fs.existsSync(distWorkerPath);

  let child: ChildProcess;
  if (isCompiledBundle || !fs.existsSync(tsWorkerPath)) {
    child = fork(distWorkerPath, [], {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { ...process.env },
    });
  } else {
    const tsxBin = path.resolve(process.cwd(), 'node_modules', '.bin', 'tsx');
    if (fs.existsSync(tsxBin)) {
      child = spawn(tsxBin, [tsWorkerPath], {
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        env: { ...process.env },
      });
    } else {
      child = fork(tsWorkerPath, [], {
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        execArgv: ['--import', 'tsx'],
        env: { ...process.env },
      });
    }
  }

  if (child.stderr) {
    child.stderr.on('data', (chunk) => {
      const msg = sanitizeForLog(chunk.toString('utf8').trim());
      if (msg) {
        console.warn('[Orderi Bridge Worker]', msg);
      }
    });
  }

  return {
    send: (msg) => {
      if (child.connected) {
        child.send(msg);
      }
    },
    onMessage: (cb) => {
      child.on('message', cb);
    },
    onExit: (cb) => {
      child.on('exit', cb);
    },
    kill: () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore cleanup failure
      }
    },
  };
}

export class WhatsAppBridgeSupervisor {
  public readonly stateDir: string;
  public readonly masterSecret: string;
  private readonly workerFactory: BridgeWorkerFactory;
  private readonly events: BridgeSupervisorEvents;
  private readonly sessions = new Map<string, UserSessionRecord>();
  private readonly maxRecentMessagesPerUser = 2000;
  private readonly watchdogTimer: ReturnType<typeof setInterval>;
  private isShuttingDown = false;

  constructor(options?: {
    stateDir?: string;
    masterSecret?: string;
    workerFactory?: BridgeWorkerFactory;
    events?: BridgeSupervisorEvents;
  }) {
    this.stateDir =
      options?.stateDir ||
      process.env.WHATSAPP_BRIDGE_STATE_DIR ||
      path.resolve(process.cwd(), 'data', 'whatsapp-bridge');
    fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    this.masterSecret = options?.masterSecret || resolveBridgeMasterSecret(this.stateDir);
    this.workerFactory = options?.workerFactory || (() => defaultWorkerFactory());
    this.events = options?.events || {};
    this.watchdogTimer = setInterval(() => this.runWatchdogTick(), 30_000);
    (this.watchdogTimer as any).unref?.();
  }

  private runWatchdogTick(): void {
    for (const record of this.sessions.values()) {
      if (record.status.state === 'Session Expired' || record.status.state === 'Disconnected') {
        continue;
      }

      if (record.worker) {
        if (record.missedPings >= 3) {
          console.warn(
            `[Orderi Bridge] Worker unresponsive after ${record.missedPings} missed pings; restarting silently.`
          );
          const staleWorker = record.worker;
          record.missedPings = 0;
          staleWorker.kill();
          continue;
        }
        record.missedPings += 1;
        try {
          record.worker.send({ type: 'PING' });
        } catch {
          // Worker exit handler will clean up and respawn
        }
      } else if (
        record.autoResume &&
        !record.errorRecoveryTimer &&
        record.status.errorCode !== 'CONNECTION_REPLACED' &&
        record.status.errorCode !== 'INVALID_PHONE_NUMBER'
      ) {
        this.resumeSession(record.userId);
      }
    }
  }

  public markUserLicensed(userId: string, expiresAtMs?: number | null): void {
    const cleanId = (userId || '').trim();
    if (!cleanId) return;
    const record = this.getOrCreateRecord(cleanId);
    const nextExpiry =
      typeof expiresAtMs === 'number' && Number.isFinite(expiresAtMs) && expiresAtMs > Date.now()
        ? expiresAtMs
        : Date.now() + 24 * 3600 * 1000;
    if (record.licensedUntil !== nextExpiry) {
      record.licensedUntil = nextExpiry;
      this.persistMeta(record);
    }
  }

  public getHealthSummary(): {
    totalSessions: number;
    connectedSessions: number;
    reconnectingSessions: number;
  } {
    let connectedSessions = 0;
    let reconnectingSessions = 0;
    for (const record of this.sessions.values()) {
      if (record.status.state === 'Connected') connectedSessions += 1;
      else if (record.status.state === 'Reconnecting' || record.status.state === 'Connecting') {
        reconnectingSessions += 1;
      }
    }
    return {
      totalSessions: this.sessions.size,
      connectedSessions,
      reconnectingSessions,
    };
  }

  private getOrCreateRecord(userId: string): UserSessionRecord {
    const cleanUserId = (userId || '').trim();
    if (!cleanUserId) {
      throw new Error('userId is required');
    }
    const existing = this.sessions.get(cleanUserId);
    if (existing) return existing;

    const sessionDir = deriveUserSessionFolder(this.stateDir, cleanUserId);
    fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });

    const meta = this.readMeta(sessionDir, cleanUserId);
    const outreachLedger = this.readOutreachLedger(sessionDir);
    const recentGroupMessages = this.readRecentGroupMessages(sessionDir);

    const record: UserSessionRecord = {
      userId: cleanUserId,
      sessionDir,
      autoResume: meta.autoResume,
      licensedUntil: meta.licensedUntil ?? null,
      worker: null,
      lastPongAt: Date.now(),
      missedPings: 0,
      pairingStartupTimer: null,
      errorRecoveryTimer: null,
      errorRecoveryAttempts: 0,
      recentGroupMessages,
      pendingSends: new Map(),
      pendingReadOps: new Map(),
      outreachLedger,
      inFlightOrderIds: new Set(),
      status: {
        userId: cleanUserId,
        state: 'Disconnected',
        phoneNumber: meta.phoneNumber,
        pairingMethod: null,
        pairingCode: null,
        qrCodeDataUrl: null,
        pairingCodeExpiresAt: null,
        connectedJid: null,
        lastConnectedAt: meta.lastConnectedAt,
        lastDisconnectedAt: meta.lastDisconnectedAt,
        lastMessageAt: meta.lastMessageAt,
        receivedMessagesCount: meta.receivedMessagesCount,
        sentMessagesCount: meta.sentMessagesCount,
        messageIngestionActive: false,
        reconnectAttempts: 0,
        errorMessage: null,
        errorCode: null,
        unofficialLibraryWarning: UNOFFICIAL_LIBRARY_WARNING,
      },
    };

    this.sessions.set(cleanUserId, record);
    return record;
  }

  private readMeta(sessionDir: string, userId: string): PersistedSessionMeta {
    const metaPath = path.join(sessionDir, 'meta.json');
    try {
      if (fs.existsSync(metaPath)) {
        const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        return {
          userId,
          phoneNumber: parsed.phoneNumber || null,
          autoResume: Boolean(parsed.autoResume),
          licensedUntil: typeof parsed.licensedUntil === 'number' ? parsed.licensedUntil : null,
          lastConnectedAt: parsed.lastConnectedAt || null,
          lastDisconnectedAt: parsed.lastDisconnectedAt || null,
          lastMessageAt: parsed.lastMessageAt || null,
          receivedMessagesCount: Number(parsed.receivedMessagesCount || 0),
          sentMessagesCount: Number(parsed.sentMessagesCount || 0),
        };
      }
    } catch {
      // Corrupt metadata resets safely
    }
    return {
      userId,
      phoneNumber: null,
      autoResume: false,
      licensedUntil: null,
      lastConnectedAt: null,
      lastDisconnectedAt: null,
      lastMessageAt: null,
      receivedMessagesCount: 0,
      sentMessagesCount: 0,
    };
  }

  private persistMeta(record: UserSessionRecord): void {
    try {
      const metaPath = path.join(record.sessionDir, 'meta.json');
      const payload: PersistedSessionMeta = {
        userId: record.userId,
        phoneNumber: record.status.phoneNumber,
        autoResume: record.autoResume,
        licensedUntil: record.licensedUntil,
        lastConnectedAt: record.status.lastConnectedAt,
        lastDisconnectedAt: record.status.lastDisconnectedAt,
        lastMessageAt: record.status.lastMessageAt,
        receivedMessagesCount: record.status.receivedMessagesCount,
        sentMessagesCount: record.status.sentMessagesCount,
      };
      fs.writeFileSync(metaPath, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
    } catch {
      // Non-fatal metadata write error
    }
  }

  private readOutreachLedger(sessionDir: string): {
    byOperationId: Record<string, BridgeOutreachLedgerRecord>;
    byOrderId: Record<string, BridgeOutreachLedgerRecord>;
  } {
    const ledgerPath = path.join(sessionDir, 'outreach-ledger.enc');
    try {
      if (fs.existsSync(ledgerPath)) {
        const envelope = fs.readFileSync(ledgerPath, 'utf8');
        const json = decryptBridgePayload(envelope, this.masterSecret, 'outreach-ledger');
        const parsed = JSON.parse(json);
        return {
          byOperationId: parsed.byOperationId || {},
          byOrderId: parsed.byOrderId || {},
        };
      }
    } catch {
      // Start clean ledger if unreadable
    }
    return { byOperationId: {}, byOrderId: {} };
  }

  private persistOutreachLedger(record: UserSessionRecord): void {
    try {
      const ledgerPath = path.join(record.sessionDir, 'outreach-ledger.enc');
      const encrypted = encryptBridgePayload(
        JSON.stringify(record.outreachLedger),
        this.masterSecret,
        'outreach-ledger'
      );
      fs.writeFileSync(ledgerPath, encrypted, { encoding: 'utf8', mode: 0o600 });
    } catch {
      // Non-fatal persistence warning
    }
  }

  private readRecentGroupMessages(sessionDir: string): BridgeGroupMessageEvent[] {
    const filePath = path.join(sessionDir, 'recent-messages.enc');
    try {
      if (fs.existsSync(filePath)) {
        const envelope = fs.readFileSync(filePath, 'utf8');
        const json = decryptBridgePayload(envelope, this.masterSecret, 'recent-messages');
        const parsed = JSON.parse(json);
        if (Array.isArray(parsed)) {
          return parsed.slice(0, this.maxRecentMessagesPerUser);
        }
      }
    } catch {
      // Ignore unreadable recent-messages cache and rebuild from live stream
    }
    return [];
  }

  private persistRecentGroupMessages(record: UserSessionRecord): void {
    try {
      const filePath = path.join(record.sessionDir, 'recent-messages.enc');
      const encrypted = encryptBridgePayload(
        JSON.stringify(record.recentGroupMessages.slice(0, this.maxRecentMessagesPerUser)),
        this.masterSecret,
        'recent-messages'
      );
      fs.writeFileSync(filePath, encrypted, { encoding: 'utf8', mode: 0o600 });
    } catch {
      // Non-fatal recent-messages persistence warning
    }
  }

  private ensureWorker(record: UserSessionRecord): BridgeWorkerHandle {
    if (record.worker) return record.worker;

    const worker = this.workerFactory(record.userId);
    record.worker = worker;
    record.lastPongAt = Date.now();
    record.missedPings = 0;

    worker.onMessage((msg) => {
      record.lastPongAt = Date.now();
      record.missedPings = 0;
      this.handleWorkerMessage(record, msg);
    });

    worker.onExit((code) => {
      if (record.worker !== worker) return;
      record.worker = null;
      // Reject pending sends cleanly without claiming sent
      for (const [reqId, pending] of record.pendingSends.entries()) {
        clearTimeout(pending.timer);
        pending.resolve({
          success: false,
          errorCode: 'WORKER_EXITED',
          errorMessage: 'توقفت خدمة WhatsApp Bridge مؤقتاً أثناء الإرسال — أعد المحاولة بعد عودة الاتصال.',
          timestamp: new Date().toISOString(),
        });
        record.pendingSends.delete(reqId);
      }

      if (this.isShuttingDown) {
        return;
      }

      if (record.autoResume && record.status.state !== 'Session Expired' && record.status.state !== 'Disconnected') {
        this.updateStatus(record, {
          state: 'Reconnecting',
          messageIngestionActive: false,
          errorCode: code ? `WORKER_EXIT_${code}` : 'WORKER_RESTARTING',
          errorMessage: 'إعادة تشغيل خدمة WhatsApp Bridge المعزولة تلقائياً...',
        });
        setTimeout(() => {
          if (!this.isShuttingDown && record.autoResume && !record.worker) {
            this.resumeSession(record.userId);
          }
        }, 2500);
      } else if (record.status.state !== 'Session Expired') {
        this.updateStatus(record, {
          state: 'Disconnected',
          messageIngestionActive: false,
        });
      }
    });

    return worker;
  }

  private updateStatus(
    record: UserSessionRecord,
    patch: Partial<BridgeSessionPublicStatus>
  ): void {
    const prevState = record.status.state;
    const nextState: WhatsAppBridgeConnectionState = patch.state || prevState;

    const nowIso = new Date().toISOString();
    const updated: BridgeSessionPublicStatus = {
      ...record.status,
      ...patch,
      state: nextState,
      messageIngestionActive: nextState === 'Connected',
      lastConnectedAt:
        nextState === 'Connected' && prevState !== 'Connected'
          ? nowIso
          : patch.lastConnectedAt ?? record.status.lastConnectedAt,
      lastDisconnectedAt:
        prevState === 'Connected' && nextState !== 'Connected'
          ? nowIso
          : patch.lastDisconnectedAt ?? record.status.lastDisconnectedAt,
    };

    record.status = updated;
    if (nextState === 'Connected') {
      record.autoResume = true;
    } else if (nextState === 'Disconnected' || nextState === 'Session Expired') {
      record.autoResume = false;
    }
    this.persistMeta(record);
    this.events.onStatusChange?.(record.userId, updated);
  }

  private handleWorkerMessage(record: UserSessionRecord, msg: WorkerToSupervisorMessage): void {
    if (!msg || typeof msg !== 'object') return;

    switch (msg.type) {
      case 'WORKER_READY': {
        console.info('[Orderi Bridge] WhatsApp worker is ready to initialize.');
        break;
      }

      case 'PONG': {
        record.lastPongAt = Date.now();
        record.missedPings = 0;
        break;
      }

      case 'STATE_UPDATE': {
        if (msg.state !== 'Connecting' && msg.state !== 'Reconnecting' && record.pairingStartupTimer) {
          clearTimeout(record.pairingStartupTimer);
          record.pairingStartupTimer = null;
        }
        if (msg.state === 'Connected') {
          record.errorRecoveryAttempts = 0;
          if (record.errorRecoveryTimer) {
            clearTimeout(record.errorRecoveryTimer);
            record.errorRecoveryTimer = null;
          }
        }
        console.info(`[Orderi Bridge] Worker state update: ${msg.state}; errorCode=${msg.errorCode || 'none'}.`);
        const isTerminalOrLive =
          msg.state === 'Connected' || msg.state === 'Disconnected' || msg.state === 'Session Expired';
        const resolvedPairingCode =
          isTerminalOrLive
            ? null
            : msg.pairingCode !== undefined
            ? msg.pairingCode
            : msg.state === 'Reconnecting' && this.hasPairedSession(record)
            ? null
            : record.status.pairingCode;
        const resolvedQrCodeDataUrl =
          isTerminalOrLive
            ? null
            : msg.qrCodeDataUrl !== undefined
            ? msg.qrCodeDataUrl
            : msg.state === 'Reconnecting' && this.hasPairedSession(record)
            ? null
            : record.status.qrCodeDataUrl ?? null;
        const resolvedPairingExpiry =
          isTerminalOrLive
            ? null
            : msg.pairingCodeExpiresAt !== undefined
            ? msg.pairingCodeExpiresAt
            : msg.state === 'Reconnecting' && this.hasPairedSession(record)
            ? null
            : record.status.pairingCodeExpiresAt;
        const derivedPhone =
          !record.status.phoneNumber && msg.connectedJid
            ? (msg.connectedJid.split('@')[0]?.split(':')[0]?.replace(/\D/g, '') || null)
            : record.status.phoneNumber;
        this.updateStatus(record, {
          state: msg.state,
          phoneNumber: derivedPhone,
          pairingMethod: isTerminalOrLive ? null : record.status.pairingMethod ?? null,
          pairingCode: resolvedPairingCode,
          qrCodeDataUrl: resolvedQrCodeDataUrl,
          pairingCodeExpiresAt: resolvedPairingExpiry,
          connectedJid: msg.connectedJid !== undefined ? msg.connectedJid : record.status.connectedJid,
          // Keep the last disconnect reason visible while the worker retries;
          // the worker explicitly clears both fields only after a successful open.
          errorCode: msg.errorCode !== undefined ? msg.errorCode : record.status.errorCode,
          errorMessage: msg.errorMessage !== undefined ? msg.errorMessage : record.status.errorMessage,
          reconnectAttempts:
            msg.reconnectAttempts !== undefined
              ? msg.reconnectAttempts
              : record.status.reconnectAttempts,
        });

        const nonRecoverableError =
          msg.errorCode === 'INVALID_PHONE_NUMBER' ||
          msg.errorCode === 'CONNECTION_REPLACED' ||
          msg.errorCode === 'PAIRING_RATE_LIMITED' ||
          msg.errorCode === 'PAIRING_REJECTED';

        if (msg.state === 'Error' && record.autoResume && !nonRecoverableError && !record.errorRecoveryTimer) {
          record.errorRecoveryAttempts += 1;
          const retryDelayMs = Math.min(30_000, 5000 * Math.pow(2, Math.min(record.errorRecoveryAttempts - 1, 3)));
          record.errorRecoveryTimer = setTimeout(() => {
            record.errorRecoveryTimer = null;
            if (record.autoResume && record.status.state === 'Error') {
              this.reconnect(record.userId);
            }
          }, retryDelayMs);
          (record.errorRecoveryTimer as any).unref?.();
        }
        break;
      }

      case 'GROUP_MESSAGE': {
        const evt = msg.payload;
        if (!record.recentGroupMessages.some((m) => m.eventId === evt.eventId)) {
          record.recentGroupMessages.unshift(evt);
          if (record.recentGroupMessages.length > this.maxRecentMessagesPerUser) {
            record.recentGroupMessages.pop();
          }
          record.status = {
            ...record.status,
            receivedMessagesCount: record.status.receivedMessagesCount + 1,
            lastMessageAt: evt.receivedAtIso,
          };
          this.persistMeta(record);
          this.persistRecentGroupMessages(record);
        }
        this.events.onGroupMessage?.(record.userId, evt);
        break;
      }

      case 'PRIVATE_REPLY': {
        this.events.onPrivateReply?.(record.userId, msg.payload);
        break;
      }

      case 'SEND_RESULT': {
        const pending = record.pendingSends.get(msg.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          record.pendingSends.delete(msg.requestId);
          pending.resolve(msg.result);
        }
        break;
      }

      case 'MARK_GROUPS_READ_RESULT': {
        const pending = record.pendingReadOps.get(msg.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          record.pendingReadOps.delete(msg.requestId);
          pending.resolve(msg.result);
        }
        break;
      }

      case 'SESSION_EXPIRED': {
        record.autoResume = false;
        if (record.errorRecoveryTimer) {
          clearTimeout(record.errorRecoveryTimer);
          record.errorRecoveryTimer = null;
        }
        this.updateStatus(record, {
          state: 'Session Expired',
          pairingMethod: null,
          pairingCode: null,
          qrCodeDataUrl: null,
          pairingCodeExpiresAt: null,
          connectedJid: null,
          errorCode: 'SESSION_EXPIRED',
          errorMessage: msg.reason,
        });
        this.events.onSessionExpired?.(record.userId, msg.reason);
        this.events.onAuthStateUpdated?.(record.userId);
        break;
      }

      case 'AUTH_STATE_UPDATED': {
        this.events.onAuthStateUpdated?.(record.userId);
        break;
      }
    }
  }

  private hasPairedSession(record: UserSessionRecord): boolean {
    return record.autoResume || Boolean(record.status.connectedJid);
  }

  private hasPersistedAuthCreds(record: UserSessionRecord): boolean {
    return fs.existsSync(path.join(record.sessionDir, 'auth', 'creds.enc'));
  }

  public canResumePersistedSession(userId: string): boolean {
    const record = this.getOrCreateRecord(userId);
    if (!record.autoResume) return false;
    return this.hasPersistedAuthCreds(record) || fs.existsSync(path.join(record.sessionDir, 'auth'));
  }

  public getStatus(userId: string): BridgeSessionPublicStatus {
    return { ...this.getOrCreateRecord(userId).status };
  }

  public getRecentGroupMessages(userId: string, afterTimestamp = 0): BridgeGroupMessageEvent[] {
    const record = this.getOrCreateRecord(userId);
    return record.recentGroupMessages
      .filter((m) => m.timestamp > afterTimestamp)
      .slice()
      .reverse();
  }

  public startPairing(
    userId: string,
    phoneNumber: string,
    pairingMethod: 'pairing_code' | 'qr' = 'pairing_code'
  ): BridgeSessionPublicStatus {
    const method: 'pairing_code' | 'qr' = pairingMethod === 'qr' ? 'qr' : 'pairing_code';
    let digits = (phoneNumber || '').replace(/\D/g, '');
    if (digits.startsWith('00')) {
      digits = digits.replace(/^00+/, '');
    } else if (digits.length === 9 && /^0[1367]\d{7}$/.test(digits)) {
      digits = digits.slice(1);
    }
    const normalizedPhone =
      digits.length === 8 && /^[1367]/.test(digits) ? `973${digits}` : digits;

    const record = this.getOrCreateRecord(userId);

    // Never create a new QR/Pairing Code if a valid paired session already exists or is Connected/Reconnecting.
    if (record.status.state === 'Connected') {
      return this.getStatus(userId);
    }

    const effectivePhone = normalizedPhone.length >= 10 ? normalizedPhone : record.status.phoneNumber;
    const samePhone = Boolean(effectivePhone && record.status.phoneNumber === effectivePhone);
    const sameMethod = (record.status.pairingMethod || 'pairing_code') === method;

    const preserveExistingWorker =
      Boolean(record.worker) &&
      ((record.status.state === 'Reconnecting' && this.hasPairedSession(record) && (method === 'qr' || samePhone)) ||
        (record.status.state === 'Connecting' &&
          sameMethod &&
          (method === 'qr' || samePhone) &&
          !record.status.pairingCode &&
          !record.status.qrCodeDataUrl));

    if (preserveExistingWorker) {
      console.info(
        `[Orderi Bridge] Pairing request reused existing worker; state=${record.status.state}.`
      );
      return this.getStatus(userId);
    }

    if (!record.worker && this.hasPairedSession(record) && this.hasPersistedAuthCreds(record)) {
      return this.resumeSession(userId);
    }

    if (method === 'pairing_code' && (normalizedPhone.length < 10 || normalizedPhone.length > 15)) {
      this.updateStatus(record, {
        state: 'Error',
        pairingMethod: method,
        errorCode: 'INVALID_PHONE_NUMBER',
        errorMessage: 'يرجى إدخال رقم واتساب صحيح بالرمز الدولي (مثال: 97339123456 أو 39123456).',
      });
      return this.getStatus(userId);
    }

    if (record.pairingStartupTimer) {
      clearTimeout(record.pairingStartupTimer);
      record.pairingStartupTimer = null;
    }
    if (record.errorRecoveryTimer) {
      clearTimeout(record.errorRecoveryTimer);
      record.errorRecoveryTimer = null;
    }
    if (record.worker) {
      const oldWorker = record.worker;
      record.worker = null;
      oldWorker.kill();
    }

    this.updateStatus(record, {
      state: 'Connecting',
      phoneNumber: effectivePhone || null,
      pairingMethod: method,
      pairingCode: null,
      qrCodeDataUrl: null,
      pairingCodeExpiresAt: null,
      errorCode: null,
      errorMessage: null,
      reconnectAttempts: 0,
    });

    const worker = this.ensureWorker(record);
    if (record.pairingStartupTimer) clearTimeout(record.pairingStartupTimer);
    record.pairingStartupTimer = setTimeout(() => {
      if (record.status.state !== 'Connecting' && record.status.state !== 'Reconnecting') return;
      console.warn('[Orderi Bridge] Pairing startup timed out before a pairing code or terminal state was received.');
      const stalledWorker = record.worker;
      record.worker = null;
      if (stalledWorker) stalledWorker.kill();
      record.pairingStartupTimer = null;
      this.updateStatus(record, {
        state: 'Error',
        errorCode: 'PAIRING_START_TIMEOUT',
        errorMessage: 'توقف تجهيز اتصال واتساب دون استجابة من خدمة الربط. تحقق من سجلات الخدمة ثم أعد المحاولة لاحقاً.',
      });
    }, 45_000);
    (record.pairingStartupTimer as any).unref?.();
    worker.send({
      type: 'INIT_AND_START',
      userId: record.userId,
      sessionDir: record.sessionDir,
      masterSecret: this.masterSecret,
      phoneNumber: effectivePhone || undefined,
      requestPairingCode: true,
      pairingMethod: method,
    });

    console.info(`[Orderi Bridge] WhatsApp worker startup command sent (method=${method}).`);
    return this.getStatus(userId);
  }

  public reconnect(userId: string): BridgeSessionPublicStatus {
    const record = this.getOrCreateRecord(userId);
    if (record.status.state === 'Session Expired') {
      this.updateStatus(record, {
        state: 'Session Expired',
        pairingMethod: null,
        pairingCode: null,
        qrCodeDataUrl: null,
        pairingCodeExpiresAt: null,
        errorCode: 'SESSION_EXPIRED',
        errorMessage: 'انتهت صلاحية الجلسة السابقة؛ يرجى الضغط على "ربط واتساب" لإجراء ربط جديد.',
      });
      return this.getStatus(userId);
    }

    // If the session is NOT paired yet, never switch into a headless wantsPairingCode=false
    // reconnect loop that invalidates or hides pairing. Preserve an active unexpired code/QR,
    // or restart pairing cleanly if the user already started a method.
    if (!this.hasPairedSession(record)) {
      if (
        record.worker &&
        record.status.state === 'Waiting for Pairing' &&
        (record.status.pairingCode || record.status.qrCodeDataUrl) &&
        (!record.status.pairingCodeExpiresAt || Date.parse(record.status.pairingCodeExpiresAt) > Date.now())
      ) {
        return this.getStatus(userId);
      }
      if (record.status.pairingMethod === 'qr') {
        return this.startPairing(userId, record.status.phoneNumber || '', 'qr');
      }
      if (record.status.phoneNumber) {
        return this.startPairing(userId, record.status.phoneNumber, 'pairing_code');
      }
      this.updateStatus(record, {
        state: 'Disconnected',
        pairingMethod: null,
        pairingCode: null,
        qrCodeDataUrl: null,
        pairingCodeExpiresAt: null,
        errorCode: null,
        errorMessage: 'يرجى اختيار طريقة الربط (QR أو رمز الاقتران) والضغط على "ربط واتساب".',
      });
      return this.getStatus(userId);
    }

    this.updateStatus(record, {
      state: 'Reconnecting',
      pairingCode: null,
      qrCodeDataUrl: null,
      pairingCodeExpiresAt: null,
      errorCode: null,
      errorMessage: null,
    });

    if (record.worker) {
      record.worker.send({
        type: 'RECONNECT',
        phoneNumber: record.status.phoneNumber || undefined,
      });
    } else {
      const worker = this.ensureWorker(record);
      worker.send({
        type: 'INIT_AND_START',
        userId: record.userId,
        sessionDir: record.sessionDir,
        masterSecret: this.masterSecret,
        phoneNumber: record.status.phoneNumber || undefined,
        requestPairingCode: false,
      });
    }

    return this.getStatus(userId);
  }

  public resumeSession(userId: string): BridgeSessionPublicStatus {
    const record = this.getOrCreateRecord(userId);
    if (record.worker) return this.getStatus(userId);
    this.updateStatus(record, {
      state: 'Reconnecting',
      pairingCode: null,
      qrCodeDataUrl: null,
      pairingCodeExpiresAt: null,
      errorCode: null,
      errorMessage: null,
    });
    const worker = this.ensureWorker(record);
    worker.send({
      type: 'INIT_AND_START',
      userId: record.userId,
      sessionDir: record.sessionDir,
      masterSecret: this.masterSecret,
      phoneNumber: record.status.phoneNumber || undefined,
      requestPairingCode: false,
    });
    return this.getStatus(userId);
  }

  /**
   * Pauses an active worker during an extended license-server outage WITHOUT
   * clearing autoResume or deleting WhatsApp credentials, so the session resumes
   * automatically when the auth server recovers.
   */
  public pauseForLicenseOutage(userId: string): BridgeSessionPublicStatus {
    const record = this.getOrCreateRecord(userId);
    const preservedAutoResume = record.autoResume;
    if (record.errorRecoveryTimer) {
      clearTimeout(record.errorRecoveryTimer);
      record.errorRecoveryTimer = null;
    }
    if (record.worker) {
      const worker = record.worker;
      record.worker = null;
      worker.send({ type: 'DISCONNECT', logout: false });
      setTimeout(() => worker.kill(), 800);
    }
    this.updateStatus(record, {
      state: 'Disconnected',
      pairingCode: null,
      qrCodeDataUrl: null,
      pairingCodeExpiresAt: null,
      errorCode: 'AUTH_SERVER_TEMPORARY_UNAVAILABLE',
      errorMessage: 'تعذر التحقق المؤقت من خادم التراخيص — الجلسة محفوظة وسيُعاد وصلها تلقائياً.',
    });
    record.autoResume = preservedAutoResume;
    this.persistMeta(record);
    return this.getStatus(userId);
  }

  public async disconnect(userId: string, logout = true): Promise<BridgeSessionPublicStatus> {
    const record = this.getOrCreateRecord(userId);
    record.autoResume = false;
    if (record.errorRecoveryTimer) {
      clearTimeout(record.errorRecoveryTimer);
      record.errorRecoveryTimer = null;
    }
    if (record.worker) {
      record.worker.send({ type: 'DISCONNECT', logout });
      if (logout) {
        const w = record.worker;
        setTimeout(() => {
          w.kill();
        }, 1200);
        record.worker = null;
      }
    }

    if (logout) {
      try {
        await fs.promises.rm(path.join(record.sessionDir, 'auth'), { recursive: true, force: true });
      } catch {
        // Ignore cleanup failure
      }
    }

    this.updateStatus(record, {
      state: 'Disconnected',
      pairingMethod: null,
      pairingCode: null,
      qrCodeDataUrl: null,
      pairingCodeExpiresAt: null,
      connectedJid: null,
      errorCode: null,
      errorMessage: null,
      reconnectAttempts: 0,
    });
    this.events.onAuthStateUpdated?.(record.userId);

    return this.getStatus(userId);
  }

  public async sendPrivateMessage(
    userId: string,
    payload: BridgeSendPrivateRequest
  ): Promise<BridgeSendPrivateResult> {
    const record = this.getOrCreateRecord(userId);

    // 1. Check idempotency ledger first (never duplicate outreach for same operationId or orderId)
    const existingByOp = payload.operationId ? record.outreachLedger.byOperationId[payload.operationId] : undefined;
    if (existingByOp) {
      return {
        success: true,
        alreadySent: true,
        sentMessageId: existingByOp.sentMessageId,
        targetJid: existingByOp.targetJid,
        timestamp: existingByOp.sentAt,
      };
    }

    const existingByOrder = payload.orderId ? record.outreachLedger.byOrderId[payload.orderId] : undefined;
    if (existingByOrder) {
      return {
        success: true,
        alreadySent: true,
        sentMessageId: existingByOrder.sentMessageId,
        targetJid: existingByOrder.targetJid,
        timestamp: existingByOrder.sentAt,
      };
    }

    if (record.inFlightOrderIds.has(payload.orderId)) {
      return {
        success: false,
        errorCode: 'SEND_IN_FLIGHT',
        errorMessage: 'توجد عملية إرسال جارية حالياً لهذا الطلب — مُنع التكرار.',
        timestamp: new Date().toISOString(),
      };
    }

    // 2. Enforce Connected state strictly
    if (!record.worker || record.status.state !== 'Connected') {
      return {
        success: false,
        errorCode: 'BRIDGE_NOT_CONNECTED',
        errorMessage: 'WhatsApp Bridge غير متصل حالياً — تأكد من حالة الجلسة أو أعد الاتصال.',
        timestamp: new Date().toISOString(),
      };
    }

    // 3. Resolve the recipient from the exact original group message when a direct JID/phone is absent.
    // Never search by display name alone. Require a unique match scoped to the exact group and message context.
    const phoneDigits = (payload.senderPhone || '').replace(/\D/g, '');
    const hasPhone = phoneDigits.length >= 8;
    let resolvedTargetJid = (payload.targetJid || '').trim();
    const validJid = (jid: string) => jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid');
    if (!validJid(resolvedTargetJid) && !hasPhone) {
      const groupJid = String(payload.groupJid || '').trim();
      const originalMessageId = String(payload.originalMessageId || '').trim();
      const originalText = normalizeOutreachMatchText(payload.originalMessageText || '');
      const expectedSender = normalizeOutreachMatchText(payload.originalSenderName || '');
      const rawExpectedTimestamp = Number(payload.sourceMessageTimestamp || 0);
      const expectedTimestamp = rawExpectedTimestamp > 0 && rawExpectedTimestamp < 1e12
        ? rawExpectedTimestamp * 1000
        : rawExpectedTimestamp;
      const exactIdMatches = record.recentGroupMessages.filter((m) =>
        groupJid.endsWith('@g.us') && m.groupJid === groupJid && originalMessageId && m.messageId === originalMessageId &&
        validJid(String(m.senderJid || '')) && !m.isFromMe
      );
      let candidates = exactIdMatches;
      if (candidates.length === 0 && groupJid.endsWith('@g.us') && originalText) {
        candidates = record.recentGroupMessages.filter((m) => {
          if (m.groupJid !== groupJid || m.isFromMe || !validJid(String(m.senderJid || ''))) return false;
          if (normalizeOutreachMatchText(m.rawText) !== originalText) return false;
          if (expectedTimestamp > 0 && Math.abs(Number(m.timestamp || 0) - expectedTimestamp) > 5 * 60 * 1000) return false;
          return true;
        });
        // A sender label is only a disambiguator; it is never used as the lookup key.
        if (candidates.length > 1 && expectedSender) {
          candidates = candidates.filter((m) => normalizeOutreachMatchText(m.senderName) === expectedSender);
        }
        // Without a timestamp, require the sender label to make the exact-text match unique.
        if (expectedTimestamp <= 0 && expectedSender) {
          candidates = candidates.filter((m) => normalizeOutreachMatchText(m.senderName) === expectedSender);
        }
      }
      if (candidates.length === 1) {
        resolvedTargetJid = String(candidates[0].senderJid).trim();
      } else {
        return {
          success: false,
          errorCode: candidates.length > 1 ? 'AMBIGUOUS_ORIGINAL_MESSAGE' : 'IDENTITY_NOT_VERIFIED',
          errorMessage: candidates.length > 1
            ? 'عثرنا على أكثر من رسالة مطابقة داخل المجموعة؛ لم نرسل لتجنب اختيار شخص خطأ.'
            : 'تعذر استخراج هوية المرسل من رسالة المجموعة الأصلية عبر Bridge؛ لم يتم البحث بالاسم أو إرسال رسالة.',
          timestamp: new Date().toISOString(),
        };
      }
    }

    const safePayload: BridgeSendPrivateRequest = {
      ...payload,
      targetJid: validJid(resolvedTargetJid) ? resolvedTargetJid : payload.targetJid,
    };
    const requestId = `req-${crypto.randomUUID()}`;
    record.inFlightOrderIds.add(payload.orderId);

    try {
      const result = await new Promise<BridgeSendPrivateResult>((resolve) => {
        const timer = setTimeout(() => {
          record.pendingSends.delete(requestId);
          resolve({
            success: false,
            errorCode: 'BRIDGE_SEND_TIMEOUT',
            errorMessage: 'انتهى وقت انتظار تأكيد الإرسال من WhatsApp Bridge.',
            timestamp: new Date().toISOString(),
          });
        }, 20_000);

        record.pendingSends.set(requestId, { resolve, timer });
        record.worker!.send({
          type: 'SEND_PRIVATE_MESSAGE',
          requestId,
          payload: safePayload,
        });
      });

      if (result.success && result.sentMessageId) {
        const ledgerRecord: BridgeOutreachLedgerRecord = {
          operationId: payload.operationId,
          orderId: payload.orderId,
          targetJid: result.targetJid || safePayload.targetJid || `${phoneDigits}@s.whatsapp.net`,
          sentMessageId: result.sentMessageId,
          messagePreview: payload.message.slice(0, 80),
          sentAt: result.timestamp,
        };
        if (payload.operationId) {
          record.outreachLedger.byOperationId[payload.operationId] = ledgerRecord;
        }
        if (payload.orderId) {
          record.outreachLedger.byOrderId[payload.orderId] = ledgerRecord;
        }
        record.status = {
          ...record.status,
          sentMessagesCount: record.status.sentMessagesCount + 1,
        };
        this.persistOutreachLedger(record);
        this.persistMeta(record);
      }

      return result;
    } finally {
      record.inFlightOrderIds.delete(payload.orderId);
    }
  }

  /**
   * Marks the newest Bridge-observed message in each known WhatsApp group as read.
   * Android Accessibility performs the broader device-side sweep, including archived
   * groups and groups not observed by this Bridge session.
   */
  public async markRecentGroupsRead(userId: string): Promise<BridgeMarkGroupsReadResult> {
    const record = this.getOrCreateRecord(userId);
    if (!record.worker || record.status.state !== 'Connected') {
      return { success: false, markedCount: 0, skippedCount: 0, groupsAttempted: 0,
        errorCode: 'BRIDGE_NOT_CONNECTED', errorMessage: 'WhatsApp Bridge غير متصل حالياً.' };
    }
    const latestByGroup = new Map<string, BridgeReadGroupTarget>();
    for (const message of record.recentGroupMessages) {
      const groupJid = String(message.groupJid || '').trim();
      const messageId = String(message.messageId || '').trim();
      if (!groupJid.endsWith('@g.us') || !messageId) continue;
      const existing = latestByGroup.get(groupJid);
      if (!existing || Number(message.timestamp) > existing.timestamp) {
        latestByGroup.set(groupJid, { groupJid, messageId, timestamp: Number(message.timestamp), fromMe: Boolean(message.isFromMe) });
      }
    }
    const groups = Array.from(latestByGroup.values());
    if (!groups.length) {
      return { success: false, markedCount: 0, skippedCount: 0, groupsAttempted: 0,
        errorCode: 'NO_BRIDGE_GROUP_MESSAGES', errorMessage: 'لا توجد رسائل مجموعات معروفة في جلسة Bridge لتمييزها كمقروءة.' };
    }
    const requestId = `read-${crypto.randomUUID()}`;
    return new Promise<BridgeMarkGroupsReadResult>((resolve) => {
      const timer = setTimeout(() => {
        record.pendingReadOps.delete(requestId);
        resolve({ success: false, markedCount: 0, skippedCount: groups.length, groupsAttempted: groups.length,
          errorCode: 'BRIDGE_READ_TIMEOUT', errorMessage: 'انتهت مهلة انتظار تأكيد قراءة المجموعات من Bridge.' });
      }, 20_000);
      record.pendingReadOps.set(requestId, { resolve, timer });
      record.worker!.send({ type: 'MARK_GROUPS_READ', requestId, groups });
    });
  }

  /**
   * Restores previously active WhatsApp Bridge sessions on backend startup/reboot.
   */
  public restorePersistedSessions(options?: { requireValidLicense?: boolean }): number {
    const sessionsRoot = path.join(this.stateDir, 'sessions');
    if (!fs.existsSync(sessionsRoot)) return 0;
    let restored = 0;
    for (const folderName of fs.readdirSync(sessionsRoot)) {
      const folderPath = path.join(sessionsRoot, folderName);
      const metaPath = path.join(folderPath, 'meta.json');
      const authDir = path.join(folderPath, 'auth');
      if (!fs.existsSync(metaPath) || !fs.existsSync(authDir)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        const licenseValid =
          !options?.requireValidLicense ||
          (typeof parsed?.licensedUntil === 'number' && parsed.licensedUntil > Date.now());
        if (parsed?.userId && parsed?.autoResume === true && licenseValid) {
          this.resumeSession(String(parsed.userId));
          restored += 1;
        }
      } catch {
        // Ignore corrupted session descriptor
      }
    }
    return restored;
  }

  public shutdownAll(): void {
    this.isShuttingDown = true;
    clearInterval(this.watchdogTimer);
    for (const record of this.sessions.values()) {
      // Preserve record.autoResume on disk so connected WhatsApp Bridge sessions
      // automatically resume after a server restart without requiring re-pairing.
      if (record.pairingStartupTimer) {
        clearTimeout(record.pairingStartupTimer);
        record.pairingStartupTimer = null;
      }
      if (record.errorRecoveryTimer) {
        clearTimeout(record.errorRecoveryTimer);
        record.errorRecoveryTimer = null;
      }
      if (record.worker) {
        record.worker.kill();
        record.worker = null;
      }
    }
  }
}

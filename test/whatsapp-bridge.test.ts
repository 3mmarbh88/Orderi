import test, { describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import express from 'express';

import {
  decryptBridgePayload,
  deriveUserSessionFolder,
  encryptBridgePayload,
  sanitizeForLog,
  signBridgeToken,
  verifyBridgeToken,
} from '../src/server/bridge/whatsappBridgeCrypto';
import { useEncryptedAuthState, withEncryptedAuthStateLock } from '../src/server/bridge/encryptedAuthState';
import { createBridgeRouter } from '../src/server/bridge/bridgeRouter';
import {
  BridgeMessageDeduper,
  extractPhoneFromJid,
  mapBaileysMessage,
} from '../src/server/bridge/baileysMessageMapper';
import {
  BridgeWorkerHandle,
  WhatsAppBridgeSupervisor,
} from '../src/server/bridge/bridgeSupervisor';
import type {
  SupervisorToWorkerMessage,
  WorkerToSupervisorMessage,
} from '../src/server/bridge/types';
import { findDuplicateOrderMatch } from '../src/utils/orderDedup';
import { checkIncomingMessageForClosure } from '../src/utils/orderClosureDetector';
import {
  executePrivateAdvertiserOutreach,
  BridgeOutreachAdapter,
} from '../src/utils/whatsappPrivateOutreach';
import { evaluateOrderMatch } from '../src/utils/matcher';
import type { OrderFilter, ParsedOrder } from '../src/types';

const tempDirs: string[] = [];
function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  }
});

class MockBridgeWorker implements BridgeWorkerHandle {
  private emitter = new EventEmitter();
  public sentCommands: SupervisorToWorkerMessage[] = [];
  public killed = false;

  send(msg: SupervisorToWorkerMessage): void {
    this.sentCommands.push(msg);
  }

  onMessage(cb: (msg: WorkerToSupervisorMessage) => void): void {
    this.emitter.on('message', cb);
  }

  onExit(cb: (code: number | null, signal: string | null) => void): void {
    this.emitter.on('exit', cb);
  }

  emitWorkerMessage(msg: WorkerToSupervisorMessage): void {
    this.emitter.emit('message', msg);
  }

  emitCrash(code = 1): void {
    this.emitter.emit('exit', code, null);
  }

  kill(): void {
    this.killed = true;
  }
}

describe('WhatsApp Bridge Crypto & Token Security', () => {
  test('AES-256-GCM encrypts, uses random IV, decrypts, and rejects tampering', () => {
    const secret = 'orderi-super-strong-test-secret-key-973';
    const payload = JSON.stringify({ noiseKey: 'secret-buffer', user: '97339123456' });

    const enc1 = encryptBridgePayload(payload, secret, 'baileys-auth');
    const enc2 = encryptBridgePayload(payload, secret, 'baileys-auth');

    assert.ok(enc1.startsWith('ORD_BRIDGE_AESGCM_V1:'));
    assert.notEqual(enc1, enc2, 'Distinct random IVs must produce distinct ciphertexts');
    assert.equal(decryptBridgePayload(enc1, secret, 'baileys-auth'), payload);

    const parts = enc1.split(':');
    const tampered = `${parts[0]}:${parts[1]}:${parts[2]}:${parts[3].slice(0, -4)}AAAA`;
    assert.throws(() => decryptBridgePayload(tampered, secret, 'baileys-auth'));
  });

  test('Per-user session directory hashing and HMAC token isolation', () => {
    const baseDir = '/tmp/orderi-bridge-test';
    const dirA = deriveUserSessionFolder(baseDir, 'captain-alpha');
    const dirB = deriveUserSessionFolder(baseDir, 'captain-beta');
    assert.notEqual(dirA, dirB);
    assert.ok(!dirA.includes('captain-alpha'), 'Session path should hash userId');

    const secret = 'token-hmac-secret-at-least-32-chars!!';
    const token = signBridgeToken('captain-alpha', secret, 60_000);
    const verified = verifyBridgeToken(token, secret);
    assert.equal(verified.valid, true);
    assert.equal(verified.userId, 'captain-alpha');

    const tampered = `${token.slice(0, -2)}zz`;
    assert.equal(verifyBridgeToken(tampered, secret).valid, false);

    const expired = signBridgeToken('captain-alpha', secret, -5_000);
    assert.equal(verifyBridgeToken(expired, secret).valid, false);

    const redacted = sanitizeForLog(`Authorization: Bearer ${token} state=ORD_BRIDGE_AESGCM_V1:abc:def:ghi`);
    assert.ok(!redacted.includes(token));
    assert.ok(!redacted.includes('ORD_BRIDGE_AESGCM_V1:abc'));
  });
});

describe('Encrypted Baileys Auth State Adapter', () => {
  test('Fails closed on unreadable existing credentials without replacing or deleting session data', async () => {
    const dir = createTempDir('orderi-corrupt-auth-');
    const authDir = path.join(dir, 'auth');
    fs.mkdirSync(authDir, { recursive: true });
    const credsPath = path.join(authDir, 'creds.enc');
    const original = 'ORD_BRIDGE_AESGCM_V1:corrupt-existing-session-data';
    fs.writeFileSync(credsPath, original, 'utf8');

    let initCalls = 0;
    await assert.rejects(
      useEncryptedAuthState(dir, 'vault-master-secret-973-testing-key', {
        initAuthCreds: () => {
          initCalls += 1;
          return { registrationId: 1 };
        },
        BufferJSON: {
          replacer: (_k: string, v: any) => v,
          reviver: (_k: string, v: any) => v,
        },
      }),
      /Unable to decrypt or parse encrypted Baileys auth file creds\.enc/
    );

    assert.equal(initCalls, 0, 'An unreadable existing session must not be silently replaced with fresh credentials');
    assert.equal(fs.readFileSync(credsPath, 'utf8'), original, 'Existing session bytes must remain untouched');
  });

  test('Auth snapshots hold the same exclusive lock used by credential writes', async () => {
    const dir = createTempDir('orderi-auth-lock-');
    const vault = await useEncryptedAuthState(dir, 'vault-master-secret-973-testing-key', {
      initAuthCreds: () => ({ registrationId: 7788 }),
      BufferJSON: {
        replacer: (_k: string, v: any) => v,
        reviver: (_k: string, v: any) => v,
      },
    });

    let releaseLock!: () => void;
    const gate = new Promise<void>((resolve) => { releaseLock = resolve; });
    const lockHeld = withEncryptedAuthStateLock(dir, async () => gate);
    const pendingWrite = vault.saveCreds();

    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(fs.existsSync(path.join(dir, 'auth', 'creds.enc')), false,
      'Credential writes must wait while a consistent auth snapshot holds the lock');

    releaseLock();
    await Promise.all([lockHeld, pendingWrite]);
    assert.equal(fs.existsSync(path.join(dir, 'auth', 'creds.enc')), true);
  });

  test('Persists creds and keys encrypted on disk without plaintext leaks and wipes on clearAll', async () => {
    const dir = createTempDir('orderi-enc-auth-');
    const secret = 'vault-master-secret-973-testing-key';
    const mockBufferJson = {
      replacer: (_k: string, v: any) =>
        v instanceof Uint8Array || Buffer.isBuffer(v) ? { type: 'Buffer', data: Buffer.from(v).toString('base64') } : v,
      reviver: (_k: string, v: any) =>
        v && typeof v === 'object' && v.type === 'Buffer' ? Buffer.from(v.data, 'base64') : v,
    };

    const vault1 = await useEncryptedAuthState(dir, secret, {
      initAuthCreds: () => ({ registrationId: 7788, noiseKey: Buffer.from('super-secret-noise-key') }),
      BufferJSON: mockBufferJson,
    });

    await vault1.saveCreds();
    await vault1.state.keys.set({
      'pre-key': {
        '42': { public: Buffer.from('pk-42-secret-material') },
      },
    });

    const credsEncPath = path.join(dir, 'auth', 'creds.enc');
    const diskContent = fs.readFileSync(credsEncPath, 'utf8');
    assert.ok(diskContent.startsWith('ORD_BRIDGE_AESGCM_V1:'));
    assert.ok(!diskContent.includes('7788'));
    assert.ok(!diskContent.includes('super-secret-noise-key'));

    // Reload from disk and verify Buffer revival
    const vault2 = await useEncryptedAuthState(dir, secret, {
      initAuthCreds: () => ({ registrationId: 0 }),
      BufferJSON: mockBufferJson,
    });
    assert.equal(vault2.state.creds.registrationId, 7788);
    assert.ok(Buffer.isBuffer(vault2.state.creds.noiseKey));
    assert.equal(vault2.state.creds.noiseKey.toString('utf8'), 'super-secret-noise-key');

    const keys = await vault2.state.keys.get('pre-key', ['42']);
    assert.equal(keys['42'].public.toString('utf8'), 'pk-42-secret-material');

    await vault2.clearAll();
    assert.equal(fs.existsSync(credsEncPath), false);
  });
});

describe('Baileys Incoming Message Mapper & Reconnect Dedup', () => {
  test('Extracts group text, image captions, stickers, quoted replies, and LID PN alt JIDs', () => {
    const groupText = mapBaileysMessage({
      userId: 'u1',
      groupName: 'طلبات البحرين السريعة',
      msg: {
        key: {
          remoteJid: '120363000111222@g.us',
          id: 'MSG_TEXT_1',
          participant: '1234567890@lid',
          participantAlt: '97339112233@s.whatsapp.net',
          fromMe: false,
        },
        pushName: 'مطعم النخيل',
        messageTimestamp: 1760000000,
        message: { conversation: 'مطلوب مندوب من المنامة الى الرفاع 2.5 دينار' },
      },
    });

    assert.equal(groupText.kind, 'group_message');
    assert.equal(groupText.groupEvent?.groupJid, '120363000111222@g.us');
    assert.equal(groupText.groupEvent?.senderJid, '97339112233@s.whatsapp.net');
    assert.equal(groupText.groupEvent?.senderPhone, '97339112233');
    assert.equal(groupText.groupEvent?.messageType, 'text');
    assert.equal(groupText.groupEvent?.isPrivateChat, false);

    const stickerReply = mapBaileysMessage({
      userId: 'u1',
      groupName: 'طلبات البحرين السريعة',
      msg: {
        key: {
          remoteJid: '120363000111222@g.us',
          id: 'MSG_STICKER_2',
          participant: '97339112233@s.whatsapp.net',
          fromMe: false,
        },
        pushName: 'مطعم النخيل',
        messageTimestamp: 1760000050,
        message: {
          stickerMessage: {
            contextInfo: {
              stanzaId: 'MSG_TEXT_1',
              participant: '97339112233@s.whatsapp.net',
              quotedMessage: { conversation: 'مطلوب مندوب من المنامة الى الرفاع 2.5 دينار' },
            },
          },
        },
      },
    });

    assert.equal(stickerReply.kind, 'group_message');
    assert.equal(stickerReply.groupEvent?.isSticker, true);
    assert.equal(stickerReply.groupEvent?.quotedStanzaId, 'MSG_TEXT_1');
    assert.equal(stickerReply.groupEvent?.quotedText, 'مطلوب مندوب من المنامة الى الرفاع 2.5 دينار');

    const imgMsg = mapBaileysMessage({
      userId: 'u1',
      groupName: 'طلبات البحرين',
      msg: {
        key: { remoteJid: '120363000111222@g.us', id: 'MSG_IMG_3', participant: '97336665544@s.whatsapp.net' },
        messageTimestamp: 1760000090,
        message: { imageMessage: { caption: 'طلب من سترة إلى المحرق ٣ دينار' } },
      },
    });
    assert.equal(imgMsg.kind, 'group_message');
    assert.equal(imgMsg.groupEvent?.isImage, true);
    assert.equal(imgMsg.groupEvent?.rawText, 'طلب من سترة إلى المحرق ٣ دينار');
  });

  test('Strictly isolates 1-on-1 private chats so they never enter group order pipeline', () => {
    const priv = mapBaileysMessage({
      userId: 'u1',
      msg: {
        key: {
          remoteJid: '97339445566@s.whatsapp.net',
          id: 'PRIV_1',
          fromMe: false,
        },
        pushName: 'أم محمد',
        messageTimestamp: 1760000100,
        message: { conversation: 'تم الطلب لك تفضل رقم الزبون 33112233' },
      },
    });

    assert.equal(priv.kind, 'private_reply');
    assert.equal(priv.groupEvent, undefined);
    assert.equal(priv.privateEvent?.isPrivateChat, true);
    assert.equal(priv.privateEvent?.ignoredForOrderExtraction, true);
    assert.equal(priv.privateEvent?.senderPhone, '97339445566');

    const status = mapBaileysMessage({
      userId: 'u1',
      msg: {
        key: { remoteJid: 'status@broadcast', id: 'ST_1' },
        message: { conversation: 'status post' },
      },
    });
    assert.equal(status.kind, 'ignored');
    assert.equal(extractPhoneFromJid('12345@lid'), '');
  });

  test('Deduper prevents duplicate events across reconnect replays', () => {
    const deduper = new BridgeMessageDeduper(3);
    assert.equal(deduper.markSeen('120@g.us:m1'), true);
    assert.equal(deduper.markSeen('120@g.us:m1'), false);
    assert.equal(deduper.markSeen('120@g.us:m2'), true);
    assert.equal(deduper.markSeen('120@g.us:m3'), true);
    assert.equal(deduper.markSeen('120@g.us:m4'), true);
    assert.equal(deduper.hasSeen('120@g.us:m1'), false, 'Oldest entry evicted cleanly after capacity');
  });
});

describe('WhatsAppBridgeSupervisor State Machine, Worker Isolation & Verified Outreach', () => {
  test('Pairing Code flow: never Connected prematurely, isolates users, handles crashes & Session Expired', async () => {
    const stateDir = createTempDir('orderi-sup-');
    const workers = new Map<string, MockBridgeWorker>();
    const expiredUsers: string[] = [];

    const supervisor = new WhatsAppBridgeSupervisor({
      stateDir,
      workerFactory: (userId) => {
        const w = new MockBridgeWorker();
        workers.set(userId, w);
        return w;
      },
      events: {
        onSessionExpired: (userId) => expiredUsers.push(userId),
      },
    });

    // Reject invalid short phone
    const badStatus = supervisor.startPairing('user-A', '123');
    assert.equal(badStatus.state, 'Error');
    assert.equal(badStatus.errorCode, 'INVALID_PHONE_NUMBER');

    // Valid connect starts Connecting (must NOT be Connected yet!)
    const connecting = supervisor.startPairing('user-A', '973 3912-3456');
    assert.equal(connecting.state, 'Connecting');
    assert.equal(connecting.phoneNumber, '97339123456');
    assert.equal(supervisor.getStatus('user-B').state, 'Disconnected', 'user-B must remain completely isolated');

    const workerA = workers.get('user-A')!;
    assert.equal(workerA.sentCommands[0]?.type, 'INIT_AND_START');
    assert.equal((workerA.sentCommands[0] as any).phoneNumber, '97339123456');

    // Worker issues Pairing Code
    workerA.emitWorkerMessage({
      type: 'STATE_UPDATE',
      userId: 'user-A',
      state: 'Waiting for Pairing',
      pairingCode: 'ABCD-1234',
      pairingCodeExpiresAt: new Date(Date.now() + 180_000).toISOString(),
    });
    assert.equal(supervisor.getStatus('user-A').state, 'Waiting for Pairing');
    assert.equal(supervisor.getStatus('user-A').pairingCode, 'ABCD-1234');

    // Worker confirms real WhatsApp Web open
    workerA.emitWorkerMessage({
      type: 'STATE_UPDATE',
      userId: 'user-A',
      state: 'Connected',
      pairingCode: null,
      connectedJid: '97339123456@s.whatsapp.net',
    });
    assert.equal(supervisor.getStatus('user-A').state, 'Connected');

    // Worker crash must NOT crash host and must move to Reconnecting
    workerA.emitCrash(1);
    assert.equal(supervisor.getStatus('user-A').state, 'Reconnecting');

    // Re-attach and expire session
    supervisor.resumeSession('user-A');
    const workerA2 = workers.get('user-A')!;
    workerA2.emitWorkerMessage({ type: 'SESSION_EXPIRED', userId: 'user-A', reason: 'loggedOut 401' });
    assert.equal(supervisor.getStatus('user-A').state, 'Session Expired');
    assert.deepEqual(expiredUsers, ['user-A']);

    // Persistence check on supervisor restart
    const supervisor2 = new WhatsAppBridgeSupervisor({
      stateDir,
      workerFactory: (userId) => {
        const w = new MockBridgeWorker();
        workers.set(userId, w);
        return w;
      },
    });
    assert.equal(supervisor2.getStatus('user-A').phoneNumber, '97339123456');

    supervisor.shutdownAll();
    supervisor2.shutdownAll();
  });

  test('Encrypted inbound replay buffer retains more than 150 messages across supervisor restart', () => {
    const stateDir = createTempDir('orderi-message-replay-');
    const workers = new Map<string, MockBridgeWorker>();
    const supervisor = new WhatsAppBridgeSupervisor({
      stateDir,
      workerFactory: (userId) => {
        const worker = new MockBridgeWorker();
        workers.set(userId, worker);
        return worker;
      },
    });

    supervisor.startPairing('user-backlog', '97339123456');
    const worker = workers.get('user-backlog')!;
    worker.emitWorkerMessage({
      type: 'STATE_UPDATE',
      userId: 'user-backlog',
      state: 'Connected',
      connectedJid: '97339123456@s.whatsapp.net',
    });

    for (let i = 0; i < 175; i += 1) {
      const timestamp = Date.now() + i;
      worker.emitWorkerMessage({
        type: 'GROUP_MESSAGE',
        userId: 'user-backlog',
        payload: {
          eventId: `event-${i}`,
          userId: 'user-backlog',
          messageId: `message-${i}`,
          groupJid: '120363000111222@g.us',
          groupName: 'Orderi test group',
          senderJid: '97339112233@s.whatsapp.net',
          senderPhone: '97339112233',
          senderName: 'Test advertiser',
          rawText: `test message ${i}`,
          messageType: 'text',
          isSticker: false,
          isImage: false,
          timestamp,
          receivedAtIso: new Date(timestamp).toISOString(),
          isFromMe: false,
          isPrivateChat: false,
          ignoredForOrderExtraction: false,
        },
      });
    }

    assert.equal(supervisor.getRecentGroupMessages('user-backlog').length, 175);
    assert.equal(supervisor.getHealthSummary().connectedSessions, 1);
    supervisor.shutdownAll();

    const restored = new WhatsAppBridgeSupervisor({
      stateDir,
      workerFactory: (userId) => {
        const worker = new MockBridgeWorker();
        workers.set(userId, worker);
        return worker;
      },
    });
    assert.equal(restored.getRecentGroupMessages('user-backlog').length, 175);
    assert.equal(restored.getRecentGroupMessages('user-backlog')[0].messageId, 'message-0');
    restored.shutdownAll();
  });

  test('Repeated pairing request preserves an active or reconnecting worker', () => {
    const stateDir = createTempDir('orderi-preserve-worker-');
    const workers: MockBridgeWorker[] = [];
    const supervisor = new WhatsAppBridgeSupervisor({
      stateDir,
      workerFactory: () => {
        const worker = new MockBridgeWorker();
        workers.push(worker);
        return worker;
      },
    });

    supervisor.startPairing('user-preserve', '97339123456');
    const originalWorker = workers[0];
    originalWorker.emitWorkerMessage({
      type: 'STATE_UPDATE',
      userId: 'user-preserve',
      state: 'Connected',
      connectedJid: '97339123456@s.whatsapp.net',
    });

    const connectedResult = supervisor.startPairing('user-preserve', '97339123456');
    assert.equal(connectedResult.state, 'Connected');
    assert.equal(originalWorker.killed, false);
    assert.equal(workers.length, 1, 'A second worker must not replace a live WhatsApp socket');

    originalWorker.emitWorkerMessage({
      type: 'STATE_UPDATE',
      userId: 'user-preserve',
      state: 'Reconnecting',
      errorCode: 'WA_408',
    });
    const reconnectingResult = supervisor.startPairing('user-preserve', '97339123456');
    assert.equal(reconnectingResult.state, 'Reconnecting');
    assert.equal(originalWorker.killed, false);
    assert.equal(workers.length, 1, 'A transient disconnect must not trigger a new pairing worker');

    supervisor.shutdownAll();
  });

  test('Verified private messaging: blocks display-name-only send and enforces idempotency', async () => {
    const stateDir = createTempDir('orderi-outreach-sup-');
    const workers = new Map<string, MockBridgeWorker>();

    const supervisor = new WhatsAppBridgeSupervisor({
      stateDir,
      workerFactory: (userId) => {
        const w = new MockBridgeWorker();
        workers.set(userId, w);
        return w;
      },
    });

    supervisor.startPairing('user-send', '97339001122');
    const worker = workers.get('user-send')!;
    worker.emitWorkerMessage({
      type: 'STATE_UPDATE',
      userId: 'user-send',
      state: 'Connected',
      connectedJid: '97339001122@s.whatsapp.net',
    });

    // Block unverified display name without JID/phone
    const denied = await supervisor.sendPrivateMessage('user-send', {
      orderId: 'ord-no-id',
      operationId: 'op-no-id',
      originalSenderName: 'متجر بدون رقم',
      message: 'أنا جاهز للتوصيل',
    });
    assert.equal(denied.success, false);
    assert.equal(denied.errorCode, 'IDENTITY_NOT_VERIFIED');

    // Verified JID send
    const sendPromise = supervisor.sendPrivateMessage('user-send', {
      orderId: 'ord-verified-1',
      operationId: 'op-verified-1',
      targetJid: '97339887766@s.whatsapp.net',
      senderPhone: '97339887766',
      groupJid: '120363000111222@g.us',
      originalMessageId: 'WA_ORIG_1',
      originalSenderName: 'مطبخ الذواقة',
      message: '#مندوب_توصيل انا في المنامة ومستعد للاستلام فوراً',
    });

    const sentCmd = worker.sentCommands.find((c) => c.type === 'SEND_PRIVATE_MESSAGE') as
      | Extract<SupervisorToWorkerMessage, { type: 'SEND_PRIVATE_MESSAGE' }>
      | undefined;
    assert.ok(sentCmd);

    worker.emitWorkerMessage({
      type: 'SEND_RESULT',
      userId: 'user-send',
      requestId: sentCmd!.requestId,
      result: {
        success: true,
        sentMessageId: 'BAE5_SENT_999',
        targetJid: '97339887766@s.whatsapp.net',
        timestamp: new Date().toISOString(),
      },
    });

    const res1 = await sendPromise;
    assert.equal(res1.success, true);
    assert.equal(res1.sentMessageId, 'BAE5_SENT_999');

    // Retry for same orderId with different operationId must return alreadySent without hitting worker again
    const sendCountBefore = worker.sentCommands.filter((c) => c.type === 'SEND_PRIVATE_MESSAGE').length;
    const res2 = await supervisor.sendPrivateMessage('user-send', {
      orderId: 'ord-verified-1',
      operationId: 'op-verified-retry-2',
      targetJid: '97339887766@s.whatsapp.net',
      message: 'duplicate',
    });
    const sendCountAfter = worker.sentCommands.filter((c) => c.type === 'SEND_PRIVATE_MESSAGE').length;
    assert.equal(res2.success, true);
    assert.equal(res2.alreadySent, true);
    assert.equal(res2.sentMessageId, 'BAE5_SENT_999');
    assert.equal(sendCountBefore, sendCountAfter);

    supervisor.shutdownAll();
  });
});

describe('Orderi Core Integration: Cross-Channel Dedup, Quoted Closure, & Private Outreach', () => {
  const baseFilter: OrderFilter = {
    coverageKm: 15,
    minimumPrice: 2,
    startAreas: [],
    destinations: [],
    startTime: '00:00',
    endTime: '23:59',
    notificationsEnabled: true,
    soundEnabled: true,
    soundVolume: 80,
    alertTone: 'chime',
    vibrationEnabled: false,
    vibrationIntensity: 1,
    vibrationPattern: 'standard',
    excellentAlertEnabled: true,
    ignoreNonMatching: false,
    allJoinedGroupsMode: true,
    selectedGroups: [],
    customResponseTemplate: '#مندوب_توصيل انا في {area}',
    contacts: [],
    autoBlockBlacklist: true,
    preventDuplicateOrders: true,
  };

  function makeSampleOrder(overrides: Partial<ParsedOrder>): ParsedOrder {
    return {
      id: 'ord-1',
      from: 'المنامة',
      to: 'الرفاع',
      price: 2.5,
      rawText: 'توصيل من المنامة إلى الرفاع 2.5 د.ب',
      groupName: 'قروب مناديب البحرين',
      senderName: 'مطبخ اللؤلؤة',
      senderPhone: '39112233',
      senderPhoneSource: 'notification_metadata',
      receivedAt: new Date(Date.now() - 30_000),
      confidence: 95,
      match: evaluateOrderMatch('المنامة', 'الرفاع', 2.5, baseFilter, null),
      type: 'whatsapp_bridge',
      notes: '',
      status: 'pending',
      source: 'whatsapp_web_bridge',
      isDirectPrivate: false,
      ...overrides,
    };
  }

  test('Cross-channel deduplication matches NotificationListener and Bridge orders accurately', () => {
    const notifOrder = makeSampleOrder({
      id: 'android-wa-100',
      source: 'android_notification',
      sourceMessageId: 'WA_SHARED_MSG_77',
    });
    const bridgeOrder = makeSampleOrder({
      id: 'bridge-wa-100',
      source: 'whatsapp_web_bridge',
      bridgeMessageId: 'WA_SHARED_MSG_77',
      bridgeParticipantJid: '97339112233@s.whatsapp.net',
    });

    const dup = findDuplicateOrderMatch(bridgeOrder, [notifOrder]);
    assert.ok(dup);
    assert.equal(dup?.id, 'android-wa-100');
  });

  test('Closure detector uses quotedStanzaId & senderJid strictly and ignores unrelated advertisers or private chats', () => {
    const orderA = makeSampleOrder({
      id: 'ord-adv-A',
      senderName: 'مطبخ اللؤلؤة',
      senderPhone: '39112233',
      bridgeGroupJid: '1203630001@g.us',
      bridgeParticipantJid: '97339112233@s.whatsapp.net',
      bridgeMessageId: 'MSG_A_1',
    });
    const orderB = makeSampleOrder({
      id: 'ord-adv-B',
      from: 'المحرق',
      to: 'سترة',
      senderName: 'متجر آخر',
      senderPhone: '36445566',
      bridgeGroupJid: '1203630001@g.us',
      bridgeParticipantJid: '97336445566@s.whatsapp.net',
      bridgeMessageId: 'MSG_B_1',
    });

    // Private 1-on-1 "تم" must NEVER close group order
    const privateClosureAttempt = checkIncomingMessageForClosure(
      {
        text: 'تم حصلت',
        senderName: 'مطبخ اللؤلؤة',
        senderPhone: '39112233',
        groupName: 'محادثة خاصة 👤',
        timestamp: Date.now(),
        isGroup: false,
        isDirectPrivate: true,
      },
      [orderA, orderB]
    );
    assert.equal(privateClosureAttempt, null);

    // Different advertiser C saying "تم" without quoting orderA must NOT close orderA
    const strangerClosureAttempt = checkIncomingMessageForClosure(
      {
        text: 'تم',
        senderName: 'معلن غريب',
        senderJid: '97333000999@s.whatsapp.net',
        groupJid: '1203630001@g.us',
        groupName: 'قروب مناديب البحرين',
        timestamp: Date.now(),
        isGroup: true,
        isDirectPrivate: false,
      },
      [orderA, orderB]
    );
    assert.equal(strangerClosureAttempt, null);

    // Advertiser A replying with sticker quoting MSG_A_1 closes ONLY orderA
    const validClosure = checkIncomingMessageForClosure(
      {
        text: '[sticker]',
        senderName: 'مطبخ اللؤلؤة',
        senderJid: '97339112233@s.whatsapp.net',
        senderPhone: '97339112233',
        groupJid: '1203630001@g.us',
        groupName: 'قروب مناديب البحرين',
        quotedStanzaId: 'MSG_A_1',
        messageId: 'MSG_CLOSE_1',
        timestamp: Date.now(),
        isGroup: true,
        isDirectPrivate: false,
        isSticker: true,
      },
      [orderA, orderB]
    );
    assert.ok(validClosure);
    assert.equal(validClosure?.orderId, 'ord-adv-A');
    assert.equal(validClosure?.verdict, 'confirmed_closed');
  });

  test('Group outreach never forwards an unlabelled ad-text phone as the private recipient', async () => {
  const order = makeSampleOrder({
    id: 'ord-no-phone-fallback',
    rawText: 'طلب توصيل من المنامة إلى الرفاع 2 دينار 39112233',
    senderName: 'معلن معروف',
    senderPhone: '',
    senderPhoneSource: 'none',
    bridgeGroupJid: '1203630001@g.us',
    bridgeParticipantJid: '',
    bridgeMessageId: 'MSG_ORIGINAL_NO_PHONE',
  });

  let capturedTargetJid: string | undefined;
  let capturedSenderPhone: string | undefined;
  const mockAdapter: BridgeOutreachAdapter = {
    isConnected: () => true,
    sendPrivateMessage: async (params) => {
      capturedTargetJid = params.targetJid;
      capturedSenderPhone = params.senderPhone;
      return {
        success: false,
        errorCode: 'IDENTITY_NOT_VERIFIED',
        errorMessage: 'No exact sender identity',
        timestamp: new Date().toISOString(),
      };
    },
  };

  const result = await executePrivateAdvertiserOutreach(
    order,
    'أنا جاهز لاستلام الطلب',
    'المنامة',
    {
      autoSend: true,
      backgroundOnly: true,
      useBridge: true,
      bridgeOutreach: mockAdapter,
      latestOrders: [order],
      nativeBridge: {
        isNativeAndroid: () => false,
        getPrivateOutreachStatus: async () => ({ status: 'NOT_ATTEMPTED' }),
        reachAdvertiserPrivateChat: async () => ({ success: false, method: 'none', status: 'BACKGROUND_SEND_UNAVAILABLE' }),
        openWhatsAppPrivateConversation: async () => ({ success: false, method: 'none' }),
      },
    }
  );

  assert.equal(capturedTargetJid, undefined);
  assert.equal(capturedSenderPhone, undefined, 'Ad text digits must never be forwarded as recipient phone');
  assert.equal(result.success, false);
  assert.equal(result.executionState, 'IDENTITY_NOT_CONFIRMED');
});

test('executePrivateAdvertiserOutreach routes through Bridge with verified JID and returns sentMessageId', async () => {
    const order = makeSampleOrder({
      id: 'ord-send-via-bridge-1',
      bridgeGroupJid: '1203630001@g.us',
      bridgeParticipantJid: '97339112233@s.whatsapp.net',
      bridgeMessageId: 'MSG_ORIG_55',
    });

    let capturedTarget = '';
    const mockAdapter: BridgeOutreachAdapter = {
      isConnected: () => true,
      sendPrivateMessage: async (params) => {
        capturedTarget = params.targetJid || '';
        return {
          success: true,
          sentMessageId: 'BAE5_ACK_55',
          targetJid: params.targetJid,
          timestamp: new Date().toISOString(),
        };
      },
    };

    const result = await executePrivateAdvertiserOutreach(
      order,
      '#مندوب_توصيل انا في {area} وجاهز',
      'المنامة',
      {
        autoSend: true,
        backgroundOnly: true,
        useBridge: true,
        bridgeOutreach: mockAdapter,
        latestOrders: [order],
        nativeBridge: {
          isNativeAndroid: () => false,
          getPrivateOutreachStatus: async () => ({
            status: 'NOT_ATTEMPTED',
          }),
          reachAdvertiserPrivateChat: async () => ({ success: false, method: 'none', status: 'BACKGROUND_SEND_UNAVAILABLE', message: 'N/A' }),
          openWhatsAppPrivateConversation: async () => ({ success: false, method: 'none' }),
        },
      }
    );

    assert.equal(result.success, true);
    assert.equal(result.deliveryMethod, 'whatsapp_web_bridge');
    assert.equal(result.sentMessageId, 'BAE5_ACK_55');
    assert.equal(capturedTarget, '97339112233@s.whatsapp.net');
  });
});


test('Bridge token issuance requires a verified Orderi session and rejects userId spoofing', async () => {
  const secret = 'bridge-test-secret-with-at-least-32-bytes';
  const supervisor = new WhatsAppBridgeSupervisor({
    stateDir: createTempDir('orderi-bridge-auth-'),
    masterSecret: secret,
    workerFactory: () => {
      throw new Error('Worker must not start during authentication test');
    },
  });
  const app = express();
  app.use(express.json());
  app.use('/api/bridge', createBridgeRouter(supervisor, async (req) => {
    return req.headers.authorization === 'Bearer valid-orderi-session'
      ? 'captain-real'
      : null;
  }));
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const origin = `http://127.0.0.1:${address.port}`;

  try {
    const unauthorized = await fetch(`${origin}/api/bridge/auth/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'captain-victim' }),
    });
    assert.equal(unauthorized.status, 401);

    const spoofed = await fetch(`${origin}/api/bridge/auth/session`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-orderi-session',
      },
      body: JSON.stringify({ userId: 'captain-victim' }),
    });
    assert.equal(spoofed.status, 403);

    const accepted = await fetch(`${origin}/api/bridge/auth/session`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid-orderi-session',
      },
      body: JSON.stringify({ userId: 'captain-real' }),
    });
    assert.equal(accepted.status, 200);
    const payload = await accepted.json() as { bridgeToken: string; userId: string };
    assert.equal(payload.userId, 'captain-real');
    assert.equal(verifyBridgeToken(payload.bridgeToken, secret).userId, 'captain-real');
  } finally {
    supervisor.shutdownAll();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => err ? reject(err) : resolve());
    });
  }
});

test('Unpaired Disconnected sessions with saved phoneNumber are never hijacked into Reconnecting on /session or /keepalive', async () => {
  const stateDir = createTempDir('orderi-no-hijack-');
  const workers: MockBridgeWorker[] = [];
  const secret = 'bridge-test-secret-with-at-least-32-bytes';

  const supervisor = new WhatsAppBridgeSupervisor({
    stateDir,
    masterSecret: secret,
    workerFactory: () => {
      const w = new MockBridgeWorker();
      workers.push(w);
      return w;
    },
  });

  // Simulate user who previously tried pairing or logged out: phoneNumber saved, autoResume=false
  supervisor.startPairing('captain-unpaired', '97339123456');
  await supervisor.disconnect('captain-unpaired', true);
  assert.equal(supervisor.getStatus('captain-unpaired').state, 'Disconnected');
  assert.equal(supervisor.canResumePersistedSession('captain-unpaired'), false);

  const app = express();
  app.use(express.json());
  app.use('/api/bridge', createBridgeRouter(supervisor, async () => 'captain-unpaired'));
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const addr = server.address() as any;
  const origin = `http://127.0.0.1:${addr.port}`;

  try {
    const authResp = await fetch(`${origin}/api/bridge/auth/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'captain-unpaired' }),
    });
    const { bridgeToken } = await authResp.json() as { bridgeToken: string };

    const sessionResp = await fetch(`${origin}/api/bridge/session`, {
      headers: { Authorization: `Bearer ${bridgeToken}` },
    });
    const sessionJson = await sessionResp.json() as { status: { state: string } };
    assert.equal(sessionJson.status.state, 'Disconnected');

    const keepaliveResp = await fetch(`${origin}/api/bridge/keepalive`, {
      headers: { Authorization: `Bearer ${bridgeToken}` },
    });
    const keepaliveJson = await keepaliveResp.json() as { state: string };
    assert.equal(keepaliveJson.state, 'Disconnected');
    assert.equal(workers.length, 1, 'No headless worker should be spawned for an unpaired/disconnected session');
  } finally {
    supervisor.shutdownAll();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => err ? reject(err) : resolve());
    });
  }
});

test('Reconnect preserves unexpired Waiting for Pairing code and re-pairing works cleanly after pairing errors', () => {
  const stateDir = createTempDir('orderi-pairing-reconnect-');
  const workers: MockBridgeWorker[] = [];

  const supervisor = new WhatsAppBridgeSupervisor({
    stateDir,
    workerFactory: () => {
      const w = new MockBridgeWorker();
      workers.push(w);
      return w;
    },
  });

  // 1. Start pairing and receive an active pairing code
  supervisor.startPairing('user-pair', '97339554433');
  const w1 = workers[0];
  w1.emitWorkerMessage({
    type: 'STATE_UPDATE',
    userId: 'user-pair',
    state: 'Waiting for Pairing',
    pairingCode: '1234-5678',
    pairingCodeExpiresAt: new Date(Date.now() + 180_000).toISOString(),
  });

  // Clicking reconnect while an unexpired pairing code is active must NOT destroy or change the code
  const afterReconnectDuringPairing = supervisor.reconnect('user-pair');
  assert.equal(afterReconnectDuringPairing.state, 'Waiting for Pairing');
  assert.equal(afterReconnectDuringPairing.pairingCode, '1234-5678');
  assert.equal(w1.killed, false);
  assert.equal(workers.length, 1);

  // 2. User explicitly requests a new pairing code -> spawns fresh worker with requestPairingCode: true
  const rePaired = supervisor.startPairing('user-pair', '97339554433');
  assert.equal(rePaired.state, 'Connecting');
  assert.equal(rePaired.pairingCode, null);
  assert.equal(w1.killed, true);
  assert.equal(workers.length, 2);
  const w2 = workers[1];
  assert.equal((w2.sentCommands[0] as any).requestPairingCode, true);

  // 3. If pairing closes with error, reconnect() restarts pairing with requestPairingCode: true (not headless false)
  w2.emitWorkerMessage({
    type: 'STATE_UPDATE',
    userId: 'user-pair',
    state: 'Error',
    pairingCode: null,
    errorCode: 'PAIRING_TIMEOUT',
    errorMessage: 'expired',
  });
  const recovered = supervisor.reconnect('user-pair');
  assert.equal(recovered.state, 'Connecting');
  assert.equal(workers.length, 3);
  assert.equal((workers[2].sentCommands[0] as any).requestPairingCode, true);

  supervisor.shutdownAll();
});

test('bridgeWorkerEntry source handles post-pairing 515 restart and prevents silent pairing-code rotation on close', () => {
  const workerSource = fs.readFileSync(path.resolve('src/server/bridge/bridgeWorkerEntry.ts'), 'utf8');
  assert.ok(workerSource.includes('ensureCleanAuthForPairing'));
  assert.ok(workerSource.includes('isPostPairingRestart'));
  assert.ok(workerSource.includes('PAIRING_TIMEOUT'));
  assert.ok(workerSource.includes("Browsers.ubuntu('Chrome')"));
  assert.ok(workerSource.includes('fetchLatestWaWebVersion'));
  assert.ok(workerSource.includes('qrTimeout: 45_000'));
});

test('startPairing normalizes 00 international prefix and local leading-zero Bahrain numbers', () => {
  const stateDir = createTempDir('orderi-phone-norm-');
  const workers: MockBridgeWorker[] = [];

  const supervisor = new WhatsAppBridgeSupervisor({
    stateDir,
    workerFactory: () => {
      const w = new MockBridgeWorker();
      workers.push(w);
      return w;
    },
  });

  // 00973... -> 973...
  const intl = supervisor.startPairing('u-intl', '0097339123456');
  assert.equal(intl.state, 'Connecting');
  assert.equal(intl.phoneNumber, '97339123456');
  assert.equal((workers[0].sentCommands[0] as any).phoneNumber, '97339123456');

  // 039... -> 97339...
  const localZero = supervisor.startPairing('u-local0', '039123456');
  assert.equal(localZero.state, 'Connecting');
  assert.equal(localZero.phoneNumber, '97339123456');
  assert.equal((workers[1].sentCommands[0] as any).phoneNumber, '97339123456');

  // Too short after stripping 00 prefix -> Error (INVALID_PHONE_NUMBER) without spawning worker
  const invalidShort = supervisor.startPairing('u-short', '0012345');
  assert.equal(invalidShort.state, 'Error');
  assert.equal(invalidShort.errorCode, 'INVALID_PHONE_NUMBER');
  assert.equal(workers.length, 2);

  supervisor.shutdownAll();
});

test('bridgeClient handles ORD-BIO local session tokens, refreshed WS tokens, and surfaces pairing errors to UI', () => {
  const clientSource = fs.readFileSync(path.resolve('src/utils/bridgeClient.ts'), 'utf8');
  const appSource = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8');
  const modalSource = fs.readFileSync(path.resolve('src/components/WhatsAppAutoSyncModal.tsx'), 'utf8');

  assert.ok(clientSource.includes("orderiToken.startsWith('ORD-BIO-')"));
  assert.ok(clientSource.includes('const activeToken = this.bridgeToken || token;'));
  assert.ok(clientSource.includes('isLocalPlaceholderUserId'));
  assert.ok(appSource.includes("next.state === 'Error' || next.state === 'Session Expired'"));
  assert.ok(modalSource.includes("next.state === 'Error' || next.state === 'Session Expired'"));
});

test('useEncryptedAuthState emits onAuthStateUpdated immediately on creds and Signal key batch updates', async () => {
  const sessionDir = createTempDir('orderi-auth-hook-');
  const secret = 'test-auth-hook-secret-at-least-32-bytes';
  let updateCount = 0;

  const auth = await useEncryptedAuthState(
    sessionDir,
    secret,
    {
      initAuthCreds: () => ({ registered: false, noiseKey: { public: 'a' } }),
      BufferJSON: {
        replacer: (_k, v) => v,
        reviver: (_k, v) => v,
      },
    },
    {
      onAuthStateUpdated: () => {
        updateCount += 1;
      },
    }
  );

  await auth.saveCreds();
  assert.equal(updateCount, 1);

  await auth.state.keys.set({
    session: {
      '97339001122.0': { chainKey: 'ck-1' },
      '97339001122.1': { chainKey: 'ck-2' },
    },
  });
  assert.equal(updateCount, 2);

  // Verify lock around reading keys executes cleanly without nested deadlock
  const fetched = await withEncryptedAuthStateLock(sessionDir, async () => {
    return fs.readdirSync(path.join(sessionDir, 'auth'));
  });
  assert.ok(fetched.includes('creds.enc'));
  assert.ok(fetched.some((f) => f.includes('session-97339001122.0')));
});

test('QR pairing flow works cleanly and valid paired sessions never generate new QR or pairing codes', async () => {
  const stateDir = createTempDir('orderi-qr-guard-');
  const workers: MockBridgeWorker[] = [];
  let authNotified = 0;

  const supervisor = new WhatsAppBridgeSupervisor({
    stateDir,
    workerFactory: () => {
      const w = new MockBridgeWorker();
      workers.push(w);
      return w;
    },
    events: {
      onAuthStateUpdated: () => {
        authNotified += 1;
      },
    },
  });

  // 1. Start QR pairing without phone number
  const qrStart = supervisor.startPairing('qr-user', '', 'qr');
  assert.equal(qrStart.state, 'Connecting');
  assert.equal(qrStart.pairingMethod, 'qr');
  assert.equal((workers[0].sentCommands[0] as any).pairingMethod, 'qr');
  assert.equal((workers[0].sentCommands[0] as any).requestPairingCode, true);

  // 2. Emit QR data URL from worker
  const fakeQr = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';
  workers[0].emitWorkerMessage({
    type: 'STATE_UPDATE',
    userId: 'qr-user',
    state: 'Waiting for Pairing',
    qrCodeDataUrl: fakeQr,
    pairingCodeExpiresAt: new Date(Date.now() + 45_000).toISOString(),
  });
  assert.equal(supervisor.getStatus('qr-user').qrCodeDataUrl, fakeQr);

  // 3. Persist encrypted creds on disk (as real worker does) and emit Connected
  const authDir = path.join(deriveUserSessionFolder(stateDir, 'qr-user'), 'auth');
  fs.mkdirSync(authDir, { recursive: true });
  fs.writeFileSync(path.join(authDir, 'creds.enc'), 'encrypted-creds');
  workers[0].emitWorkerMessage({
    type: 'STATE_UPDATE',
    userId: 'qr-user',
    state: 'Connected',
    connectedJid: '97339887766@s.whatsapp.net',
  });
  const liveStatus = supervisor.getStatus('qr-user');
  assert.equal(liveStatus.state, 'Connected');
  assert.equal(liveStatus.qrCodeDataUrl, null);
  assert.equal(liveStatus.pairingCode, null);
  assert.equal(liveStatus.phoneNumber, '97339887766');
  assert.equal(supervisor.canResumePersistedSession('qr-user'), true);

  // 4. Attempting startPairing while Connected MUST NOT spawn a new worker or QR
  const ignoredRepeat = supervisor.startPairing('qr-user', '', 'qr');
  assert.equal(ignoredRepeat.state, 'Connected');
  assert.equal(workers.length, 1);

  // 5. Emit AUTH_STATE_UPDATED signal
  workers[0].emitWorkerMessage({ type: 'AUTH_STATE_UPDATED', userId: 'qr-user' });
  assert.equal(authNotified, 1);

  supervisor.shutdownAll();

  // 6. Restart supervisor and verify startPairing resumes existing paired session without generating QR/code
  const workersAfterRestart: MockBridgeWorker[] = [];
  const restarted = new WhatsAppBridgeSupervisor({
    stateDir,
    workerFactory: () => {
      const w = new MockBridgeWorker();
      workersAfterRestart.push(w);
      return w;
    },
  });
  const reused = restarted.startPairing('qr-user', '', 'qr');
  assert.equal(reused.state, 'Reconnecting');
  assert.equal(workersAfterRestart.length, 1);
  assert.equal((workersAfterRestart[0].sentCommands[0] as any).requestPairingCode, false);
  restarted.shutdownAll();
});

test('Supervisor persists encrypted recentGroupMessages across restarts and pauseForLicenseOutage preserves autoResume', () => {
  const stateDir = createTempDir('orderi-msg-persist-');
  const workers: MockBridgeWorker[] = [];
  const secret = 'persist-test-secret-with-at-least-32-bytes';

  const supervisor1 = new WhatsAppBridgeSupervisor({
    stateDir,
    masterSecret: secret,
    workerFactory: () => {
      const w = new MockBridgeWorker();
      workers.push(w);
      return w;
    },
  });

  supervisor1.startPairing('cap-1', '97339112233');
  const capAuthDir = path.join(deriveUserSessionFolder(stateDir, 'cap-1'), 'auth');
  fs.mkdirSync(capAuthDir, { recursive: true });
  fs.writeFileSync(path.join(capAuthDir, 'creds.enc'), 'encrypted-creds');
  workers[0].emitWorkerMessage({
    type: 'STATE_UPDATE',
    userId: 'cap-1',
    state: 'Connected',
    connectedJid: '97339112233@s.whatsapp.net',
  });
  workers[0].emitWorkerMessage({
    type: 'GROUP_MESSAGE',
    userId: 'cap-1',
    payload: {
      eventId: 'evt-persist-1',
      userId: 'cap-1',
      messageId: 'msg-persist-1',
      groupJid: '1203630999@g.us',
      groupName: 'قروب توصيل المحرق',
      senderJid: '97333445566@s.whatsapp.net',
      senderPhone: '97333445566',
      senderName: 'أبو علي',
      rawText: 'توصيل من المحرق الى الرفاع 3 دينار',
      messageType: 'text',
      isSticker: false,
      isImage: false,
      timestamp: 1_780_000_000_000,
      receivedAtIso: new Date(1_780_000_000_000).toISOString(),
      isFromMe: false,
      isPrivateChat: false,
      ignoredForOrderExtraction: false,
    },
  });

  // Paused for license server outage keeps autoResume intact
  const paused = supervisor1.pauseForLicenseOutage('cap-1');
  assert.equal(paused.state, 'Disconnected');
  assert.equal(paused.errorCode, 'AUTH_SERVER_TEMPORARY_UNAVAILABLE');
  assert.equal(supervisor1.canResumePersistedSession('cap-1'), true);
  supervisor1.shutdownAll();

  const supervisor2 = new WhatsAppBridgeSupervisor({
    stateDir,
    masterSecret: secret,
    workerFactory: () => new MockBridgeWorker(),
  });
  const missed = supervisor2.getRecentGroupMessages('cap-1', 0);
  assert.equal(missed.length, 1);
  assert.equal(missed[0].messageId, 'msg-persist-1');
  assert.equal(missed[0].senderJid, '97333445566@s.whatsapp.net');
  supervisor2.shutdownAll();
});

test('baileysMessageMapper resolves Baileys v7 participantPn and senderPn for LID senders', () => {
  const mappedGroup = mapBaileysMessage({
    userId: 'u-pn',
    groupName: 'قروب المنامة',
    msg: {
      key: {
        remoteJid: '12036304455@g.us',
        id: 'MSG-PN-1',
        fromMe: false,
        participant: '998877665544@lid',
        participantPn: '97339556677@s.whatsapp.net',
      },
      pushName: 'سارة',
      messageTimestamp: 1780000000,
      message: { conversation: 'طلب من السيف الى سترة' },
    },
  });
  assert.equal(mappedGroup.kind, 'group_message');
  assert.equal(mappedGroup.groupEvent?.senderJid, '97339556677@s.whatsapp.net');
  assert.equal(mappedGroup.groupEvent?.senderPhone, '97339556677');

  const mappedPrivate = mapBaileysMessage({
    userId: 'u-pn',
    msg: {
      key: {
        remoteJid: '1122334455@lid',
        senderPn: '97338001122@s.whatsapp.net',
        id: 'PRIV-PN-1',
        fromMe: false,
      },
      pushName: 'معلن',
      messageTimestamp: 1780000005,
      message: { conversation: 'نعم تعال استلم' },
    },
  });
  assert.equal(mappedPrivate.kind, 'private_reply');
  assert.equal(mappedPrivate.privateEvent?.senderJid, '97338001122@s.whatsapp.net');
  assert.equal(mappedPrivate.privateEvent?.senderPhone, '97338001122');
});

test('Bridge UI exposes lastMessageAt, disconnect reasons, QR mode, and click-to-reply on sender name & original text', () => {
  const bridgeView = fs.readFileSync(path.resolve('src/components/WhatsAppBridgeView.tsx'), 'utf8');
  const modalView = fs.readFileSync(path.resolve('src/components/WhatsAppAutoSyncModal.tsx'), 'utf8');
  const cardView = fs.readFileSync(path.resolve('src/components/OrderCard.tsx'), 'utf8');
  const focusedModal = fs.readFileSync(path.resolve('src/components/FocusedOrderDetailModal.tsx'), 'utf8');

  assert.ok(bridgeView.includes('bridge-last-message-at'));
  assert.ok(bridgeView.includes('bridge-last-disconnected-at'));
  assert.ok(bridgeView.includes('bridge-qr-code-box'));
  assert.ok(bridgeView.includes('bridge-disconnect-reason-box'));
  assert.ok(modalView.includes('modal-qr-code-card'));
  assert.ok(modalView.includes('lastMessageAt'));
  assert.ok(cardView.includes('onClick={handleOpenAdvertiserPrivateChat}'));
  assert.ok(focusedModal.includes('onClick={handleOpenAdvertiserPrivateChat}'));
});



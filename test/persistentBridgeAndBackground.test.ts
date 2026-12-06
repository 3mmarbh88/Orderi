import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  markAuthenticatedSession,
  clearAuthenticatedSession,
  hasPersistedActiveSession,
  setBackgroundModeActive,
  isBackgroundModeActive,
  type StorageLike,
} from '../src/utils/persistentSessionManager';
import { requestBiometricConfirmationForBridgeDisconnect } from '../src/utils/bridgeDisconnectGuard';
import {
  WhatsAppBridgeSupervisor,
  type BridgeWorkerHandle,
} from '../src/server/bridge/bridgeSupervisor';

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => (map.has(k) ? map.get(k)! : null),
    setItem: (k, v) => {
      map.set(k, String(v));
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

test('persistentSessionManager: fresh install requires login, active session skips second login, explicit logout resets gate', () => {
  const storage = createMemoryStorage();

  // 1. Fresh install with no token/user -> must open login screen
  assert.equal(
    hasPersistedActiveSession({ storage, hasValidCredentials: () => false }),
    false
  );

  // 2. After login + activating background mode -> reload stays authenticated
  markAuthenticatedSession(storage);
  setBackgroundModeActive(true, storage);
  assert.equal(isBackgroundModeActive(storage), true);
  assert.equal(
    hasPersistedActiveSession({ storage, hasValidCredentials: () => true }),
    true
  );

  // 3. Explicit logout -> clears persistent session and background mode
  clearAuthenticatedSession(storage);
  assert.equal(isBackgroundModeActive(storage), false);
  assert.equal(
    hasPersistedActiveSession({ storage, hasValidCredentials: () => true }),
    false
  );
  assert.equal(
    hasPersistedActiveSession({ storage, hasValidCredentials: () => false }),
    false
  );
});

test('bridgeDisconnectGuard: fails closed on cancelled or failed fingerprint and allows only on verified fingerprint with zero vibration', async () => {
  let stopVibCalls = 0;
  let silentWindowCalls = 0;

  // Case 1: Cancelled by user -> denied
  const cancelled = await requestBiometricConfirmationForBridgeDisconnect({
    stopVibration: () => {
      stopVibCalls += 1;
    },
    markSilentWindow: () => {
      silentWindowCalls += 1;
    },
    authenticate: async () => ({
      success: false,
      cancelled: true,
      error: 'تم الإلغاء',
    }),
  });
  assert.equal(cancelled.allowed, false);
  assert.equal(cancelled.cancelled, true);
  assert.ok(cancelled.error && cancelled.error.includes('بقي حساب'));
  assert.ok(stopVibCalls >= 2);
  assert.ok(silentWindowCalls >= 2);

  // Case 2: Failed / unavailable sensor -> denied
  const failed = await requestBiometricConfirmationForBridgeDisconnect({
    stopVibration: () => {},
    markSilentWindow: () => {},
    authenticate: async () => ({
      success: false,
      error: 'لم تتطابق بصمة الإصبع',
    }),
  });
  assert.equal(failed.allowed, false);
  assert.equal(failed.error, 'لم تتطابق بصمة الإصبع');

  // Case 3: Hardware/WebAuthn fingerprint verified -> allowed
  const verified = await requestBiometricConfirmationForBridgeDisconnect({
    stopVibration: () => {},
    markSilentWindow: () => {},
    authenticate: async (mode) => {
      assert.equal(mode, 'fingerprint');
      return { success: true };
    },
  });
  assert.equal(verified.allowed, true);
});

test('WhatsAppBridgeSupervisor: shutdownAll preserves autoResume in meta.json so session auto-restores after restart', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orderi-bridge-persist-'));
  let workerSpawns = 0;

  const createMockWorker = (): BridgeWorkerHandle => {
    workerSpawns += 1;
    let messageHandler: ((msg: any) => void) | null = null;
    let exitHandler: ((code: number | null, signal: string | null) => void) | null = null;
    return {
      send: (msg: any) => {
        if (msg.type === 'INIT_AND_START') {
          queueMicrotask(() => {
            messageHandler?.({
              type: 'STATE_UPDATE',
              state: 'Connected',
              phoneNumber: '97333001122',
              connectedJid: '97333001122@s.whatsapp.net',
            });
          });
        }
      },
      onMessage: (cb) => {
        messageHandler = cb;
      },
      onExit: (cb) => {
        exitHandler = cb;
      },
      kill: () => {
        // Simulate real worker emitting exit when SIGTERM arrives during shutdownAll
        exitHandler?.(0, 'SIGTERM');
      },
    };
  };

  try {
    const sup1 = new WhatsAppBridgeSupervisor({
      stateDir: tmpDir,
      masterSecret: 'test-secret-0123456789abcdef0123456789',
      workerFactory: createMockWorker,
    });
    sup1.markUserLicensed('captain-1', Date.now() + 24 * 60 * 60 * 1000);
    sup1.startPairing('captain-1', '97333001122');
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(sup1.getStatus('captain-1').state, 'Connected');

    // Ensure auth directory exists (normally created by Baileys encrypted auth adapter)
    const sessionsDir = path.join(tmpDir, 'sessions');
    for (const folder of fs.readdirSync(sessionsDir)) {
      fs.mkdirSync(path.join(sessionsDir, folder, 'auth'), { recursive: true });
    }

    // Graceful server shutdown must NOT overwrite autoResume=false in meta.json
    sup1.shutdownAll();

    // New supervisor instance simulating backend restart
    const sup2 = new WhatsAppBridgeSupervisor({
      stateDir: tmpDir,
      masterSecret: 'test-secret-0123456789abcdef0123456789',
      workerFactory: createMockWorker,
    });
    const resumed = sup2.restorePersistedSessions({ requireValidLicense: true });
    assert.equal(resumed, 1, 'Expected connected WhatsApp Bridge session to auto-resume after restart');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(sup2.getStatus('captain-1').state, 'Connected');
    assert.ok(workerSpawns >= 2);
    sup2.shutdownAll();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Regression: App.tsx never auto-disconnects Bridge in lifecycle effect and all Bridge disconnect UIs enforce fingerprint guard', () => {
  const appSource = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8');
  assert.equal(
    /if\s*\(\s*!isActivated\s*\)\s*void\s*orderiBridgeClient\.disconnect/.test(appSource),
    false,
    'App.tsx must never auto-disconnect WhatsApp Bridge when !isActivated'
  );

  const bridgeViewSource = fs.readFileSync(
    path.resolve('src/components/WhatsAppBridgeView.tsx'),
    'utf8'
  );
  assert.ok(
    bridgeViewSource.includes('requestBiometricConfirmationForBridgeDisconnect'),
    'WhatsAppBridgeView must require fingerprint verification before disconnecting Bridge'
  );

  const autoSyncModalSource = fs.readFileSync(
    path.resolve('src/components/WhatsAppAutoSyncModal.tsx'),
    'utf8'
  );
  assert.ok(
    autoSyncModalSource.includes('requestBiometricConfirmationForBridgeDisconnect'),
    'WhatsAppAutoSyncModal must require fingerprint verification before disconnecting Bridge'
  );
  assert.ok(
    autoSyncModalSource.includes('modal-bridge-disconnect-biometric-error'),
    'WhatsAppAutoSyncModal must show inline biometric feedback if fingerprint check fails or cancels'
  );
});

test('Header quick-actions bar is hidden by default and toggles via top app icon with all three actions', () => {
  const headerSource = fs.readFileSync(path.resolve('src/components/Header.tsx'), 'utf8');

  assert.ok(
    /useState\(false\)/.test(headerSource) &&
      headerSource.includes('const [isQuickActionBarOpen, setIsQuickActionBarOpen] = useState(false);'),
    'Header quick-actions bar must start hidden (false) by default'
  );
  assert.ok(
    headerSource.includes('data-testid="header-app-logo-toggle"'),
    'Header top app icon button must expose toggle testid'
  );
  assert.ok(
    headerSource.includes('setIsQuickActionBarOpen((prev) => !prev)'),
    'Header top app icon must toggle quick-actions bar open and closed'
  );
  assert.ok(
    headerSource.includes('id="header-quick-actions-bar"') &&
      headerSource.includes('data-testid="quick-action-gps"') &&
      headerSource.includes('data-testid="quick-action-whatsapp"') &&
      headerSource.includes('data-testid="quick-action-mark-all-read"'),
    'Header quick-actions bar must contain GPS location, WhatsApp link/notifications, and mark-all-read controls'
  );
});


import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  AUTH_ENTRY_SILENT_VIBRATION_MS,
  isAuthEntryVibrationSuppressed,
  markAuthEntrySilentWindow,
  resetAuthEntrySilentWindow,
} from '../src/utils/authEntryVibrationGuard';

test('authEntryVibrationGuard suppresses vibration during login/entry window and re-enables afterwards', () => {
  resetAuthEntrySilentWindow();
  assert.equal(isAuthEntryVibrationSuppressed(10_000), false);

  const until = markAuthEntrySilentWindow(10_000);
  assert.equal(until, 10_000 + AUTH_ENTRY_SILENT_VIBRATION_MS);
  assert.equal(isAuthEntryVibrationSuppressed(10_000), true);
  assert.equal(isAuthEntryVibrationSuppressed(10_000 + AUTH_ENTRY_SILENT_VIBRATION_MS - 1), true);
  assert.equal(isAuthEntryVibrationSuppressed(10_000 + AUTH_ENTRY_SILENT_VIBRATION_MS), false);

  // Calling again with an earlier expiration must never shorten an active silent window
  markAuthEntrySilentWindow(10_000, 5000);
  markAuthEntrySilentWindow(10_000, 1000);
  assert.equal(isAuthEntryVibrationSuppressed(14_999), true);
  assert.equal(isAuthEntryVibrationSuppressed(15_000), false);

  resetAuthEntrySilentWindow();
  assert.equal(isAuthEntryVibrationSuppressed(10_000), false);
});

test('FaceBiometricModal does not trigger vibration on face match or phone biometric fallback', () => {
  const filePath = path.resolve(process.cwd(), 'src/components/FaceBiometricModal.tsx');
  const source = fs.readFileSync(filePath, 'utf8');

  assert.equal(
    source.includes('triggerCustomVibration'),
    false,
    'FaceBiometricModal must not import or call triggerCustomVibration',
  );
  assert.equal(
    /navigator\.vibrate\s*\(/.test(source),
    false,
    'FaceBiometricModal must not invoke navigator.vibrate',
  );
  assert.equal(
    source.includes('stopActiveVibrationFeedback'),
    true,
    'FaceBiometricModal should cancel any active vibration feedback on confirmation',
  );
});

test('AuthModal does not trigger vibration on fingerprint or standard Orderi login', () => {
  const filePath = path.resolve(process.cwd(), 'src/components/AuthModal.tsx');
  const source = fs.readFileSync(filePath, 'utf8');

  assert.equal(
    source.includes('triggerCustomVibration'),
    false,
    'AuthModal must not invoke triggerCustomVibration',
  );
  assert.equal(
    /navigator\.vibrate\s*\(/.test(source),
    false,
    'AuthModal must not invoke navigator.vibrate during fingerprint or login',
  );
  assert.equal(
    source.includes('stopActiveVibrationFeedback'),
    true,
    'AuthModal should stop active vibration feedback during login and biometric auth',
  );
});

test('App gates order-entry vibration with authEntryVibrationGuard and loads initial radar silently', () => {
  const filePath = path.resolve(process.cwd(), 'src/App.tsx');
  const source = fs.readFileSync(filePath, 'utf8');

  assert.equal(source.includes('isAuthEntryVibrationSuppressed()'), true);
  assert.equal(source.includes('void refreshRadar(true);'), true);
  assert.equal(source.includes('markAuthEntrySilentWindow()'), true);
});

test('triggerCustomVibration obeys authEntryVibrationGuard unless explicitly bypassed by settings test', async () => {
  const { triggerCustomVibration } = await import('../src/utils/sound');
  resetAuthEntrySilentWindow();
  markAuthEntrySilentWindow(Date.now(), 5000);

  const blockedDuration = triggerCustomVibration('urgent', 3, true);
  assert.equal(blockedDuration, 0, 'Vibration must return 0 ms while auth entry silent window is active');

  const manualTestDuration = triggerCustomVibration('standard', 2, false, { bypassAuthSilentWindow: true });
  assert.ok(manualTestDuration > 0, 'Manual settings vibration preview should still work when explicitly bypassed');

  resetAuthEntrySilentWindow();
});

test('backgroundManager and OrderCard suppress vibration while auth entry silent window is active', () => {
  const bgSource = fs.readFileSync(path.resolve(process.cwd(), 'src/utils/backgroundManager.ts'), 'utf8');
  assert.equal(bgSource.includes('isAuthEntryVibrationSuppressed'), true);

  const cardSource = fs.readFileSync(path.resolve(process.cwd(), 'src/components/OrderCard.tsx'), 'utf8');
  assert.equal(cardSource.includes('isAuthEntryVibrationSuppressed'), true);
});


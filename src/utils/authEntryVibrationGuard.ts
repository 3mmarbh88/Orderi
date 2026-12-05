/**
 * Suppresses automatic vibration during authentication and initial app entry
 * so biometric verification (Face ID / phone biometric / fingerprint) and
 * signing into Orderi always complete without triggering device vibration.
 */

export const AUTH_ENTRY_SILENT_VIBRATION_MS = 3500;

let silentVibrationUntilMs = 0;

export function markAuthEntrySilentWindow(
  nowMs: number = Date.now(),
  durationMs: number = AUTH_ENTRY_SILENT_VIBRATION_MS,
): number {
  const safeDuration = Math.max(0, durationMs);
  const nextUntil = nowMs + safeDuration;
  if (nextUntil > silentVibrationUntilMs) {
    silentVibrationUntilMs = nextUntil;
  }
  return silentVibrationUntilMs;
}

export function isAuthEntryVibrationSuppressed(nowMs: number = Date.now()): boolean {
  return nowMs < silentVibrationUntilMs;
}

export function resetAuthEntrySilentWindow(): void {
  silentVibrationUntilMs = 0;
}

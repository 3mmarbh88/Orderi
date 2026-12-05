import {
  authenticateWithBiometrics,
  type BiometricRuntimeDeps,
} from './authManager';
import OrderiBiometric from '../native/orderiBiometric';
import { stopActiveVibrationFeedback } from './sound';
import { markAuthEntrySilentWindow } from './authEntryVibrationGuard';

export interface BridgeDisconnectVerificationResult {
  allowed: boolean;
  cancelled?: boolean;
  error?: string;
}

export interface BridgeDisconnectGuardDeps {
  authenticate?: typeof authenticateWithBiometrics;
  biometricDeps?: BiometricRuntimeDeps;
  stopVibration?: () => void;
  markSilentWindow?: () => void;
}

/**
 * Enforces real hardware/platform fingerprint verification before allowing
 * WhatsApp Bridge account disconnection ("فصل الحساب").
 *
 * - Strictly fails closed if biometric verification is unavailable, fails, or is cancelled.
 * - Guarantees zero vibration before, during, and immediately after verification.
 */
export async function requestBiometricConfirmationForBridgeDisconnect(
  deps?: BridgeDisconnectGuardDeps
): Promise<BridgeDisconnectVerificationResult> {
  const silenceVibration = () => {
    try {
      (deps?.stopVibration ?? stopActiveVibrationFeedback)();
    } catch {
      // Ignore vibration cancellation failures
    }
    try {
      (deps?.markSilentWindow ?? markAuthEntrySilentWindow)();
    } catch {
      // Ignore silent window marker errors
    }
  };

  silenceVibration();

  const effectiveBiometricDeps: BiometricRuntimeDeps = {
    ...deps?.biometricDeps,
    nativeAuthenticate:
      deps?.biometricDeps?.nativeAuthenticate ??
      (() =>
        OrderiBiometric.authenticate({
          title: 'تأكيد فصل حساب WhatsApp Bridge',
          subtitle: 'التحقق ببصمة الإصبع مطلوب',
          description: 'ضع إصبعك على مستشعر البصمة لتأكيد فصل حساب واتساب نهائياً.',
          negativeButtonText: 'إلغاء',
        })),
  };

  const authFn = deps?.authenticate ?? authenticateWithBiometrics;

  try {
    const result = await authFn('fingerprint', effectiveBiometricDeps);
    silenceVibration();

    if (result && result.success === true) {
      return { allowed: true };
    }

    if (result?.cancelled) {
      return {
        allowed: false,
        cancelled: true,
        error: 'تم إلغاء التحقق بالبصمة — بقي حساب WhatsApp Bridge متصلاً.',
      };
    }

    return {
      allowed: false,
      cancelled: false,
      error:
        result?.error ||
        'لم يتم التحقق من بصمة الإصبع. لا يمكن فصل حساب WhatsApp Bridge بدون بصمة مطابقة.',
    };
  } catch (err: any) {
    silenceVibration();
    return {
      allowed: false,
      cancelled: false,
      error:
        err?.message ||
        'تعذر إتمام التحقق بالبصمة — بقي حساب WhatsApp Bridge متصلاً.',
    };
  }
}

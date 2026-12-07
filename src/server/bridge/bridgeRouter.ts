import express from 'express';
import { WhatsAppBridgeSupervisor } from './bridgeSupervisor';
import { signBridgeToken, verifyBridgeToken } from './whatsappBridgeCrypto';

export interface AuthenticatedBridgeRequest extends express.Request {
  bridgeUserId?: string;
}

export function extractBearerToken(req: express.Request): string {
  const header = String(req.headers.authorization || '').trim();
  if (header.toLowerCase().startsWith('bearer ')) {
    return header.slice(7).trim();
  }
  const alt = req.headers['x-bridge-token'];
  return typeof alt === 'string' ? alt.trim() : '';
}

export type OrderiSessionResolver = (req: express.Request) => Promise<string | null>;

export function createBridgeRouter(
  supervisor: WhatsAppBridgeSupervisor,
  resolveOrderiSession?: OrderiSessionResolver,
  isUserLicensed?: (userId: string) => Promise<boolean>
): express.Router {
  const router = express.Router();

  // A Bridge token is issued only after validating the user's real Orderi session.
  // Never trust a userId supplied by the client as proof of identity.
  router.post('/auth/session', async (req, res) => {
    try {
      if (!resolveOrderiSession) {
        return res.status(503).json({
          success: false,
          errorCode: 'ORDERI_AUTH_NOT_CONFIGURED',
          error: 'التحقق من جلسة حساب Orderi غير مهيأ على خدمة الربط.',
        });
      }

      const authenticatedUserId = await resolveOrderiSession(req);
      if (!authenticatedUserId) {
        return res.status(401).json({
          success: false,
          errorCode: 'ORDERI_AUTH_REQUIRED',
          error: 'يرجى تسجيل الدخول إلى حساب Orderi أولاً.',
        });
      }

      const requestedUserId = String(req.body?.userId || '').trim();
      if (requestedUserId && requestedUserId !== authenticatedUserId) {
        return res.status(403).json({
          success: false,
          errorCode: 'ORDERI_USER_MISMATCH',
          error: 'معرف المستخدم لا يطابق حساب Orderi المسجل.',
        });
      }

      const bridgeToken = signBridgeToken(authenticatedUserId, supervisor.masterSecret);
      const status = supervisor.getStatus(authenticatedUserId);
      return res.json({
        success: true,
        bridgeToken,
        userId: authenticatedUserId,
        status,
      });
    } catch {
      return res.status(500).json({
        success: false,
        error: 'تعذر التحقق من جلسة Orderi وإصدار جلسة WhatsApp Bridge.',
      });
    }
  });

  // Require valid signed user-scoped token on all Bridge operations
  const requireBridgeAuth: express.RequestHandler = async (req: AuthenticatedBridgeRequest, res, next) => {
    const token = extractBearerToken(req);
    const verified = verifyBridgeToken(token, supervisor.masterSecret);
    if (!verified.valid || !verified.userId) {
      return res.status(401).json({
        success: false,
        errorCode: 'UNAUTHORIZED_BRIDGE_SESSION',
        error: 'يتطلب التحقق من هوية المستخدم للوصول إلى جلسة WhatsApp Bridge الخاصة به.',
      });
    }

    if (isUserLicensed && !(await isUserLicensed(verified.userId))) {
      return res.status(401).json({
        success: false,
        errorCode: 'OFFICIAL_LICENSE_REQUIRED',
        error: 'يجب اعتماد ترخيص Orderi الرسمي للوصول إلى WhatsApp Bridge.',
      });
    }

    const requestedUser = String(req.body?.userId || req.query?.userId || '').trim();
    if (requestedUser && requestedUser !== verified.userId) {
      return res.status(403).json({
        success: false,
        errorCode: 'FORBIDDEN_CROSS_USER_ACCESS',
        error: 'ممنوع الوصول إلى جلسة واتساب الخاصة بمستخدم آخر.',
      });
    }

    req.bridgeUserId = verified.userId;
    next();
  };

  // Lightweight liveness endpoint for Cloud Run keep-alive heartbeats (no sensitive session data exposed)
  router.get('/ping', (_req, res) => {
    const health = supervisor.getHealthSummary();
    return res.json({
      ok: true,
      serverTime: Date.now(),
      ...health,
    });
  });

  router.get('/keepalive', requireBridgeAuth, (req: AuthenticatedBridgeRequest, res) => {
    let status = supervisor.getStatus(req.bridgeUserId!);
    if (status.state === 'Disconnected' && supervisor.canResumePersistedSession(req.bridgeUserId!)) {
      status = supervisor.resumeSession(req.bridgeUserId!);
    }
    return res.json({
      ok: true,
      state: status.state,
      messageIngestionActive: status.messageIngestionActive,
      serverTime: Date.now(),
    });
  });

  router.get('/session', requireBridgeAuth, (req: AuthenticatedBridgeRequest, res) => {
    let status = supervisor.getStatus(req.bridgeUserId!);
    // Persisted sessions are resumed only after the caller has received a fresh, licensed Bridge token
    // AND the session was previously paired (autoResume === true).
    if (status.state === 'Disconnected' && supervisor.canResumePersistedSession(req.bridgeUserId!)) {
      status = supervisor.resumeSession(req.bridgeUserId!);
    }
    return res.json({ success: true, status });
  });

  router.post('/session/connect', requireBridgeAuth, (req: AuthenticatedBridgeRequest, res) => {
    const phoneNumber = String(req.body?.phoneNumber || '').trim();
    const pairingMethod = req.body?.pairingMethod === 'qr' ? 'qr' : 'pairing_code';
    console.info(`[Orderi Bridge] Pairing request received (method=${pairingMethod}).`);
    const status = supervisor.startPairing(req.bridgeUserId!, phoneNumber, pairingMethod);
    console.info(`[Orderi Bridge] Pairing request accepted; initial state=${status.state}; errorCode=${status.errorCode || 'none'}.`);
    return res.json({ success: true, status });
  });

  router.post('/session/reconnect', requireBridgeAuth, (req: AuthenticatedBridgeRequest, res) => {
    const status = supervisor.reconnect(req.bridgeUserId!);
    return res.json({ success: true, status });
  });

  router.post('/session/disconnect', requireBridgeAuth, async (req: AuthenticatedBridgeRequest, res) => {
    const logout = req.body?.logout !== false;
    const status = await supervisor.disconnect(req.bridgeUserId!, logout);
    return res.json({ success: true, status });
  });

  router.get('/messages/since', requireBridgeAuth, (req: AuthenticatedBridgeRequest, res) => {
    const after = Number(req.query?.after || 0);
    const messages = supervisor.getRecentGroupMessages(
      req.bridgeUserId!,
      Number.isFinite(after) ? after : 0
    );
    return res.json({ success: true, messages });
  });

  router.post('/messages/mark-groups-read', requireBridgeAuth, async (req: AuthenticatedBridgeRequest, res) => {
    try {
      const result = await supervisor.markRecentGroupsRead(req.bridgeUserId!);
      return res.status(result.success || result.markedCount > 0 ? 200 : 422).json(result);
    } catch {
      return res.status(500).json({ success: false, markedCount: 0, skippedCount: 0, groupsAttempted: 0,
        errorCode: 'BRIDGE_MARK_READ_ERROR',
        errorMessage: 'حدث خطأ داخلي أثناء تعليم مجموعات واتساب كمقروءة عبر Bridge.' });
    }
  });

  router.post('/outreach/send', requireBridgeAuth, async (req: AuthenticatedBridgeRequest, res) => {
    try {
      const {
        orderId,
        operationId,
        targetJid,
        senderPhone,
        groupJid,
        originalMessageId,
        originalSenderName,
        originalMessageText,
        sourceMessageTimestamp,
        message,
      } = req.body || {};

      if (!orderId || !message) {
        return res.status(400).json({
          success: false,
          errorCode: 'INVALID_OUTREACH_PAYLOAD',
          errorMessage: 'بيانات الطلب أو رسالة القبول ناقصة.',
        });
      }

      const result = await supervisor.sendPrivateMessage(req.bridgeUserId!, {
        orderId: String(orderId),
        operationId: String(operationId || `op-${orderId}`),
        targetJid: targetJid ? String(targetJid) : undefined,
        senderPhone: senderPhone ? String(senderPhone) : undefined,
        groupJid: groupJid ? String(groupJid) : undefined,
        originalMessageId: originalMessageId ? String(originalMessageId) : undefined,
        originalSenderName: originalSenderName ? String(originalSenderName) : undefined,
        originalMessageText: originalMessageText ? String(originalMessageText) : undefined,
        sourceMessageTimestamp: Number.isFinite(Number(sourceMessageTimestamp)) ? Number(sourceMessageTimestamp) : undefined,
        message: String(message),
      });

      return res.status(result.success ? 200 : 422).json(result);
    } catch {
      return res.status(500).json({
        success: false,
        errorCode: 'BRIDGE_OUTREACH_ERROR',
        errorMessage: 'حدث خطأ داخلي في خدمة WhatsApp Bridge أثناء إرسال رسالة القبول.',
      });
    }
  });

  return router;
}

import express, { Request, Response, NextFunction } from 'express';
import http from 'http';
import { WhatsAppBridgeSupervisor } from './src/server/bridge/bridgeSupervisor';
import { createBridgeRouter } from './src/server/bridge/bridgeRouter';
import { BridgeWsHub } from './src/server/bridge/bridgeWsServer';
import {
  BridgeBackupController,
  restoreBridgeStateFromSupabase,
  startBridgeStateBackup,
  supabaseApiHeaders,
} from './src/server/bridge/supabaseStateBackup';

async function startBridgeService(): Promise<void> {
  const port = Number(process.env.PORT || 10000);
  const encryptionSecret = process.env.WHATSAPP_BRIDGE_SECRET || '';
  const supabaseSecret = process.env.SUPABASE_SECRET_KEY || '';
  const supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  const supabaseUrl = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const stateDir = process.env.WHATSAPP_BRIDGE_STATE_DIR || '/tmp/whatsapp-bridge';
  const bucket = process.env.WHATSAPP_BRIDGE_STORAGE_BUCKET || 'orderi-bridge-state';

  if (!supabaseUrl || !supabaseSecret) {
    throw new Error('SUPABASE_URL and SUPABASE_SECRET_KEY are required by Orderi Bridge.');
  }
  if (Buffer.byteLength(encryptionSecret, 'utf8') < 32) {
    throw new Error('WHATSAPP_BRIDGE_SECRET must contain at least 32 bytes.');
  }

  const restored = await restoreBridgeStateFromSupabase({
    stateDir,
    supabaseUrl,
    supabaseSecretKey: supabaseSecret,
    supabaseServiceRoleKey,
    encryptionSecret,
    bucket,
  });
  console.log(
    `[Orderi Bridge] Supabase state restore: ${restored.restored ? restored.fileCount + ' file(s)' : 'no remote snapshot'}.`
  );

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '256kb' }));

  const allowedOrigins = (process.env.BRIDGE_ALLOWED_ORIGINS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);

  app.use((req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (origin && allowedOrigins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  let supervisorRef: WhatsAppBridgeSupervisor | null = null;
  const authServerBaseUrl = (process.env.ORDERI_AUTH_SERVER_URL || 'https://orderi-server.onrender.com').replace(/\/+$/, '');

  async function resolveViaOrderiAuthServer(sessionToken: string): Promise<string | null> {
    try {
      const response = await fetch(`${authServerBaseUrl}/api/auth/subscription`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${sessionToken}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) return null;
      const payload = (await response.json()) as {
        active?: boolean;
        subscription?: { user_id?: string; expires_at?: string };
        user?: { id?: string };
      };
      const expiresAtMs = payload?.subscription?.expires_at ? Date.parse(payload.subscription.expires_at) : null;
      const active =
        payload?.active === true && (!expiresAtMs || (Number.isFinite(expiresAtMs) && expiresAtMs > Date.now()));
      const userId = String(payload?.subscription?.user_id || payload?.user?.id || '').trim();
      if (!active || !userId) return null;
      supervisorRef?.markUserLicensed(userId, expiresAtMs);
      console.info('[Orderi Bridge] Orderi auth validated via auth server fallback.');
      return userId;
    } catch {
      return null;
    }
  }

  async function resolveOrderiUser(req: Request): Promise<string | null> {
    const authHeader = String(req.headers.authorization || '');
    if (!authHeader.toLowerCase().startsWith('bearer ')) {
      console.warn('[Orderi Bridge] Orderi auth rejected: missing bearer session token.');
      return null;
    }
    const sessionToken = authHeader.slice(7).trim();
    if (!sessionToken || sessionToken.length > 4096) {
      console.warn('[Orderi Bridge] Orderi auth rejected: bearer session token is empty or malformed.');
      return null;
    }

    // Never log the bearer token or include it in diagnostics.
    // Data API requests send sb_secret keys only as apikey; legacy JWT keys
    // retain their Authorization Bearer header for backward compatibility.
    const headers = {
      ...supabaseApiHeaders(supabaseSecret),
      Accept: 'application/json',
    };

    try {
      const sessionUrl = new URL(`${supabaseUrl}/rest/v1/auth_sessions`);
      sessionUrl.searchParams.set('token', `eq.${sessionToken}`);
      sessionUrl.searchParams.set('select', 'captain_id,expires_at');
      sessionUrl.searchParams.set('limit', '1');

      const sessionResponse = await fetch(sessionUrl, { headers });
      if (!sessionResponse.ok) {
        console.error(`[Orderi Bridge] Orderi auth lookup failed: auth_sessions returned HTTP ${sessionResponse.status}.`);
        return resolveViaOrderiAuthServer(sessionToken);
      }
      const sessions = await sessionResponse.json() as Array<{ captain_id?: string; expires_at?: string }>;
      const session = sessions[0];
      if (!session) {
        const fallbackUserId = await resolveViaOrderiAuthServer(sessionToken);
        if (fallbackUserId) return fallbackUserId;
        console.warn('[Orderi Bridge] Orderi auth rejected: no matching auth_sessions row in configured Supabase project.');
        return null;
      }
      if (!session.captain_id || !session.expires_at) {
        console.warn('[Orderi Bridge] Orderi auth rejected: auth_sessions row is missing captain_id or expires_at.');
        return null;
      }
      const expiresAt = Date.parse(session.expires_at);
      if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
        console.warn('[Orderi Bridge] Orderi auth rejected: matching auth_sessions row is expired or has an invalid expires_at.');
        return null;
      }

      const captainUrl = new URL(`${supabaseUrl}/rest/v1/captains`);
      captainUrl.searchParams.set('id', `eq.${session.captain_id}`);
      captainUrl.searchParams.set('select', 'id,is_active');
      captainUrl.searchParams.set('limit', '1');
      let captainResponse = await fetch(captainUrl, { headers });

      // The canonical Orderi schema does not define is_active. Prefer the
      // richer account-state check when the deployed database has that column,
      // but fall back to the canonical id-only lookup when PostgREST rejects it.
      if (captainResponse.status === 400) {
        console.warn('[Orderi Bridge] Captain is_active lookup unavailable (HTTP 400); retrying with canonical id-only lookup.');
        captainUrl.searchParams.set('select', 'id');
        captainResponse = await fetch(captainUrl, { headers });
      }
      if (!captainResponse.ok) {
        console.error(`[Orderi Bridge] Orderi auth lookup failed: captains returned HTTP ${captainResponse.status}.`);
        return resolveViaOrderiAuthServer(sessionToken);
      }
      const captains = await captainResponse.json() as Array<{ id?: string; is_active?: boolean }>;
      const captain = captains[0];
      if (!captain?.id) {
        console.warn('[Orderi Bridge] Orderi auth rejected: no captain row matches the session captain_id.');
        return null;
      }
      if (captain.is_active === false) {
        console.warn('[Orderi Bridge] Orderi auth rejected: captain account is inactive.');
        return null;
      }
      const captainId = String(captain.id);
      supervisorRef?.markUserLicensed(captainId, expiresAt);
      console.info('[Orderi Bridge] Orderi auth validated successfully.');
      return captainId;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown network error';
      console.error('[Orderi Bridge] Orderi auth lookup threw an error:', message);
      return resolveViaOrderiAuthServer(sessionToken);
    }
  }

  function rateLimit(maxRequests: number, windowMs: number) {
    const hits = new Map<string, { count: number; resetAt: number }>();
    return (req: Request, res: Response, next: NextFunction) => {
      const key = req.socket.remoteAddress || 'unknown';
      const now = Date.now();
      const current = hits.get(key);
      if (!current || current.resetAt <= now) {
        hits.set(key, { count: 1, resetAt: now + windowMs });
        return next();
      }
      current.count += 1;
      if (current.count > maxRequests) {
        res.setHeader('Retry-After', String(Math.ceil((current.resetAt - now) / 1000)));
        return res.status(429).json({
          success: false,
          errorCode: 'RATE_LIMITED',
          error: 'طلبات كثيرة؛ يرجى الانتظار قليلاً ثم المحاولة مجدداً.',
        });
      }
      next();
    };
  }

  let bridgeWsHub: BridgeWsHub | null = null;
  let stateBackupController: BridgeBackupController | null = null;
  const supervisor = new WhatsAppBridgeSupervisor({
    stateDir,
    masterSecret: encryptionSecret,
    events: {
      onStatusChange: (userId, status) => bridgeWsHub?.broadcastStatus(userId, status),
      onGroupMessage: (userId, event) => {
        bridgeWsHub?.broadcastGroupMessage(userId, event);
        // Persist the encrypted replay buffer soon after each inbound group message.
        // This narrows the loss window on ephemeral hosts such as Render Free.
        stateBackupController?.triggerDebounced(750);
      },
      onPrivateReply: (userId, event) => bridgeWsHub?.broadcastPrivateReply(userId, event),
      onSessionExpired: (userId, reason) => bridgeWsHub?.broadcastSessionExpired(userId, reason),
      onAuthStateUpdated: () => stateBackupController?.triggerDebounced(400),
    },
  });
  supervisorRef = supervisor;

  app.get('/api/bridge/health', (_req, res) => {
    const bridge = supervisor.getHealthSummary();
    const whatsappState =
      bridge.connectedSessions > 0
        ? 'connected'
        : bridge.reconnectingSessions > 0
        ? 'reconnecting'
        : bridge.totalSessions > 0
        ? 'disconnected'
        : 'not_paired';

    res.json({
      status: 'ok',
      service: 'orderi-bridge',
      timestamp: new Date().toISOString(),
      persistentStateConfigured: true,
      stateStorage: 'supabase-encrypted',
      whatsapp: {
        state: whatsappState,
        totalSessions: bridge.totalSessions,
        connectedSessions: bridge.connectedSessions,
        reconnectingSessions: bridge.reconnectingSessions,
      },
    });
  });

  app.use('/api/bridge/auth/session', rateLimit(12, 60_000));
  app.use('/api/bridge/session/connect', rateLimit(12, 10 * 60_000));
  app.use('/api/bridge', createBridgeRouter(supervisor, resolveOrderiUser));

  const server = http.createServer(app);
  bridgeWsHub = new BridgeWsHub(server, supervisor);
  stateBackupController = startBridgeStateBackup({
    stateDir,
    supabaseUrl,
    supabaseSecretKey: supabaseSecret,
    supabaseServiceRoleKey,
    encryptionSecret,
    bucket,
    intervalMs: 15_000,
  });
  const stopStateBackup = stateBackupController;

  server.listen(port, '0.0.0.0', () => {
    console.log(`[Orderi Bridge] Listening on 0.0.0.0:${port}`);
    try {
      const restoredCount = supervisor.restorePersistedSessions();
      console.log(`[Orderi Bridge] Restored ${restoredCount} persisted WhatsApp session(s).`);
    } catch {
      console.error('[Orderi Bridge] Failed to restore persisted WhatsApp sessions.');
    }
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    supervisor.shutdownAll();
    bridgeWsHub?.close();
    void stopStateBackup().finally(() => {
      server.close(() => process.exit(0));
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

startBridgeService().catch((error) => {
  const message = error instanceof Error ? error.message : 'Unknown startup error';
  console.error('[Orderi Bridge] Startup failed:', message);
  process.exit(1);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  restoreBridgeStateFromSupabase,
  storageAuthHeaders,
  supabaseApiHeaders,
} from '../src/server/bridge/supabaseStateBackup';
import { encryptBridgePayload } from '../src/server/bridge/whatsappBridgeCrypto';

const secretKey = 'sb_secret_test-key';
const serviceRoleJwt = 'eyJhbGci.eyJzdWIi.signature';

test('Storage uses opaque secret key as apikey and legacy service role JWT as Bearer', () => {
  assert.deepEqual(storageAuthHeaders(secretKey, serviceRoleJwt), {
    apikey: secretKey,
    Authorization: `Bearer ${serviceRoleJwt}`,
  });
});

test('Storage rejects opaque secret key without a legacy JWT', () => {
  assert.throws(
    () => storageAuthHeaders(secretKey),
    /SUPABASE_SERVICE_ROLE_KEY must be a legacy service_role JWT/
  );
});

test('Data API requests do not send opaque secret keys as Bearer JWTs', () => {
  assert.deepEqual(supabaseApiHeaders(secretKey), { apikey: secretKey });
});

test('Legacy JWT keys remain supported for Storage and Data API', () => {
  assert.deepEqual(supabaseApiHeaders(serviceRoleJwt), {
    apikey: serviceRoleJwt,
    Authorization: `Bearer ${serviceRoleJwt}`,
  });
  assert.deepEqual(storageAuthHeaders(serviceRoleJwt), {
    apikey: serviceRoleJwt,
    Authorization: `Bearer ${serviceRoleJwt}`,
  });
});

test('restoreBridgeStateFromSupabase restores sessions when .bridge-master.key already exists on disk', async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orderi-supa-restore-'));
  const encryptionSecret = 'supabase-restore-test-secret-32-bytes!';
  const localMasterKey = 'local-master-key-keep-me';
  await fs.writeFile(path.join(stateDir, '.bridge-master.key'), localMasterKey, 'utf8');

  const snapshot = {
    version: 1 as const,
    savedAt: new Date().toISOString(),
    files: {
      '.bridge-master.key': Buffer.from('remote-master-key-ignore', 'utf8').toString('base64'),
      'sessions/userhash/meta.json': Buffer.from(
        JSON.stringify({ userId: 'cap-99', autoResume: true }),
        'utf8'
      ).toString('base64'),
      'sessions/userhash/auth/creds.enc': Buffer.from('encrypted-creds-data', 'utf8').toString('base64'),
    },
  };
  const envelope = encryptBridgePayload(JSON.stringify(snapshot), encryptionSecret, 'bridge-state-backup');

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    if (url.includes('/storage/v1/bucket/')) {
      return new Response(JSON.stringify({ id: 'orderi-bridge-state' }), { status: 200 });
    }
    if (url.includes('/storage/v1/object/authenticated/')) {
      return new Response(envelope, { status: 200 });
    }
    return new Response('Not Found', { status: 404 });
  }) as any;

  try {
    const result = await restoreBridgeStateFromSupabase({
      stateDir,
      supabaseUrl: 'https://example.supabase.co',
      supabaseSecretKey: secretKey,
      supabaseServiceRoleKey: serviceRoleJwt,
      encryptionSecret,
    });
    assert.equal(result.restored, true);
    assert.equal(result.fileCount, 2);
    assert.equal(await fs.readFile(path.join(stateDir, '.bridge-master.key'), 'utf8'), localMasterKey);
    assert.equal(
      await fs.readFile(path.join(stateDir, 'sessions/userhash/auth/creds.enc'), 'utf8'),
      'encrypted-creds-data'
    );
  } finally {
    globalThis.fetch = originalFetch;
    await fs.rm(stateDir, { recursive: true, force: true });
  }
});


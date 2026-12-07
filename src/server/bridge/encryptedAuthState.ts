import fs from 'fs/promises';
import path from 'path';
import { decryptBridgePayload, encryptBridgePayload } from './whatsappBridgeCrypto';

export interface EncryptedAuthAdapters {
  initAuthCreds: () => any;
  BufferJSON: {
    replacer: (key: string, value: any) => any;
    reviver: (key: string, value: any) => any;
  };
  fromAppStateSyncKeyObject?: (val: any) => any;
}

const mutexQueues = new Map<string, Promise<unknown>>();

function runExclusive<T>(lockKey: string, task: () => Promise<T>): Promise<T> {
  const prev = mutexQueues.get(lockKey) || Promise.resolve();
  const next = prev.then(task, task);
  // Keep the queue tail fulfilled even when a task rejects. Storing a
  // rejected Promise here creates a second, unobserved rejection (the caller
  // handles `next`, but nobody awaits the cleanup Promise).
  const settled = next.then(
    () => {
      if (mutexQueues.get(lockKey) === settled) {
        mutexQueues.delete(lockKey);
      }
    },
    () => {
      if (mutexQueues.get(lockKey) === settled) {
        mutexQueues.delete(lockKey);
      }
    }
  );
  mutexQueues.set(lockKey, settled);
  return next;
}

/**
 * Runs work while no Baileys auth read/write/clear operation can mutate this
 * session's auth directory. State backup uses this to capture a consistent set
 * of auth files rather than a mixture of files from different write moments.
 */
export function withEncryptedAuthStateLock<T>(
  sessionDir: string,
  task: () => Promise<T>
): Promise<T> {
  return runExclusive(path.join(sessionDir, 'auth'), task);
}

function fixFileName(name: string): string {
  return `${name.replace(/\//g, '__').replace(/:/g, '-')}.enc`;
}

/**
 * Custom AES-256-GCM encrypted AuthenticationState adapter for Baileys.
 * Replaces plaintext multi-file auth JSON dumps with per-user encrypted envelopes.
 */
export async function useEncryptedAuthState(
  sessionDir: string,
  masterSecret: string,
  adapters: EncryptedAuthAdapters,
  options?: { onAuthStateUpdated?: () => void }
): Promise<{
  state: {
    creds: any;
    keys: {
      get: (type: string, ids: string[]) => Promise<Record<string, any>>;
      set: (data: Record<string, Record<string, any>>) => Promise<void>;
      clear: () => Promise<void>;
    };
  };
  saveCreds: () => Promise<void>;
  clearAll: () => Promise<void>;
}> {
  const authFolder = path.join(sessionDir, 'auth');
  await fs.mkdir(authFolder, { recursive: true, mode: 0o700 });

  const writeUnlocked = async (data: any, fileKey: string): Promise<void> => {
    const filePath = path.join(authFolder, fixFileName(fileKey));
    await runExclusive(filePath, async () => {
      const serialized = JSON.stringify(data, adapters.BufferJSON.replacer);
      const encrypted = encryptBridgePayload(serialized, masterSecret, 'baileys-auth');
      const tmpPath = `${filePath}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
      try {
        await fs.writeFile(tmpPath, encrypted, { encoding: 'utf8', mode: 0o600 });
        await fs.rename(tmpPath, filePath);
      } finally {
        await fs.unlink(tmpPath).catch(() => {});
      }
    });
  };

  const readUnlocked = async (fileKey: string): Promise<any | null> => {
    const filePath = path.join(authFolder, fixFileName(fileKey));
    return runExclusive(filePath, async () => {
      let envelope: string;
      try {
        envelope = await fs.readFile(filePath, { encoding: 'utf8' });
      } catch (error: any) {
        if (error?.code === 'ENOENT') return null;
        throw new Error(`Unable to read encrypted Baileys auth file ${path.basename(filePath)}: ${error?.code || 'READ_ERROR'}`);
      }

      try {
        const json = decryptBridgePayload(envelope, masterSecret, 'baileys-auth');
        return JSON.parse(json, adapters.BufferJSON.reviver);
      } catch {
        // Never silently replace an existing but unreadable credential/key file.
        throw new Error(`Unable to decrypt or parse encrypted Baileys auth file ${path.basename(filePath)}; preserved the existing session data.`);
      }
    });
  };

  const removeUnlocked = async (fileKey: string): Promise<void> => {
    const filePath = path.join(authFolder, fixFileName(fileKey));
    await runExclusive(filePath, async () => {
      try {
        await fs.unlink(filePath);
      } catch (error: any) {
        if (error?.code !== 'ENOENT') throw error;
      }
    });
  };

  const clearAll = async (): Promise<void> => {
    await withEncryptedAuthStateLock(sessionDir, async () => {
      await fs.rm(authFolder, { recursive: true, force: true });
      await fs.mkdir(authFolder, { recursive: true, mode: 0o700 });
    });
    options?.onAuthStateUpdated?.();
  };

  // Missing creds is a first-time session. Existing unreadable creds now fail
  // closed instead of generating a fresh identity over the preserved files.
  const storedCreds = await withEncryptedAuthStateLock(sessionDir, () => readUnlocked('creds'));
  const creds = storedCreds ?? adapters.initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type: string, ids: string[]) => {
          return withEncryptedAuthStateLock(sessionDir, async () => {
            const data: Record<string, any> = {};
            await Promise.all(
              ids.map(async (id) => {
                let value = await readUnlocked(`${type}-${id}`);
                if (type === 'app-state-sync-key' && value && adapters.fromAppStateSyncKeyObject) {
                  value = adapters.fromAppStateSyncKeyObject(value);
                }
                data[id] = value;
              })
            );
            return data;
          });
        },
        set: async (data: Record<string, Record<string, any>>) => {
          let mutated = false;
          await withEncryptedAuthStateLock(sessionDir, async () => {
            const tasks: Promise<void>[] = [];
            for (const category of Object.keys(data)) {
              const entries = data[category];
              if (!entries) continue;
              for (const id of Object.keys(entries)) {
                mutated = true;
                const value = entries[id];
                const fileKey = `${category}-${id}`;
                tasks.push(value ? writeUnlocked(value, fileKey) : removeUnlocked(fileKey));
              }
            }
            await Promise.all(tasks);
          });
          if (mutated) {
            options?.onAuthStateUpdated?.();
          }
        },
        clear: async () => {
          await clearAll();
        },
      },
    },
    saveCreds: async () => {
      await withEncryptedAuthStateLock(sessionDir, () => writeUnlocked(creds, 'creds'));
      options?.onAuthStateUpdated?.();
    },
    clearAll,
  };
}

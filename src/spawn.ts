import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

import { ProrootsClient } from './client.js';
import { discoverRuntimeUrl, readRuntimeUrlSync } from './runtime.js';
import { DEFAULT_BASE_URL, ProrootsError } from './types.js';

export { discoverRuntimeUrl, readRuntimeUrlSync };

export interface SpawnOptions {
  baseUrl?: string;
  authToken?: string;
  binaryPath?: string;
  configDir?: string;
  dbPath?: string;
  startupTimeoutMs?: number;
  extraEnv?: Record<string, string>;
}

function findProrootsBinary(explicit?: string): string {
  if (explicit) {
    if (existsSync(explicit)) return explicit;
    throw new ProrootsError(`proroots: binary not found at ${explicit}`);
  }
  const envBin = process.env.PROROOTS_BIN?.trim();
  if (envBin && existsSync(envBin)) return envBin;

  const exe = process.platform === 'win32' ? 'proroots.exe' : 'proroots';
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const cand = join(dir, exe);
    if (existsSync(cand)) return cand;
  }

  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA;
    if (local) {
      const cand = join(local, 'Programs', 'Proroots', 'proroots.exe');
      if (existsSync(cand)) return cand;
    }
  } else {
    const cand = join(homedir(), '.local', 'bin', 'proroots');
    if (existsSync(cand)) return cand;
  }

  throw new ProrootsError(
    'proroots: could not locate proroots binary (set PROROOTS_BIN or SpawnOptions.binaryPath)',
  );
}

function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new ProrootsError('proroots: failed to allocate loopback port'));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

/**
 * A {@link ProrootsClient} that optionally owns a spawned local `proroots` server subprocess.
 * Call `await client.close()` (or use `await using client = await connectOrSpawn()`) to clean up.
 */
export class ManagedProrootsClient extends ProrootsClient {
  private child: ChildProcess | null;

  constructor(options: { baseUrl: string; authToken?: string }, child: ChildProcess | null = null) {
    super(options);
    this.child = child;
  }

  /** True if this handle spawned a local `proroots` subprocess. */
  get spawned(): boolean {
    return this.child !== null;
  }

  /** Stops the spawned `proroots` subprocess if this handle started one. */
  async close(): Promise<void> {
    const proc = this.child;
    this.child = null;
    if (!proc || proc.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }, 3000);
      proc.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        proc.kill();
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

/**
 * Connects to an already-running Proroots server if `/api/public/version` answers HTTP 200
 * (checking `baseUrl`, `PROROOTS_URL`, live `runtime.json` discovery, and `DEFAULT_BASE_URL`);
 * otherwise spawns a local headless `proroots` subprocess on a free loopback port with a
 * random bearer token and waits until ready.
 */
export async function connectOrSpawn(
  options: SpawnOptions = {},
): Promise<ManagedProrootsClient> {
  const candidates: string[] = [];
  const explicit = options.baseUrl?.trim().replace(/\/+$/, '');
  const envUrl = process.env.PROROOTS_URL?.trim().replace(/\/+$/, '');
  if (explicit) {
    candidates.push(explicit);
  } else if (envUrl) {
    candidates.push(envUrl);
  } else {
    const discovered = await discoverRuntimeUrl(options.configDir);
    if (discovered) candidates.push(discovered);
    candidates.push(DEFAULT_BASE_URL);
  }

  for (const probeUrl of candidates) {
    try {
      const res = await fetch(`${probeUrl}/api/public/version`, {
        redirect: 'manual',
        signal: AbortSignal.timeout(1500),
      });
      if (res.status === 200) {
        return new ManagedProrootsClient({ baseUrl: probeUrl, authToken: options.authToken }, null);
      }
    } catch {
      // try next candidate or fall through to spawn
    }
  }

  const bin = findProrootsBinary(options.binaryPath);
  const port = await reserveLoopbackPort();
  const addr = `127.0.0.1:${port}`;
  const token = options.authToken?.trim() || randomBytes(24).toString('hex');

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PROROOTS_HEADLESS: '1',
    PROROOTS_NO_BROWSER: '1',
    PROROOTS_ADDR: addr,
    PROROOTS_AUTH_TOKEN: token,
    ...options.extraEnv,
  };
  if (options.configDir) env.PROROOTS_CONFIG_DIR = options.configDir;
  if (options.dbPath) env.PROROOTS_DB = options.dbPath;

  const child = spawn(bin, ['--headless'], { env, stdio: 'ignore', windowsHide: true });
  const baseUrl = `http://${addr}`;
  const managed = new ManagedProrootsClient({ baseUrl, authToken: token }, child);

  const timeoutMs = options.startupTimeoutMs ?? 15_000;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      await managed.close();
      throw new ProrootsError(`proroots: spawned server exited prematurely (code ${child.exitCode})`);
    }
    try {
      const res = await fetch(`${baseUrl}/api/public/version`, {
        redirect: 'manual',
        signal: AbortSignal.timeout(1000),
      });
      if (res.status === 200) {
        return managed;
      }
    } catch {
      // keep polling
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  await managed.close();
  throw new ProrootsError(
    `proroots: spawned server at ${baseUrl} did not become ready within ${timeoutMs}ms`,
  );
}

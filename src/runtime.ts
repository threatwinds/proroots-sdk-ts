import { existsSync, readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

interface RuntimeInfoFile {
  url?: string;
  addr?: string;
  port?: number;
  pid?: number;
}

function resolveDefaultConfigDir(explicit?: string): string {
  const cleanExplicit = explicit?.trim();
  if (cleanExplicit) return cleanExplicit;
  const envDir = process.env.PROROOTS_CONFIG_DIR?.trim();
  if (envDir) return envDir;
  try {
    return join(homedir(), '.config', 'proroots');
  } catch {
    return '';
  }
}

function parseRuntimeFile(
  configDir?: string,
): { url: string; host: string; port: number; pid: number } | null {
  const dir = resolveDefaultConfigDir(configDir);
  if (!dir) return null;
  const filePath = join(dir, 'runtime.json');
  if (!existsSync(filePath)) return null;
  try {
    const info = JSON.parse(readFileSync(filePath, 'utf8')) as RuntimeInfoFile;
    const rawUrl = (info.url ?? '').trim().replace(/\/+$/, '');
    if (!rawUrl) return null;

    let host = '127.0.0.1';
    let port = typeof info.port === 'number' && info.port > 0 ? info.port : 0;
    const addr = (info.addr ?? '').trim();
    if (addr && addr.includes(':')) {
      const idx = addr.lastIndexOf(':');
      const rawHost = addr.slice(0, idx).replace(/^\[|\]$/g, '');
      const rawPort = Number(addr.slice(idx + 1));
      if (rawHost && rawHost !== '0.0.0.0' && rawHost !== '::') {
        host = rawHost;
      }
      if (Number.isInteger(rawPort) && rawPort > 0) {
        port = rawPort;
      }
    }
    if (port <= 0) {
      const parsed = new URL(rawUrl);
      if (parsed.hostname) host = parsed.hostname.replace(/^\[|\]$/g, '');
      port = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80);
    }
    if (port <= 0) return null;
    const pid = typeof info.pid === 'number' ? info.pid : 0;
    return { url: rawUrl, host, port, pid };
  } catch {
    return null;
  }
}

function isPidAlive(pid: number): boolean {
  if (pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === 'EPERM';
  }
}

/**
 * Synchronously reads `<configDir>/runtime.json` (used by `new ProrootsClient()`)
 * and verifies that any recorded `pid` is still running before returning its URL.
 */
export function readRuntimeUrlSync(configDir?: string): string {
  const parsed = parseRuntimeFile(configDir);
  if (!parsed) return '';
  if (parsed.pid > 0 && !isPidAlive(parsed.pid)) return '';
  return parsed.url;
}

/**
 * Inspects `<configDir>/runtime.json` (defaulting to `PROROOTS_CONFIG_DIR` or
 * `~/.config/proroots/runtime.json`) and verifies that the recorded TCP loopback
 * port is actively accepting connections within 150ms. Returns `""` if absent/stale.
 */
export async function discoverRuntimeUrl(configDir?: string): Promise<string> {
  const parsed = parseRuntimeFile(configDir);
  if (!parsed) return '';
  const alive = await new Promise<boolean>((resolve) => {
    const sock = createConnection({ host: parsed.host, port: parsed.port });
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(150);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
  });
  return alive ? parsed.url : '';
}

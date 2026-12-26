import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  AGENT_EXPLORE,
  AGENT_GENERAL,
  AGENT_PLAN,
  DEFAULT_BASE_URL,
  discoverRuntimeUrl,
  ProrootsClient,
} from '../src/index.js';

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

test('discoverRuntimeUrl handles stale and live runtime.json', async () => {
  const savedEnv = process.env.PROROOTS_URL;
  delete process.env.PROROOTS_URL;
  const cfgDir = mkdtempSync(join(tmpdir(), 'proroots-ts-test-'));

  try {
    // Allocate and close a port so runtime.json points to a dead listener & dead PID.
    const deadSrv = net.createServer();
    await new Promise<void>((r) => deadSrv.listen(0, '127.0.0.1', r));
    const deadAddr = deadSrv.address();
    assert(deadAddr && typeof deadAddr === 'object');
    const deadPort = deadAddr.port;
    await new Promise<void>((r) => deadSrv.close(() => r()));

    writeFileSync(
      join(cfgDir, 'runtime.json'),
      JSON.stringify({
        url: `http://127.0.0.1:${deadPort}`,
        addr: `127.0.0.1:${deadPort}`,
        port: deadPort,
        pid: 99999999,
      }),
    );

    assert.equal(await discoverRuntimeUrl(cfgDir), '');
    const fallbackClient = new ProrootsClient({ configDir: cfgDir });
    assert.equal(fallbackClient.baseUrl, DEFAULT_BASE_URL);

    // Start a live listener and record process.pid in runtime.json.
    const liveSrv = net.createServer();
    await new Promise<void>((r) => liveSrv.listen(0, '127.0.0.1', r));
    const liveAddr = liveSrv.address();
    assert(liveAddr && typeof liveAddr === 'object');
    const expectedUrl = `http://127.0.0.1:${liveAddr.port}`;

    try {
      writeFileSync(
        join(cfgDir, 'runtime.json'),
        JSON.stringify({
          url: expectedUrl,
          addr: `127.0.0.1:${liveAddr.port}`,
          port: liveAddr.port,
          pid: process.pid,
        }),
      );
      assert.equal(await discoverRuntimeUrl(cfgDir), expectedUrl);
      const autoClient = new ProrootsClient({ configDir: cfgDir });
      assert.equal(autoClient.baseUrl, expectedUrl);
    } finally {
      await new Promise<void>((r) => liveSrv.close(() => r()));
    }
  } finally {
    if (savedEnv !== undefined) process.env.PROROOTS_URL = savedEnv;
    rmSync(cfgDir, { recursive: true, force: true });
  }
});

test('v0.3 stateful tabs, workspaces, team/crew, knowledge graph, and workbenches', async () => {
  assert.equal(AGENT_GENERAL, 'crew-general');
  assert.equal(AGENT_PLAN, 'plan');
  assert.equal(AGENT_EXPLORE, 'explore');

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = req.method ?? 'GET';
    const rawBody = await readBody(req);
    const parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

    const send = (code: number, obj: unknown) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };

    if (method === 'POST' && url.pathname === '/api/conversations/conv-1/tabs') {
      send(200, {
        enabled: true,
        context_mode: parsed.context_mode ?? 'stateful',
        effective_mode: parsed.context_mode ?? 'stateful',
        tabs: [{ tab_id: 'editor:src/index.ts', kind: 'editor', path: 'src/index.ts' }],
        estimated_tokens: 240,
      });
      return;
    }
    if (method === 'POST' && url.pathname === '/api/workspaces') {
      send(201, { id: 'ws-1', name: 'Core', path: '/tmp/core', is_repo: true });
      return;
    }
    if (method === 'POST' && url.pathname === '/api/team/teammates') {
      send(201, { id: 'tm-1', name: parsed.name, agent_id: 'crew-cyber' });
      return;
    }
    if (method === 'POST' && url.pathname === '/api/team/teammates/tm-1/clone') {
      send(201, { id: 'tm-2', name: parsed.name, agent_id: 'crew-cyber' });
      return;
    }
    if (method === 'GET' && url.pathname === '/api/admin/crew') {
      send(200, [{ id: 'cyber', agent_id: 'crew-cyber' }]);
      return;
    }
    if (method === 'POST' && url.pathname === '/api/memories') {
      send(201, { id: 'm-1', content: parsed.content, status: 'active' });
      return;
    }
    if (method === 'GET' && url.pathname === '/api/knowledge') {
      send(200, { count: 1, total: 1, results: [{ id: 'k-1' }] });
      return;
    }
    if (method === 'POST' && url.pathname === '/api/workspaces/ws-1/audits') {
      send(201, { id: 'audit-1', status: 'running' });
      return;
    }
    if (method === 'GET' && url.pathname === '/api/relab/specimens') {
      send(200, { specimens: [{ id: 'sp-1', name: 'sample.bin' }] });
      return;
    }
    if (method === 'GET' && url.pathname === '/api/proxy/status') {
      send(200, { status: { active_session_id: 'default' } });
      return;
    }
    send(404, { error: 'not found' });
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  const client = new ProrootsClient({ baseUrl: `http://127.0.0.1:${addr.port}` });

  try {
    const tabs = await client.setConversationContextMode('conv-1', 'stateful');
    assert.equal(tabs.effective_mode, 'stateful');
    assert.equal(tabs.tabs[0]?.tab_id, 'editor:src/index.ts');

    const ws = await client.createWorkspace({ name: 'Core', path: '/tmp/core' });
    assert.equal(ws.id, 'ws-1');

    const tm = await client.hireTeammate({
      name: 'schneier-core',
      category_id: 'cyber',
      template_member: 'schneier-1',
      workspace_id: ws.id,
    });
    assert.equal(tm.id, 'tm-1');

    const cloned = await client.cloneTeammate(tm.id, { name: 'schneier-api' });
    assert.equal(cloned.name, 'schneier-api');

    const crew = await client.getCrewCatalog();
    assert.equal(crew.length, 1);

    const mem = await client.createMemory('Use Node 20+ native fetch');
    assert.equal(mem.id, 'm-1');

    const khits = await client.searchKnowledge({ query: 'sqlite-vec', expand_related: true, limit: 5 });
    assert.equal(khits.count, 1);

    const audit = await client.startCodeAudit(ws.id, { scan_mode: 'incremental' });
    assert.equal(audit.id, 'audit-1');

    const specs = await client.listSpecimens({ workspaceId: ws.id });
    assert.equal(specs.length, 1);

    const proxy = await client.getProxyStatus();
    assert.ok(proxy.status);
  } finally {
    server.close();
  }
});

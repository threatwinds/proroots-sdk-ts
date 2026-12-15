import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import http from 'node:http';
import { test } from 'node:test';
import { WebSocketServer } from 'ws';

import { ProrootsAPIError, ProrootsClient, ProrootsError } from '../src/index.js';

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

test('refuses cleartext remote auth token', () => {
  assert.throws(
    () =>
      new ProrootsClient({
        baseUrl: 'http://example.com:8080',
        authToken: 'secret-token',
      }),
    ProrootsError,
  );

  assert.doesNotThrow(
    () =>
      new ProrootsClient({
        baseUrl: 'http://127.0.0.1:8080',
        authToken: 'secret-token',
      }),
  );

  assert.doesNotThrow(
    () =>
      new ProrootsClient({
        baseUrl: 'https://example.com',
        authToken: 'secret-token',
      }),
  );
});

test('runTurn with client tools, scoped approvals, questions, webhook HMAC, and SSE', async () => {
  const secret = 'ts-hook-secret';
  const captured: Record<string, unknown> = {};

  let resolveTool!: () => void;
  let resolveApproval!: () => void;
  let resolveQuestion!: () => void;
  const toolDone = new Promise<void>((r) => {
    resolveTool = r;
  });
  const approvalDone = new Promise<void>((r) => {
    resolveApproval = r;
  });
  const questionDone = new Promise<void>((r) => {
    resolveQuestion = r;
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = req.method ?? 'GET';
    const rawBody = await readBody(req);

    if (method === 'GET' && url.pathname === '/api/config') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ version: '0.3.9', api_contract: 1, default_agent: 'crew-general' }),
      );
      return;
    }
    if (method === 'GET' && url.pathname === '/api/conversations/missing') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    if (method === 'POST' && url.pathname === '/api/conversations') {
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'conv-ts', title: 'TS Test' }));
      return;
    }
    if (method === 'PATCH' && url.pathname === '/api/conversations/conv-ts/tool-mode') {
      captured.toolMode = JSON.parse(rawBody);
      res.writeHead(204);
      res.end();
      return;
    }
    if (method === 'POST' && url.pathname === '/api/conversations/conv-ts/client-tools') {
      captured.declaredTools = JSON.parse(rawBody);
      res.writeHead(204);
      res.end();
      return;
    }
    if (method === 'POST' && url.pathname === '/api/conversations/conv-ts/messages') {
      captured.sentMessage = JSON.parse(rawBody);
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ run_id: 'run-ts' }));
      return;
    }
    if (method === 'POST' && url.pathname === '/api/runs/run-ts/client-tool-result') {
      captured.toolResult = JSON.parse(rawBody);
      resolveTool();
      res.writeHead(204);
      res.end();
      return;
    }
    if (method === 'POST' && url.pathname === '/api/runs/run-ts/approve') {
      captured.approval = JSON.parse(rawBody);
      resolveApproval();
      res.writeHead(204);
      res.end();
      return;
    }
    if (method === 'POST' && url.pathname === '/api/runs/run-ts/answer-question') {
      captured.question = JSON.parse(rawBody);
      resolveQuestion();
      res.writeHead(204);
      res.end();
      return;
    }
    if (method === 'POST' && url.pathname === '/api/hooks/automation/scan') {
      const expected =
        'sha256=' + createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
      captured.sigOk = req.headers['x-proroots-signature'] === expected;
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'arun-ts', automation_id: 'scan', status: 'running' }));
      return;
    }
    if (method === 'GET' && url.pathname === '/api/automation-runs/arun-ts/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(
        'data: {"type":"snapshot","run":{"id":"arun-ts","automation_id":"scan","status":"running"}}\n\n',
      );
      res.write(
        'data: {"type":"run_finished","run":{"id":"arun-ts","automation_id":"scan","status":"completed"}}\n\n',
      );
      res.end();
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    if (req.url === '/api/runs/run-ts/stream') {
      captured.wsAuth = req.headers.authorization;
      wss.handleUpgrade(req, socket, head, (ws) => {
        void (async () => {
          ws.send(JSON.stringify({ type: 'run_started', run_id: 'run-ts' }));
          ws.send(
            JSON.stringify({
              type: 'client_tool_request',
              run_id: 'run-ts',
              approval_id: 'req-1',
              tool: 'double_num',
              input: { n: 21 },
            }),
          );
          await toolDone;
          ws.send(
            JSON.stringify({
              type: 'approval_request',
              run_id: 'run-ts',
              approval_id: 'appr-1',
              tool: 'browser_interact',
            }),
          );
          await approvalDone;
          ws.send(
            JSON.stringify({
              type: 'question_request',
              run_id: 'run-ts',
              question_id: 'q-1',
              content: 'Proceed?',
            }),
          );
          await questionDone;
          ws.send(JSON.stringify({ type: 'model_chunk', content: 'Result is ' }));
          ws.send(JSON.stringify({ type: 'model_chunk', content: '42.' }));
          ws.send(
            JSON.stringify({
              type: 'run_completed',
              prompt_tokens: 10,
              completion_tokens: 5,
              total_tokens: 15,
              duration_ms: 42,
            }),
          );
          ws.close();
        })();
      });
    } else {
      socket.destroy();
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const client = new ProrootsClient({ baseUrl, authToken: 'tok-ts' });
    const cfg = await client.checkContract();
    assert.equal(cfg.default_agent, 'crew-general');

    await assert.rejects(
      () => client.getConversation('missing'),
      (err: unknown) => err instanceof ProrootsAPIError && err.isNotFound,
    );

    const conv = await client.createConversation('TS Test');
    await client.setConversationToolMode(conv.id, 'ask');
    await client.declareClientTools(conv.id, [
      { name: 'double_num', description: 'Double a number', schema: { type: 'object' } },
    ]);

    const turn = await client.runTurn({
      conversationId: conv.id,
      agentId: cfg.default_agent,
      content: 'Double 21',
      toolHandlers: {
        double_num: (input) => String(Number(input.n ?? 0) * 2),
      },
      onApproval: () => ({ allowed: true, scope: 'site' }),
      onQuestion: () => 'confirmed',
    });

    assert.equal(turn.status, 'completed');
    assert.equal(turn.text, 'Result is 42.');
    assert.equal(turn.totalTokens, 15);

    const arun = await client.triggerAutomationWebhook(
      'scan',
      { host: 'example.org' },
      secret,
    );
    assert.equal(arun.id, 'arun-ts');

    const sseTypes: string[] = [];
    for await (const ev of client.streamAutomationRun(arun.id)) {
      sseTypes.push(ev.type);
    }
    assert.deepEqual(sseTypes, ['snapshot', 'run_finished']);

    assert.equal(captured.wsAuth, 'Bearer tok-ts');
    assert.deepEqual(captured.toolMode, { tool_mode: 'ask' });
    assert.deepEqual(captured.sentMessage, { agent_id: 'crew-general', content: 'Double 21' });
    assert.deepEqual(captured.toolResult, { request_id: 'req-1', output: '42', error: '' });
    assert.deepEqual(captured.approval, {
      approval_id: 'appr-1',
      allowed: true,
      scope: 'site',
    });
    assert.deepEqual(captured.question, { question_id: 'q-1', answer: 'confirmed' });
    assert.equal(captured.sigOk, true);
  } finally {
    wss.close();
    server.close();
  }
});

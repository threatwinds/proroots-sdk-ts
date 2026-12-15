import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { WebSocketServer } from 'ws';

import {
  connectOrSpawn,
  defineTool,
  schemaFromZod,
  type ZodLikeSchema,
} from '../src/index.js';

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// Lightweight mock matching Zod v3's runtime structure so tests verify duck-typed
// Zod conversion + validation without pulling zod into devDependencies.
function makeZodLikeObject<T extends Record<string, unknown>>(
  shape: Record<string, unknown>,
  validator: (raw: unknown) => T | null,
): ZodLikeSchema<T> {
  return {
    _def: { typeName: 'ZodObject', shape: () => shape },
    safeParse(raw: unknown) {
      const parsed = validator(raw);
      return parsed ? { success: true, data: parsed } : { success: false, error: { message: 'invalid object' } };
    },
  };
}

test('defineTool and schemaFromZod convert Zod-like schemas and validate inputs', async () => {
  const weatherSchema = makeZodLikeObject<{ city: string; units?: string }>(
    {
      city: { _def: { typeName: 'ZodString' }, description: 'Target city' },
      units: {
        _def: {
          typeName: 'ZodOptional',
          innerType: { _def: { typeName: 'ZodEnum', values: ['celsius', 'fahrenheit'] } },
        },
      },
    },
    (raw) => {
      if (raw && typeof raw === 'object' && typeof (raw as Record<string, unknown>).city === 'string') {
        return raw as { city: string; units?: string };
      }
      return null;
    },
  );

  const jsonSchema = schemaFromZod(weatherSchema);
  assert.deepEqual(jsonSchema, {
    type: 'object',
    properties: {
      city: { type: 'string', description: 'Target city' },
      units: { type: 'string', enum: ['celsius', 'fahrenheit'] },
    },
    required: ['city'],
  });

  const weatherTool = defineTool({
    name: 'get_weather',
    description: 'Fetch weather',
    schema: weatherSchema,
    handler: (inp) => ({ city: inp.city, ok: true }),
  });
  const out = await weatherTool.handler({ city: 'Madrid' });
  assert.deepEqual(JSON.parse(out), { city: 'Madrid', ok: true });
  await assert.rejects(async () => await weatherTool.handler({}), /invalid input/);
});

test('connectOrSpawn, defineTool, structuredOutput, hooks, and per-turn overrides', async () => {
  const captured: Record<string, unknown> = { hooks: [] as unknown[] };
  let resolvePre!: () => void;
  let resolveTool!: () => void;
  let resolvePost!: () => void;
  const preDone = new Promise<void>((r) => {
    resolvePre = r;
  });
  const toolDone = new Promise<void>((r) => {
    resolveTool = r;
  });
  const postDone = new Promise<void>((r) => {
    resolvePost = r;
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = req.method ?? 'GET';
    const rawBody = await readBody(req);

    if (method === 'GET' && url.pathname === '/api/public/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '0.4.0', api_contract: 1 }));
      return;
    }
    if (method === 'POST' && url.pathname === '/api/conversations/c1/client-tools') {
      captured.declared = JSON.parse(rawBody);
      res.writeHead(204);
      res.end();
      return;
    }
    if (method === 'DELETE' && url.pathname === '/api/conversations/c1/client-tools') {
      captured.cleared = true;
      res.writeHead(204);
      res.end();
      return;
    }
    if (method === 'POST' && url.pathname === '/api/conversations/c1/messages') {
      captured.message = JSON.parse(rawBody);
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ run_id: 'run-v2' }));
      return;
    }
    if (method === 'POST' && url.pathname === '/api/runs/run-v2/hook-result') {
      const payload = JSON.parse(rawBody) as { hook_id?: string };
      (captured.hooks as unknown[]).push(payload);
      if (payload.hook_id === 'h-pre') resolvePre();
      if (payload.hook_id === 'h-post') resolvePost();
      res.writeHead(204);
      res.end();
      return;
    }
    if (method === 'POST' && url.pathname === '/api/runs/run-v2/client-tool-result') {
      captured.toolResult = JSON.parse(rawBody);
      resolveTool();
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    if (req.url === '/api/runs/run-v2/stream') {
      wss.handleUpgrade(req, socket, head, (ws) => {
        void (async () => {
          ws.send(
            JSON.stringify({
              type: 'hook_request',
              run_id: 'run-v2',
              hook_id: 'h-pre',
              hook_event: 'pre_tool_use',
              tool: 'double_n',
              input: { n: 10 },
            }),
          );
          await preDone;
          ws.send(
            JSON.stringify({
              type: 'client_tool_request',
              run_id: 'run-v2',
              approval_id: 'ct-1',
              tool: 'double_n',
              input: { n: 21 },
            }),
          );
          await toolDone;
          ws.send(
            JSON.stringify({
              type: 'hook_request',
              run_id: 'run-v2',
              hook_id: 'h-post',
              hook_event: 'post_tool_use',
              tool: 'double_n',
              output: '42',
            }),
          );
          await postDone;
          ws.send(
            JSON.stringify({
              type: 'run_completed',
              prompt_tokens: 75,
              completion_tokens: 25,
              total_tokens: 100,
              cost_usd: 0.0031,
              turns: 2,
              structured_output: { severity: 'high', score: 92 },
              duration_ms: 48,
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
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const client = await connectOrSpawn({ baseUrl, authToken: 'tok-ts' });
    assert.equal(client.spawned, false);

    const outputSchema = makeZodLikeObject<{ severity: string; score: number }>(
      {
        severity: { _def: { typeName: 'ZodString' } },
        score: { _def: { typeName: 'ZodNumber' } },
      },
      (raw) => {
        if (
          raw &&
          typeof raw === 'object' &&
          typeof (raw as Record<string, unknown>).severity === 'string' &&
          typeof (raw as Record<string, unknown>).score === 'number'
        ) {
          return raw as { severity: string; score: number };
        }
        return null;
      },
    );

    const doubleTool = defineTool<{ n: number }>({
      name: 'double_n',
      description: 'Double a number',
      schema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] },
      handler: ({ n }) => String(n * 2),
    });

    const turn = await client.runTurn({
      conversationId: 'c1',
      agentId: 'a1',
      content: 'Triage incident',
      tools: [doubleTool],
      outputSchema,
      systemPrompt: 'Strict SRE',
      modelRef: 'openai/gpt-4o',
      allowedTools: ['double_n'],
      maxTurns: 4,
      maxCostUsd: 0.25,
      onPreToolUse: () => ({ action: 'modify', updatedInput: { n: 21 } }),
      onPostToolUse: () => ({
        action: 'modify',
        updatedOutput: '42 (audited)',
        injectContext: 'verified',
      }),
    });
    await client.close();

    assert.equal(turn.status, 'completed');
    assert.equal(turn.turns, 2);
    assert.equal(turn.costUsd, 0.0031);
    assert.deepEqual(turn.structuredOutput, { severity: 'high', score: 92 });
    assert.equal(captured.cleared, true);
    assert.deepEqual(captured.toolResult, { request_id: 'ct-1', output: '42', error: '' });
    assert.equal((captured.message as Record<string, unknown>).system_prompt, 'Strict SRE');
    assert.equal((captured.hooks as unknown[]).length, 2);
  } finally {
    wss.close();
    server.close();
  }
});

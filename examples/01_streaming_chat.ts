/**
 * Example: upload an attachment and stream thinking/text/tool events live.
 *
 * Run (Node 22.6+):
 *   PROROOTS_URL=http://127.0.0.1:8080 node examples/01_streaming_chat.ts
 */

import { ProrootsClient } from '@threatwinds/proroots';

const client = new ProrootsClient();
const cfg = await client.checkContract();
console.log(`Connected to Proroots ${cfg.version} (default agent: ${cfg.default_agent})`);

const conv = await client.createConversation(
  'TypeScript Streaming Example',
  process.env.WORKSPACE_CWD ?? '',
);

const sampleLog = Buffer.from(
  '2026-12-15T10:01:02Z ERROR edge-eu upstream 502 latency_ms=4210\n' +
    '2026-12-15T10:01:05Z WARN edge-eu retry succeeded attempt=2\n',
  'utf8',
);
const attId = await client.uploadAttachment(conv.id, 'edge.log', sampleLog, 'text/plain');

const turn = await client.runTurn({
  conversationId: conv.id,
  agentId: cfg.default_agent,
  content: 'Inspect the attached log snippet and give a two-bullet summary.',
  attachmentIds: [attId],
  signal: AbortSignal.timeout(180_000),
  onEvent: (ev) => {
    if (ev.type === 'thinking_chunk' && ev.content) {
      process.stderr.write(`\x1b[2m${ev.content}\x1b[0m`);
    } else if (ev.type === 'model_chunk' && ev.content) {
      process.stdout.write(ev.content);
    } else if (ev.type === 'tool_call') {
      process.stderr.write(`\n[tool] calling ${ev.tool ?? 'unknown'}\n`);
    }
  },
});

console.log(
  `\n\nStatus: ${turn.status} | Tokens: ${turn.totalTokens} ` +
    `(prompt=${turn.promptTokens}, completion=${turn.completionTokens}) | ` +
    `Duration: ${turn.durationMs}ms`,
);

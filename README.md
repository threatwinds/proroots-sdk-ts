# Proroots TypeScript SDK (`@threatwinds/proroots`)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Thin, dependency-light TypeScript/Node.js SDK for building agentic workflows on top of a running [Proroots](https://github.com/threatwinds/proroots) server (`api_contract = 1`).

## Features

- **Full Proroots API coverage**: conversations (`create`/`fork`/`compact`/`undo`/`redo`/attachments/slash commands), agents, models, runs, recall, and team channels.
- **Native client-contributed tools**: register TypeScript callbacks (`declareClientTools` + `runTurn`) that run inside your process when the agent calls them.
- **Live WebSocket & SSE streaming**: async generators for agent runs (`streamRun`) and multi-step automations (`streamAutomationRun`).
- **Interactive approvals & questions**: handle tool approvals (including scoped permits like `"site"` / `"session"`) and agent questions programmatically.
- **HMAC-SHA256 webhook triggering**: sign automation webhook calls with `X-Proroots-Signature`.
- **Safe by default**: refuses to send bearer tokens over cleartext `http://` to non-loopback hosts, disables auto-redirects, and validates URL path segments.

## Installation

```bash
npm install @threatwinds/proroots
# or
pnpm add @threatwinds/proroots
```

Requires Node.js >= 20.

## Quickstart

```ts
import { ProrootsClient } from '@threatwinds/proroots';

const client = new ProrootsClient({
  // Defaults to PROROOTS_URL (http://127.0.0.1:8080)
  // and PROROOTS_AUTH_TOKEN / PROROOTS_API_KEY
});

const cfg = await client.checkContract();
const conv = await client.createConversation('Triage workflow');

await client.declareClientTools(conv.id, [
  {
    name: 'lookup_ticket',
    description: 'Fetch a ticket summary from our internal tracker',
    schema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    },
  },
]);

const turn = await client.runTurn({
  conversationId: conv.id,
  agentId: cfg.default_agent,
  content: 'Summarize ticket INC-42 and recommend next steps.',
  toolHandlers: {
    lookup_ticket: async (input) => `Ticket ${input.id}: Elevated 502 rate on edge-eu`,
  },
  onApproval: (ev) => ({
    allowed: ev.tool !== 'shell',
    scope: 'session',
  }),
  onQuestion: () => 'Proceed with read-only diagnostics.',
  onEvent: (ev) => {
    if (ev.type === 'model_chunk' && ev.content) {
      process.stdout.write(ev.content);
    }
  },
});

console.log('\nStatus:', turn.status, 'Tokens:', turn.totalTokens);
```

## Multi-step Automations

```ts
const run = await client.triggerAutomationWebhook(
  'nightly-audit',
  { target: 'prod-api' },
  process.env.WEBHOOK_SECRET,
);

for await (const ev of client.streamAutomationRun(run.id)) {
  console.log(ev.type, ev.status ?? ev.run?.status);
}
```

## License

MIT — see [LICENSE](LICENSE).

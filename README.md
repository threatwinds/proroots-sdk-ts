# Proroots TypeScript SDK (`@threatwinds/proroots`)

[![CI](https://github.com/threatwinds/proroots-sdk-ts/actions/workflows/ci.yml/badge.svg)](https://github.com/threatwinds/proroots-sdk-ts/actions/workflows/ci.yml)
[![Node >= 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Thin, dependency-light TypeScript/Node.js SDK for building agentic workflows on top of a running [Proroots](https://github.com/threatwinds/proroots) server (`API_CONTRACT = 1`).

`proroots` handles the runtime (LLM routing, memory/recall, Docker sandboxing, browser/shell/LSP tools, vaults, policy enforcement, persistence); this SDK lets your TypeScript/Node.js services orchestrate conversations, expose native JS/TS callbacks as agent tools, stream live WebSocket/SSE events, and trigger multi-step automations.

## Installation

Requires Node.js `>= 20`.

Install directly from GitHub (`v0.3.0`):

```bash
npm install github:threatwinds/proroots-sdk-ts#v0.3.0
# or
pnpm add github:threatwinds/proroots-sdk-ts#v0.3.0
```

*(Once published to npm: `npm install @threatwinds/proroots`.)*

## Configuration & Transport Security

`new ProrootsClient()` reads environment variables automatically when options are omitted:

| `ClientOptions` Field | Environment Variable | Default | Notes |
|---|---|---|---|
| `baseUrl` | `PROROOTS_URL` | Live `runtime.json` discovery, then `http://127.0.0.1:8080` | Auto-discovers running desktop/headless Proroots dynamic loopback ports |
| `authToken` | `PROROOTS_AUTH_TOKEN`, then `PROROOTS_API_KEY` | *(empty)* | Sent as `Authorization: Bearer <token>` on HTTP, WebSocket, and SSE |
| `configDir` | `PROROOTS_CONFIG_DIR` | `~/.config/proroots` | Directory inspected by `discoverRuntimeUrl` / `readRuntimeUrlSync` for `runtime.json` |
| `timeoutMs` | — | `30000` (30s) | Per-request JSON API timeout |
| `uploadTimeoutMs` | — | `300000` (5m) | Multipart attachment upload timeout |

**Built-in safety defaults:**
- Refuses to transmit bearer tokens over cleartext `http://` to any non-loopback host (use `https://` for remote servers).
- Disables automatic HTTP redirects (`redirect: 'manual'`) so credentials cannot leak across hosts.
- Validates and escapes URL path segments (rejecting `/`, `\`, `..`, `%2f`, `%5c`, NUL).

## Quickstart: Agentic Turn with a Native TypeScript Tool

```ts
import { ProrootsClient } from '@threatwinds/proroots';

const client = new ProrootsClient(); // reads PROROOTS_URL & PROROOTS_AUTH_TOKEN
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

try {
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

  console.log(`\n[${turn.status} — ${turn.totalTokens} tokens, ${turn.durationMs}ms]`);
} finally {
  await client.clearClientTools(conv.id);
}
```

## Runnable Examples

Every example under `examples/` is type-checked in CI (`pnpm check:examples`). Build once (`pnpm build`), then run any example directly with Node 22.6+ (`node examples/<file>.ts`) or `tsx`:

| Example | What it demonstrates | Run command |
|---|---|---|
| [01_streaming_chat.ts](examples/01_streaming_chat.ts) | Contract check, attachment upload, live streaming of `thinking_chunk`, `model_chunk`, and tool calls | `node examples/01_streaming_chat.ts` |
| [02_client_tools_and_approvals.ts](examples/02_client_tools_and_approvals.ts) | Native TS/JS client tools, policy-based scoped approvals, and `onQuestion` | `node examples/02_client_tools_and_approvals.ts` |
| [03_fork_parallel_branches.ts](examples/03_fork_parallel_branches.ts) | Forking a git-backed conversation (`forkConversation`) into parallel `Promise.all` branches | `WORKSPACE_CWD=/path/to/repo node examples/03_fork_parallel_branches.ts` |
| [04_automations_webhook_sse.ts](examples/04_automations_webhook_sse.ts) | HMAC-SHA256 webhook trigger (`triggerAutomationWebhook`), live SSE stream, and approval gate | `AUTOMATION_ID=my-flow node examples/04_automations_webhook_sse.ts` |
| [05_recall_and_team_channels.ts](examples/05_recall_and_team_channels.ts) | Cross-session `searchRecall`, listing channels, and posting to a team channel | `node examples/05_recall_and_team_channels.ts` |
| [06_structured_hooks_and_spawn.ts](examples/06_structured_hooks_and_spawn.ts) | `connectOrSpawn`, `defineTool` (JSON Schema / Zod), `outputSchema`, `onPreToolUse`/`onPostToolUse` hooks, and `maxCostUsd` | `node examples/06_structured_hooks_and_spawn.ts` |
| [07_stateful_tabs_and_crew.ts](examples/07_stateful_tabs_and_crew.ts) | `runtime.json` auto-discovery, `setConversationContextMode("stateful")`, Workspaces, 15-category Crew catalog, and Hybrid Knowledge Graph stats | `node examples/07_stateful_tabs_and_crew.ts` |

## API Reference

### Config, Models & Agents
- `await discoverRuntimeUrl(configDir?)` / `readRuntimeUrlSync(configDir?)` — inspects `<configDir>/runtime.json` and verifies the local Proroots server is live.
- `checkContract(signal?)` / `getConfig(signal?)` / `getVersion(signal?)` / `listModels(signal?)`
- Built-in standard agent constants: `AGENT_GENERAL` (`"crew-general"`), `AGENT_PLAN` (`"plan"`), `AGENT_EXPLORE` (`"explore"`).
- `listAgents(signal?)` / `getAgent(agentId, signal?)` / `createAgentYaml(agentId, yaml, signal?)` / `deleteAgent(agentId, signal?)` / `reloadAgents(signal?)`

### Conversations & Stateful Workspace Tabs
- `createConversation(title?, cwd?, signal?)` / `getConversation(id, signal?)` / `listConversations({ cwd, cursor }, signal?)` / `listConversationMessages(id, { limit, beforeId }, signal?)` / `deleteConversation(id, signal?)`
- `setConversationTitle(id, title, signal?)` / `setConversationCwd(id, cwd, signal?)` / `setConversationWorkspace(id, workspaceId, signal?)`
- `setConversationModel(id, modelRef, signal?)` / `setConversationAgent(id, agentId, signal?)`
- `setConversationToolMode(id, mode, signal?)` — `"auto"` or `"ask"`
- `setConversationReasoningEffort(id, effort, signal?)` — e.g. `"low"`, `"medium"`, `"high"`
- `setConversationRunMode(id, runMode, signal?)` — `""` (workspace default), `"sandbox"`, or `"full"`
- `setConversationContextMode(id, contextMode, signal?)` — `""` (instance default), `"classic"`, or `"stateful"`
- `getConversationTabs(id, signal?)` / `getConversationTabContent(id, tabId, signal?)` / `updateConversationTabs(id, req, signal?)`
- `compactConversation(id, signal?)` / `undoConversation(id, signal?)` / `redoConversation(id, signal?)` / `forkConversation(id, signal?)`
- `uploadAttachment(convId, filename, data, contentType?, signal?)` / `sendMessage(convId, agentId, content, attachmentIds?, signal?)`
- `listCommands(convId?, signal?)` / `runSlashCommand(convId, name, argument?, signal?)`

### Workspaces, Team, Multi-Project Crew, Cognitive Memory & Workbenches
- **Workspaces**: `listWorkspaces` / `getWorkspace` / `createWorkspace` / `updateWorkspace` / `deleteWorkspace`
- **Team & Crew**: `listTeam` / `hireTeammate` / `cloneTeammate` / `getTeammate` / `updateTeammate` / `deleteTeammate` / `getCrewCatalog` / `provisionCrew` / `hireCrewTeammate`
- **Channels, Work Orders & Peer Activity**: `listChannels` / `createChannel` / `getChannel` / `listChannelMessages` / `sendChannelMessage` / `setChannelWorkspace` / `addChannelMember` / `removeChannelMember` / `deleteChannel` / `listWorkOrders` / `listPeerThreads` / `getPeerThreadMessages`
- **Cognitive Memory & Hybrid Knowledge Graph**: `getUserProfile` / `saveUserProfile` / `listMemories` / `createMemory` / `approveMemory` / `deleteMemory` / `listAgentMemories` / `createAgentMemory` / `searchRecall` / `searchKnowledge` / `getKnowledgeStats` / `getKnowledge` / `createKnowledge` / `deleteKnowledge` / `getKnowledgeGraph`
- **Code Audit**: `startCodeAudit` / `listWorkspaceCodeAudits` / `listWorkspaceCodeAuditBranches` / `listCodeAudits` / `getCodeAudit` / `cancelCodeAudit` / `listCodeAuditFindings` / `triageCodeAuditFinding` / `remediateCodeAuditFindings`
- **Reverse Lab**: `listSpecimens` / `ingestSpecimen` / `getSpecimen` / `deleteSpecimen` / `startSpecimenScan` / `getSpecimenScan`
- **Traffic Lab**: `getProxyStatus` / `updateProxyConfig` / `listProxyExchanges` / `getProxyExchange` / `listProxyRules` / `createProxyRule` / `updateProxyRule` / `deleteProxyRule` / `listProxyIntercepts` / `decideProxyIntercept` / `replayProxyRequest` / `runProxyParamStudy`

### Typed Tools, Zod Schemas, Structured Outputs, Hooks & Managed Server
- `defineTool({ name, description, schema, handler })` accepts either plain JSON Schema **or any Zod v3/v4 schema** (zero runtime dependency on `zod`, with automatic `safeParse` input validation!) and passes straight into `client.runTurn({ tools: [...] })` with automatic declaration and cleanup.
- `outputSchema` on `runTurn<T>()` accepts a JSON Schema object or Zod schema and returns validated `turn.structuredOutput` (typed as `T`).
- `onPreToolUse` / `onPostToolUse` intercept tools synchronously via `{ action: 'allow' | 'deny' | 'modify', reason, updatedInput, updatedOutput, injectContext }`.
- Inline per-turn overrides on `runTurn()` & `sendMessage()`: `systemPrompt`, `modelRef`, `allowedTools`, `maxTurns`, `maxCostUsd` (with `turn.costUsd` & `turn.turns` reported on completion).
- `await connectOrSpawn()` attaches to a running `proroots` server or spawns a local subprocess on a free loopback port (supports both `await client.close()` and `await using client = await connectOrSpawn()`).

### Runs, Approvals & Streaming
- `runTurn(TurnOptions)` — high-level orchestrator with `AbortSignal` support (automatically calls `cancelRun` on abort).
- `runAgent(agentId, prompt, convId?, signal?)` / `streamRun(runId, signal?)` / `getRun(runId, signal?)` / `listRuns(signal?)` / `getRunEvents(runId, signal?)` / `cancelRun(runId, signal?)`
- `approveToolCall(runId, approvalId, allowed, scope?, signal?)` — `scope` is `""`, `"site"`, or `"session"`.
- `answerQuestion(runId, questionId, answer, signal?)`

### `RunEvent.type` Values

| Event Type | Meaning / Key Fields |
|---|---|
| `run_started` | Run began (`run_id`, `agent`) |
| `model_chunk` | Streamed assistant text delta (`content`) |
| `thinking_chunk` | Streamed reasoning delta (`content`) |
| `tool_call` | Tool invocation started (`tool`, `tool_call_id`, `input`) |
| `tool_result` | Tool finished (`tool`, `tool_call_id`, `output`) |
| `approval_request` | Waiting for `approveToolCall` (`approval_id`, `tool`, `input`) |
| `approval_granted` / `approval_denied` | Approval resolved (`approval_id`, `tool`) |
| `question_request` | Waiting for `answerQuestion` (`question_id`, `content`, `input`) |
| `question_answered` | Question resolved (`question_id`) |
| `client_tool_request` | Waiting for `resolveClientTool` (`approval_id` = request ID, `tool`, `input`) |
| `hook_request` | Waiting for `resolveClientHook` (`hook_id`, `hook_event`: `pre_tool_use` / `post_tool_use`, `tool`, `input`, `output`) |
| `tab_updated` | Stateful Workspace tab opened, updated, scrolled, pinned, or closed (`input`) |
| `memory_retrieved` | Automatic agentic memory retrieval attached relevant entries (`input`) |
| `delegate_started` / `delegate_completed` / `delegate_failed` | Sub-agent delegation lifecycle (`delegation_id`, `agent`) |
| `run_completed` | Terminal success (`prompt_tokens`, `completion_tokens`, `total_tokens`, `cost_usd`, `turns`, `structured_output`, `duration_ms`) |
| `run_failed` | Terminal failure or cancellation (`error`, `duration_ms`) |

### Automations, Recall & Team Channels
- `listAutomations` / `getAutomation` / `createAutomation` / `updateAutomation` / `deleteAutomation` / `publishAutomation`
- `runAutomation(id, opts?, signal?)` / `listAutomationRuns` / `getAutomationRun` / `cancelAutomationRun`
- `approveAutomationRun(runId, note?, signal?)` / `rejectAutomationRun(runId, note?, signal?)`
- `triggerAutomationWebhook(id, payload, webhookSecret?, signal?)` — signs JSON body with `X-Proroots-Signature: sha256=<hex>`.
- `streamAutomationRun(runId, signal?)` — async generator yielding `AutomationEvent` over SSE until `run_finished`.
- `searchRecall(query, limit?, signal?)` / `listTeam(signal?)` / `listChannels(signal?)` / `sendChannelMessage(channelId, content, signal?)`

### Error Handling & Cancellation

```ts
import { ProrootsAPIError } from '@threatwinds/proroots';

try {
  await client.getConversation('missing-id');
} catch (err) {
  if (err instanceof ProrootsAPIError && err.isNotFound) {
    console.error('Conversation does not exist (404)');
  } else {
    throw err;
  }
}
```

Pass an `AbortSignal` (e.g., `AbortSignal.timeout(60_000)`) to any method or `runTurn({ ..., signal })` to enforce deadlines or cancel an active run cleanly.

## Related Repositories

| Repository | Description |
|---|---|
| [threatwinds/proroots](https://github.com/threatwinds/proroots) | Proroots self-hosted agent runtime + ACP IDE bridge ([docs/acp.md](https://github.com/threatwinds/proroots/blob/main/docs/acp.md)) |
| [threatwinds/proroots-sdk-go](https://github.com/threatwinds/proroots-sdk-go) | Go SDK (`github.com/threatwinds/proroots-sdk-go`) |
| [threatwinds/proroots-sdk-python](https://github.com/threatwinds/proroots-sdk-python) | Python SDK (`proroots`) |
| [threatwinds/proroots-sdk-rust](https://github.com/threatwinds/proroots-sdk-rust) | Rust SDK (`proroots`) |

## License

MIT — see [LICENSE](LICENSE).

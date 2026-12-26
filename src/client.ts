import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import WebSocket from 'ws';

import { parseStructuredOutput, schemaFromZod } from './schema.js';
import { readRuntimeUrlSync } from './runtime.js';
import {
  API_CONTRACT,
  DEFAULT_BASE_URL,
  ProrootsAPIError,
  ProrootsError,
  type Agent,
  type ApprovalDecision,
  type AutomationEvent,
  type AutomationRun,
  type AutomationRunDetail,
  type ClientToolDef,
  type CloneTeammateOptions,
  type CodeAuditFindingFilter,
  type Conversation,
  type ConversationList,
  type ConversationMessage,
  type ConversationMessagesPage,
  type ConversationTabsState,
  type CrewProvisionOptions,
  type HireCrewTeammateOptions,
  type HireTeammateOptions,
  type HookDecision,
  type KnowledgeSearchOptions,
  type Memory,
  type ProxyExchangeFilter,
  type RunEvent,
  type RunRecord,
  type SendMessageOptions,
  type ServerConfig,
  type TabActionRequest,
  type Teammate,
  type ToolHandler,
  type TurnOptions,
  type TurnResult,
  type UserProfile,
  type Workspace,
  type WorkspaceOptions,
} from './types.js';

/** Configuration options for constructing a {@link ProrootsClient}. */
export interface ClientOptions {
  /** Base URL of the Proroots server (defaults to `PROROOTS_URL`, live `runtime.json`, or `http://127.0.0.1:8080`). */
  baseUrl?: string;
  /** Optional bearer token (defaults to `PROROOTS_AUTH_TOKEN`, falling back to `PROROOTS_API_KEY`). */
  authToken?: string;
  /** Optional config directory override when reading `<configDir>/runtime.json`. */
  configDir?: string;
  /** Per-request JSON API timeout in milliseconds (default `30000`). */
  timeoutMs?: number;
  /** Multipart file upload timeout in milliseconds (default `300000`). */
  uploadTimeoutMs?: number;
  /** Custom `fetch` implementation override (optional). */
  fetch?: typeof globalThis.fetch;
}

/** Options for {@link ProrootsClient.runAutomation}. */
export interface RunAutomationOptions {
  inputs?: Record<string, unknown>;
  dryRun?: boolean;
  useDraft?: boolean;
}

function isLoopbackHost(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!clean) return false;
  if (clean === 'localhost' || clean === '::1') return true;
  const ipVersion = isIP(clean);
  if (ipVersion === 4) {
    return clean.startsWith('127.');
  }
  if (ipVersion === 6) {
    return clean === '::1' || clean === '0:0:0:0:0:0:0:1' || clean.startsWith('::ffff:127.');
  }
  return false;
}

function escapeSegment(value: string, field = 'id'): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new ProrootsError(`proroots: ${field} is required`);
  }
  if (
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    trimmed.includes('\0') ||
    /%2f|%5c/i.test(trimmed)
  ) {
    throw new ProrootsError(`proroots: invalid ${field} segment`);
  }
  return encodeURIComponent(trimmed);
}

function normalizeUrl(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch (err) {
    throw new ProrootsError(`proroots: invalid base URL ${JSON.stringify(raw)}: ${String(err)}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ProrootsError(`proroots: unsupported base URL scheme ${parsed.protocol}`);
  }
  return parsed;
}

function composeSignal(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!external) return timeoutSignal;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([external, timeoutSignal]);
  }
  const controller = new AbortController();
  const onAbort = (src: AbortSignal) => () => controller.abort(src.reason);
  if (external.aborted) {
    controller.abort(external.reason);
    return controller.signal;
  }
  external.addEventListener('abort', onAbort(external), { once: true });
  timeoutSignal.addEventListener('abort', onAbort(timeoutSignal), { once: true });
  return controller.signal;
}

/**
 * Thin HTTP + WebSocket + SSE client for a running Proroots server (`api_contract = 1`).
 *
 * Reads `PROROOTS_URL` and `PROROOTS_AUTH_TOKEN` (or `PROROOTS_API_KEY`) by default,
 * refuses to send bearer tokens over cleartext `http://` to non-loopback hosts,
 * disables automatic HTTP redirects, and validates URL path segments.
 */
export class ProrootsClient {
  readonly baseUrl: string;
  private readonly parsedUrl: URL;
  private readonly authToken: string;
  private readonly timeoutMs: number;
  private readonly uploadTimeoutMs: number;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(options: ClientOptions = {}) {
    const rawUrl = (
      options.baseUrl?.trim() ||
      process.env.PROROOTS_URL?.trim() ||
      readRuntimeUrlSync(options.configDir) ||
      DEFAULT_BASE_URL
    )
      .trim()
      .replace(/\/+$/, '');
    this.parsedUrl = normalizeUrl(rawUrl);
    this.baseUrl = rawUrl;
    this.authToken = (
      options.authToken ??
      process.env.PROROOTS_AUTH_TOKEN ??
      process.env.PROROOTS_API_KEY ??
      ''
    ).trim();
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.uploadTimeoutMs = options.uploadTimeoutMs ?? 300_000;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);

    this.checkTransportSecurity();
  }

  private checkTransportSecurity(): void {
    if (
      this.authToken &&
      this.parsedUrl.protocol === 'http:' &&
      !isLoopbackHost(this.parsedUrl.hostname)
    ) {
      throw new ProrootsError(
        `proroots: refusing to send auth token over cleartext http:// to non-loopback host ${this.parsedUrl.hostname}`,
      );
    }
  }

  private buildHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {};
    if (this.authToken) {
      headers.Authorization = `Bearer ${this.authToken}`;
    }
    if (extra) {
      Object.assign(headers, extra);
    }
    return headers;
  }

  private async requestJson<T>(
    method: string,
    path: string,
    opts: {
      body?: unknown;
      rawBody?: string | Uint8Array;
      contentType?: string;
      headers?: Record<string, string>;
      timeoutMs?: number;
      signal?: AbortSignal;
      expectVoid?: boolean;
    } = {},
  ): Promise<T> {
    this.checkTransportSecurity();
    const headers = this.buildHeaders(opts.headers);
    let body: BodyInit | undefined;

    if (opts.rawBody !== undefined) {
      body = opts.rawBody as BodyInit;
      if (opts.contentType) {
        headers['Content-Type'] = opts.contentType;
      }
    } else if (opts.body !== undefined) {
      body = JSON.stringify(opts.body);
      headers['Content-Type'] = opts.contentType ?? 'application/json';
    }

    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers,
      body,
      redirect: 'manual',
      signal: composeSignal(opts.timeoutMs ?? this.timeoutMs, opts.signal),
    });

    if (res.status >= 300) {
      const detail = (await res.text().catch(() => '')).trim().slice(0, 4096);
      throw new ProrootsAPIError(method, path, res.status, detail);
    }

    if (opts.expectVoid || res.status === 204) {
      return undefined as T;
    }

    const text = await res.text();
    if (!text.trim()) {
      return undefined as T;
    }
    return JSON.parse(text) as T;
  }

  // --- Config & Discovery ---

  /** Fetches server configuration from `GET /api/config`. */
  async getConfig(signal?: AbortSignal): Promise<ServerConfig> {
    return this.requestJson<ServerConfig>('GET', '/api/config', { signal });
  }

  /** Verifies that the server implements `API_CONTRACT === 1` and returns its config. */
  async checkContract(signal?: AbortSignal): Promise<ServerConfig> {
    const cfg = await this.getConfig(signal);
    if (cfg.api_contract !== API_CONTRACT) {
      throw new ProrootsError(
        `proroots: server api_contract=${cfg.api_contract}, SDK requires ${API_CONTRACT}`,
      );
    }
    return cfg;
  }

  /** Probes unauthenticated server version via `GET /api/public/version`. */
  async getVersion(signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>('GET', '/api/public/version', { signal });
  }

  /** Lists configured models available to the workspace picker (`GET /api/models`). */
  async listModels(signal?: AbortSignal): Promise<Record<string, unknown>[]> {
    return (await this.requestJson<Record<string, unknown>[] | null>('GET', '/api/models', { signal })) ?? [];
  }

  // --- Agents ---

  /** Lists all configured agents (`GET /api/agents`). */
  async listAgents(signal?: AbortSignal): Promise<Agent[]> {
    return (await this.requestJson<Agent[] | null>('GET', '/api/agents', { signal })) ?? [];
  }

  /** Fetches a single agent definition by ID (`GET /api/agents/{id}`). */
  async getAgent(agentId: string, signal?: AbortSignal): Promise<Agent> {
    const seg = escapeSegment(agentId, 'agentId');
    return this.requestJson<Agent>('GET', `/api/agents/${seg}`, { signal });
  }

  /** Registers or updates an agent from raw YAML via `POST /api/agents?id={id}`. */
  async createAgentYaml(
    agentId: string,
    yamlContent: string,
    signal?: AbortSignal,
  ): Promise<Agent> {
    const qs = agentId ? `?${new URLSearchParams({ id: agentId }).toString()}` : '';
    return this.requestJson<Agent>('POST', `/api/agents${qs}`, {
      rawBody: yamlContent,
      contentType: 'application/x-yaml',
      signal,
    });
  }

  /** Deletes an agent definition (`DELETE /api/agents/{id}`). */
  async deleteAgent(agentId: string, signal?: AbortSignal): Promise<void> {
    const seg = escapeSegment(agentId, 'agentId');
    await this.requestJson<void>('DELETE', `/api/agents/${seg}`, {
      signal,
      expectVoid: true,
    });
  }

  /** Hot-reloads agent YAML definitions from disk (`POST /api/agents/reload`). */
  async reloadAgents(signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>('POST', '/api/agents/reload', { signal });
  }

  // --- Conversations ---

  /** Creates a new conversation, optionally binding a workspace `cwd`. */
  async createConversation(title = '', cwd = '', signal?: AbortSignal): Promise<Conversation> {
    const created = await this.requestJson<Conversation>('POST', '/api/conversations', {
      body: { title },
      signal,
    });
    if (cwd) {
      try {
        await this.setConversationCwd(created.id, cwd, signal);
        created.cwd = cwd;
      } catch (err) {
        await this.deleteConversation(created.id).catch(() => undefined);
        throw err;
      }
    }
    return created;
  }

  /** Fetches a conversation and its transcript (`GET /api/conversations/{id}`). */
  async getConversation(conversationId: string, signal?: AbortSignal): Promise<Conversation> {
    const seg = escapeSegment(conversationId, 'conversationId');
    return this.requestJson<Conversation>('GET', `/api/conversations/${seg}`, { signal });
  }

  /** Lists conversations with optional `cwd` and pagination `cursor` filters. */
  async listConversations(
    opts: { cwd?: string; cursor?: string } = {},
    signal?: AbortSignal,
  ): Promise<ConversationList> {
    const params = new URLSearchParams();
    if (opts.cwd) params.set('cwd', opts.cwd);
    if (opts.cursor) params.set('cursor', opts.cursor);
    const qs = params.toString();
    const raw = await this.requestJson<ConversationList | Conversation[]>(
      'GET',
      `/api/conversations${qs ? `?${qs}` : ''}`,
      { signal },
    );
    if (Array.isArray(raw)) {
      return { conversations: raw };
    }
    return raw;
  }

  /** Deletes a conversation (`DELETE /api/conversations/{id}`). */
  async deleteConversation(conversationId: string, signal?: AbortSignal): Promise<void> {
    const seg = escapeSegment(conversationId, 'conversationId');
    await this.requestJson<void>('DELETE', `/api/conversations/${seg}`, {
      signal,
      expectVoid: true,
    });
  }

  /** Updates a conversation's title (`PATCH /api/conversations/{id}/title`). */
  async setConversationTitle(
    conversationId: string,
    title: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const seg = escapeSegment(conversationId, 'conversationId');
    await this.requestJson<void>('PATCH', `/api/conversations/${seg}/title`, {
      body: { title },
      signal,
      expectVoid: true,
    });
  }

  /** Binds a conversation to a workspace directory (`PATCH /api/conversations/{id}/cwd`). */
  async setConversationCwd(
    conversationId: string,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const seg = escapeSegment(conversationId, 'conversationId');
    await this.requestJson<void>('PATCH', `/api/conversations/${seg}/cwd`, {
      body: { cwd },
      signal,
      expectVoid: true,
    });
  }

  /** Sets tool approval mode (`"auto"` or `"ask"`) via `PATCH /api/conversations/{id}/tool-mode`. */
  async setConversationToolMode(
    conversationId: string,
    mode: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const seg = escapeSegment(conversationId, 'conversationId');
    await this.requestJson<void>('PATCH', `/api/conversations/${seg}/tool-mode`, {
      body: { tool_mode: mode },
      signal,
      expectVoid: true,
    });
  }

  /** Sets reasoning effort (e.g. `"low"`, `"medium"`, `"high"`) via `PATCH /api/conversations/{id}/reasoning-effort`. */
  async setConversationReasoningEffort(
    conversationId: string,
    effort: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const seg = escapeSegment(conversationId, 'conversationId');
    await this.requestJson<void>('PATCH', `/api/conversations/${seg}/reasoning-effort`, {
      body: { reasoning_effort: effort },
      signal,
      expectVoid: true,
    });
  }

  /** Sets per-thread isolation (`""`, `"sandbox"`, or `"full"`) via `PATCH /api/conversations/{id}/run-mode`. */
  async setConversationRunMode(
    conversationId: string,
    runMode: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const seg = escapeSegment(conversationId, 'conversationId');
    await this.requestJson<void>('PATCH', `/api/conversations/${seg}/run-mode`, {
      body: { run_mode: runMode },
      signal,
      expectVoid: true,
    });
  }

  /** Binds a conversation to a workspace ID (`PATCH /api/conversations/{id}/workspace`). */
  async setConversationWorkspace(
    conversationId: string,
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const seg = escapeSegment(conversationId, 'conversationId');
    await this.requestJson<void>('PATCH', `/api/conversations/${seg}/workspace`, {
      body: { workspace_id: workspaceId },
      signal,
      expectVoid: true,
    });
  }

  /** Arms or clears (`""`) the selected model on a conversation (`PATCH /api/conversations/{id}/model`). */
  async setConversationModel(
    conversationId: string,
    modelRef: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const seg = escapeSegment(conversationId, 'conversationId');
    await this.requestJson<void>('PATCH', `/api/conversations/${seg}/model`, {
      body: { model_ref: modelRef },
      signal,
      expectVoid: true,
    });
  }

  /** Selects an agent on a conversation (`PATCH /api/conversations/{id}/agent`). */
  async setConversationAgent(
    conversationId: string,
    agentId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const seg = escapeSegment(conversationId, 'conversationId');
    await this.requestJson<void>('PATCH', `/api/conversations/${seg}/agent`, {
      body: { agent_id: agentId },
      signal,
      expectVoid: true,
    });
  }

  /** Fetches paginated messages (`GET /api/conversations/{id}/messages`). */
  async listConversationMessages(
    conversationId: string,
    opts: { limit?: number; beforeId?: number } = {},
    signal?: AbortSignal,
  ): Promise<ConversationMessagesPage> {
    const seg = escapeSegment(conversationId, 'conversationId');
    const params = new URLSearchParams();
    if (opts.limit && opts.limit > 0) params.set('limit', String(opts.limit));
    if (opts.beforeId && opts.beforeId > 0) params.set('before_id', String(opts.beforeId));
    const qs = params.toString();
    return this.requestJson<ConversationMessagesPage>(
      'GET',
      `/api/conversations/${seg}/messages${qs ? `?${qs}` : ''}`,
      { signal },
    );
  }

  /** Inspects Stateful Workspace tabs and context mode (`GET /api/conversations/{id}/tabs`). */
  async getConversationTabs(
    conversationId: string,
    signal?: AbortSignal,
  ): Promise<ConversationTabsState> {
    const seg = escapeSegment(conversationId, 'conversationId');
    return this.requestJson<ConversationTabsState>('GET', `/api/conversations/${seg}/tabs`, {
      signal,
    });
  }

  /** Reads one Stateful Workspace tab's live viewport (`GET /api/conversations/{id}/tabs/content`). */
  async getConversationTabContent(
    conversationId: string,
    tabId: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const seg = escapeSegment(conversationId, 'conversationId');
    if (!tabId.trim()) {
      throw new ProrootsError('proroots: tabId is required');
    }
    const qs = new URLSearchParams({ tab_id: tabId }).toString();
    return this.requestJson<Record<string, unknown>>(
      'GET',
      `/api/conversations/${seg}/tabs/content?${qs}`,
      { signal },
    );
  }

  /** Executes a Stateful Workspace tab action (`POST /api/conversations/{id}/tabs`). */
  async updateConversationTabs(
    conversationId: string,
    req: TabActionRequest,
    signal?: AbortSignal,
  ): Promise<ConversationTabsState> {
    const seg = escapeSegment(conversationId, 'conversationId');
    return this.requestJson<ConversationTabsState>('POST', `/api/conversations/${seg}/tabs`, {
      body: req,
      signal,
    });
  }

  /** Sets per-conversation context mode (`""`, `"classic"`, or `"stateful"`). */
  async setConversationContextMode(
    conversationId: string,
    contextMode: string,
    signal?: AbortSignal,
  ): Promise<ConversationTabsState> {
    return this.updateConversationTabs(
      conversationId,
      { action: 'set_mode', context_mode: contextMode },
      signal,
    );
  }

  /** Summarizes older transcript turns (`POST /api/conversations/{id}/compact`). */
  async compactConversation(
    conversationId: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const seg = escapeSegment(conversationId, 'conversationId');
    return this.requestJson<Record<string, unknown>>(
      'POST',
      `/api/conversations/${seg}/compact`,
      { body: {}, signal },
    );
  }

  /** Reverts the most recent file-mutating step (`POST /api/conversations/{id}/undo`). */
  async undoConversation(
    conversationId: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const seg = escapeSegment(conversationId, 'conversationId');
    return this.requestJson<Record<string, unknown>>('POST', `/api/conversations/${seg}/undo`, {
      body: {},
      signal,
    });
  }

  /** Reapplies the most recently undone file step (`POST /api/conversations/{id}/redo`). */
  async redoConversation(
    conversationId: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const seg = escapeSegment(conversationId, 'conversationId');
    return this.requestJson<Record<string, unknown>>('POST', `/api/conversations/${seg}/redo`, {
      body: {},
      signal,
    });
  }

  /** Forks a git-backed conversation into an isolated worktree (`POST /api/conversations/{id}/fork`). */
  async forkConversation(conversationId: string, signal?: AbortSignal): Promise<Conversation> {
    const seg = escapeSegment(conversationId, 'conversationId');
    return this.requestJson<Conversation>('POST', `/api/conversations/${seg}/fork`, { signal });
  }

  /**
   * Appends a user message to a conversation and starts an agent run (`POST /api/conversations/{id}/messages`).
   * Accepts optional per-turn overrides (output schema, system prompt, model ref, allowed tools,
   * turn/cost caps, and client hooks). Returns the created `run_id`.
   */
  async sendMessage(
    conversationId: string,
    agentId: string,
    content: string,
    attachmentIds?: string[],
    signal?: AbortSignal,
    options?: SendMessageOptions,
  ): Promise<string> {
    const seg = escapeSegment(conversationId, 'conversationId');
    const body: Record<string, unknown> = { agent_id: agentId, content };
    if (attachmentIds && attachmentIds.length > 0) {
      body.attachment_ids = attachmentIds;
    }
    if (options?.outputSchema) {
      body.output_schema = schemaFromZod(options.outputSchema);
    }
    if (options?.systemPrompt) {
      body.system_prompt = options.systemPrompt;
    }
    if (options?.modelRef) {
      body.model_ref = options.modelRef;
    }
    if (options?.allowedTools !== undefined) {
      body.allowed_tools = options.allowedTools;
    }
    if (options?.maxTurns && options.maxTurns > 0) {
      body.max_turns = options.maxTurns;
    }
    if (options?.maxCostUsd && options.maxCostUsd > 0) {
      body.max_cost_usd = options.maxCostUsd;
    }
    if (options?.clientHooks && options.clientHooks.length > 0) {
      body.client_hooks = options.clientHooks;
    }
    const data = await this.requestJson<{ run_id?: string }>(
      'POST',
      `/api/conversations/${seg}/messages`,
      { body, signal },
    );
    const runId = data?.run_id ?? '';
    if (!runId) {
      throw new ProrootsError('proroots: message accepted but server returned no run_id');
    }
    return runId;
  }

  /** Uploads a file attachment via `POST /api/conversations/{id}/attachments` and returns its attachment ID. */
  async uploadAttachment(
    conversationId: string,
    filename: string,
    data: Uint8Array | Buffer | Blob,
    contentType = 'application/octet-stream',
    signal?: AbortSignal,
  ): Promise<string> {
    this.checkTransportSecurity();
    const seg = escapeSegment(conversationId, 'conversationId');
    const path = `/api/conversations/${seg}/attachments`;
    const form = new FormData();
    const blob =
      data instanceof Blob ? data : new Blob([new Uint8Array(data)], { type: contentType });
    form.append('file', blob, filename);

    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: this.buildHeaders(),
      body: form,
      redirect: 'manual',
      signal: composeSignal(this.uploadTimeoutMs, signal),
    });
    if (res.status >= 300) {
      const detail = (await res.text().catch(() => '')).trim().slice(0, 4096);
      throw new ProrootsAPIError('POST', path, res.status, detail);
    }
    const out = (await res.json()) as { id?: string };
    return out.id ?? '';
  }

  /** Lists available slash commands (`GET /api/commands`). */
  async listCommands(
    conversationId = '',
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>[]> {
    const qs = conversationId
      ? `?${new URLSearchParams({ conversation_id: conversationId }).toString()}`
      : '';
    return (
      (await this.requestJson<Record<string, unknown>[] | null>('GET', `/api/commands${qs}`, {
        signal,
      })) ?? []
    );
  }

  /** Invokes a slash command (`POST /api/conversations/{id}/commands`) and returns any started `run_id`. */
  async runSlashCommand(
    conversationId: string,
    name: string,
    argument = '',
    signal?: AbortSignal,
  ): Promise<string> {
    const seg = escapeSegment(conversationId, 'conversationId');
    const out = await this.requestJson<{ run_id?: string }>(
      'POST',
      `/api/conversations/${seg}/commands`,
      {
        body: { name, argument },
        signal,
      },
    );
    return out?.run_id ?? '';
  }

  // --- Client-contributed tools ---

  /** Registers conversation-scoped client tools executed inside this Node.js process. */
  async declareClientTools(
    conversationId: string,
    tools: ClientToolDef[],
    signal?: AbortSignal,
  ): Promise<void> {
    const seg = escapeSegment(conversationId, 'conversationId');
    await this.requestJson<void>('POST', `/api/conversations/${seg}/client-tools`, {
      body: { tools },
      signal,
      expectVoid: true,
    });
  }

  /** Unregisters all client tools previously declared on `conversationId`. */
  async clearClientTools(conversationId: string, signal?: AbortSignal): Promise<void> {
    const seg = escapeSegment(conversationId, 'conversationId');
    await this.requestJson<void>('DELETE', `/api/conversations/${seg}/client-tools`, {
      signal,
      expectVoid: true,
    });
  }

  /** Delivers the output or error of a `client_tool_request` back to an active run. */
  async resolveClientTool(
    runId: string,
    requestId: string,
    output = '',
    error = '',
    signal?: AbortSignal,
  ): Promise<void> {
    const seg = escapeSegment(runId, 'runId');
    await this.requestJson<void>('POST', `/api/runs/${seg}/client-tool-result`, {
      body: { request_id: requestId, output, error },
      signal,
      expectVoid: true,
    });
  }

  /** Delivers a synchronous `pre_tool_use` or `post_tool_use` hook decision (`POST /api/runs/{id}/hook-result`). */
  async resolveClientHook(
    runId: string,
    hookId: string,
    decision: HookDecision,
    signal?: AbortSignal,
  ): Promise<void> {
    const seg = escapeSegment(runId, 'runId');
    const body: Record<string, unknown> = {
      hook_id: hookId,
      action: decision.action ?? 'allow',
    };
    if (decision.reason) body.reason = decision.reason;
    if (decision.updatedInput !== undefined) body.updated_input = decision.updatedInput;
    if (decision.updatedOutput !== undefined) body.updated_output = decision.updatedOutput;
    if (decision.injectContext) body.inject_context = decision.injectContext;
    await this.requestJson<void>('POST', `/api/runs/${seg}/hook-result`, {
      body,
      signal,
      expectVoid: true,
    });
  }

  // --- Runs & Live Streaming ---

  /** Triggers a one-shot unattended run via `POST /api/agents/{id}/run` and returns its `run_id`. */
  async runAgent(
    agentId: string,
    prompt: string,
    conversationId = '',
    signal?: AbortSignal,
  ): Promise<string> {
    const seg = escapeSegment(agentId, 'agentId');
    const qs = conversationId
      ? `?${new URLSearchParams({ conversation_id: conversationId }).toString()}`
      : '';
    const data = await this.requestJson<{ run_id?: string }>('POST', `/api/agents/${seg}/run${qs}`, {
      rawBody: prompt,
      contentType: 'text/plain; charset=utf-8',
      signal,
    });
    return data?.run_id ?? '';
  }

  /** Fetches run metadata (`GET /api/runs/{id}`). */
  async getRun(runId: string, signal?: AbortSignal): Promise<RunRecord> {
    const seg = escapeSegment(runId, 'runId');
    return this.requestJson<RunRecord>('GET', `/api/runs/${seg}`, { signal });
  }

  /** Lists recent runs (`GET /api/runs`). */
  async listRuns(signal?: AbortSignal): Promise<RunRecord[]> {
    return (await this.requestJson<RunRecord[] | null>('GET', '/api/runs', { signal })) ?? [];
  }

  /** Fetches persisted run events (`GET /api/runs/{id}/events`). */
  async getRunEvents(runId: string, signal?: AbortSignal): Promise<RunEvent[]> {
    const seg = escapeSegment(runId, 'runId');
    return (
      (await this.requestJson<RunEvent[] | null>('GET', `/api/runs/${seg}/events`, { signal })) ?? []
    );
  }

  /** Requests cancellation of an in-flight run (`POST /api/runs/{id}/cancel`). */
  async cancelRun(runId: string, signal?: AbortSignal): Promise<void> {
    const seg = escapeSegment(runId, 'runId');
    await this.requestJson<void>('POST', `/api/runs/${seg}/cancel`, {
      signal,
      expectVoid: true,
    });
  }

  /**
   * Resolves a pending `approval_request` (`POST /api/runs/{id}/approve`).
   * `scope` may be `""` (one-shot), `"site"`, or `"session"`.
   */
  async approveToolCall(
    runId: string,
    approvalId: string,
    allowed: boolean,
    scope = '',
    signal?: AbortSignal,
  ): Promise<void> {
    const seg = escapeSegment(runId, 'runId');
    const body: Record<string, unknown> = { approval_id: approvalId, allowed };
    if (scope) body.scope = scope;
    await this.requestJson<void>('POST', `/api/runs/${seg}/approve`, {
      body,
      signal,
      expectVoid: true,
    });
  }

  /** Answers a pending `question_request` (`POST /api/runs/{id}/answer-question`). */
  async answerQuestion(
    runId: string,
    questionId: string,
    answer: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const seg = escapeSegment(runId, 'runId');
    await this.requestJson<void>('POST', `/api/runs/${seg}/answer-question`, {
      body: { question_id: questionId, answer },
      signal,
      expectVoid: true,
    });
  }

  /** Streams live {@link RunEvent}s over WebSocket until `run_completed` / `run_failed` or socket close. */
  async *streamRun(runId: string, signal?: AbortSignal): AsyncGenerator<RunEvent, void, void> {
    this.checkTransportSecurity();
    const seg = escapeSegment(runId, 'runId');
    const wsUrl = new URL(this.baseUrl);
    wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:';
    wsUrl.pathname = `${wsUrl.pathname.replace(/\/+$/, '')}/api/runs/${seg}/stream`;

    const headers: Record<string, string> = {};
    if (this.authToken) {
      headers.Authorization = `Bearer ${this.authToken}`;
    }

    const ws = new WebSocket(wsUrl.toString(), { headers });

    const queue: RunEvent[] = [];
    let ended = false;
    let streamError: Error | null = null;
    let wake: (() => void) | null = null;

    const notify = () => {
      if (wake) {
        const fn = wake;
        wake = null;
        fn();
      }
    };

    const onAbort = () => {
      ended = true;
      try {
        ws.close();
      } catch {
        // ignore
      }
      notify();
    };

    if (signal) {
      if (signal.aborted) {
        ws.terminate();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    ws.on('message', (raw) => {
      const text = typeof raw === 'string' ? raw : raw.toString('utf8');
      try {
        const ev = JSON.parse(text) as RunEvent;
        queue.push(ev);
        notify();
      } catch {
        // ignore non-JSON frames
      }
    });

    ws.on('error', (err) => {
      if (!ended) {
        streamError = err instanceof Error ? err : new ProrootsError(String(err));
        ended = true;
        notify();
      }
    });

    ws.on('close', () => {
      ended = true;
      notify();
    });

    try {
      while (true) {
        while (queue.length > 0) {
          const ev = queue.shift()!;
          yield ev;
          if (ev.type === 'run_completed' || ev.type === 'run_failed') {
            return;
          }
        }
        if (streamError) {
          throw streamError;
        }
        if (ended) {
          return;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    } finally {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    }
  }

  /**
   * High-level agentic turn orchestrator: optionally registers `tools` (from {@link defineTool}),
   * appends the user message with per-turn overrides, streams live WebSocket events, executes
   * client tools, deterministic Pre/PostToolUse hooks, approvals, and questions, and returns the
   * accumulated {@link TurnResult}.
   */
  async runTurn<T = unknown>(options: TurnOptions<T>): Promise<TurnResult<T>> {
    const handlers: Record<string, ToolHandler> = { ...(options.toolHandlers ?? {}) };
    let declaredAuto = false;
    if (options.tools && options.tools.length > 0) {
      await this.declareClientTools(
        options.conversationId,
        options.tools.map((t) => t.definition),
        options.signal,
      );
      declaredAuto = true;
      for (const t of options.tools) {
        handlers[t.definition.name] = t.handler;
      }
    }

    const clientHooks: ('pre_tool_use' | 'post_tool_use')[] = [];
    if (options.onPreToolUse) clientHooks.push('pre_tool_use');
    if (options.onPostToolUse) clientHooks.push('post_tool_use');

    try {
      const runId = await this.sendMessage(
        options.conversationId,
        options.agentId,
        options.content,
        options.attachmentIds,
        options.signal,
        {
          outputSchema: options.outputSchema,
          systemPrompt: options.systemPrompt,
          modelRef: options.modelRef,
          allowedTools: options.allowedTools,
          maxTurns: options.maxTurns,
          maxCostUsd: options.maxCostUsd,
          clientHooks: clientHooks.length > 0 ? clientHooks : undefined,
        },
      );

      const textParts: string[] = [];
      const thinkingParts: string[] = [];
      const events: RunEvent[] = [];
      let status: TurnResult<T>['status'] = 'cancelled';
      let errorMsg = '';
      let promptTokens = 0;
      let completionTokens = 0;
      let totalTokens = 0;
      let costUsd = 0;
      let turns = 0;
      let durationMs = 0;
      let structuredOutput: T | undefined;

      const handleAbort = () => {
        void this.cancelRun(runId).catch(() => undefined);
      };
      if (options.signal) {
        options.signal.addEventListener('abort', handleAbort, { once: true });
      }

      try {
        for await (const ev of this.streamRun(runId, options.signal)) {
          events.push(ev);
          if (options.onEvent) {
            await options.onEvent(ev);
          }

          switch (ev.type) {
            case 'model_chunk':
              if (ev.content) textParts.push(ev.content);
              break;
            case 'thinking_chunk':
              if (ev.content) thinkingParts.push(ev.content);
              break;
            case 'client_tool_request': {
              const reqId = ev.approval_id ?? '';
              const toolName = ev.tool ?? '';
              const handler = handlers[toolName];
              if (!handler) {
                await this.resolveClientTool(
                  runId,
                  reqId,
                  '',
                  `no client handler registered for tool ${toolName}`,
                  options.signal,
                );
              } else {
                const inputObj =
                  ev.input && typeof ev.input === 'object' && !Array.isArray(ev.input)
                    ? (ev.input as Record<string, unknown>)
                    : {};
                try {
                  const out = await handler(inputObj);
                  await this.resolveClientTool(runId, reqId, String(out), '', options.signal);
                } catch (err) {
                  const msgText = err instanceof Error ? err.message : String(err);
                  await this.resolveClientTool(runId, reqId, '', msgText, options.signal);
                }
              }
              break;
            }
            case 'hook_request': {
              const hookId = ev.hook_id ?? '';
              let dec: HookDecision = { action: 'allow' };
              try {
                if (ev.hook_event === 'pre_tool_use' && options.onPreToolUse) {
                  dec = await options.onPreToolUse(ev);
                } else if (ev.hook_event === 'post_tool_use' && options.onPostToolUse) {
                  dec = await options.onPostToolUse(ev);
                }
              } catch (err) {
                dec = { action: 'deny', reason: err instanceof Error ? err.message : String(err) };
              }
              await this.resolveClientHook(runId, hookId, dec, options.signal);
              break;
            }
            case 'approval_request': {
              const approvalId = ev.approval_id ?? '';
              let decision: ApprovalDecision = { allowed: false, scope: '' };
              if (options.onApproval) {
                const raw = await options.onApproval(ev);
                decision = typeof raw === 'boolean' ? { allowed: raw, scope: '' } : raw;
              }
              await this.approveToolCall(
                runId,
                approvalId,
                decision.allowed,
                decision.scope ?? '',
                options.signal,
              );
              break;
            }
            case 'question_request': {
              const questionId = ev.question_id ?? '';
              const answer = options.onQuestion ? await options.onQuestion(ev) : '';
              await this.answerQuestion(runId, questionId, String(answer), options.signal);
              break;
            }
            case 'run_completed':
              status = 'completed';
              promptTokens = ev.prompt_tokens ?? 0;
              completionTokens = ev.completion_tokens ?? 0;
              totalTokens = ev.total_tokens ?? 0;
              costUsd = ev.cost_usd ?? 0;
              turns = ev.turns ?? 0;
              durationMs = ev.duration_ms ?? 0;
              structuredOutput = parseStructuredOutput<T>(
                ev.structured_output,
                options.outputSchema,
              );
              break;
            case 'run_failed':
              errorMsg = ev.error ?? 'run failed';
              status = errorMsg === 'cancelled by request' ? 'cancelled' : 'failed';
              durationMs = ev.duration_ms ?? 0;
              break;
          }
        }
      } finally {
        if (options.signal) {
          options.signal.removeEventListener('abort', handleAbort);
        }
      }

      if (options.signal?.aborted && status === 'completed') {
        status = 'cancelled';
        errorMsg = 'cancelled by request';
      }

      return {
        runId,
        status,
        text: textParts.join(''),
        thinking: thinkingParts.join(''),
        structuredOutput,
        error: errorMsg,
        promptTokens,
        completionTokens,
        totalTokens,
        costUsd,
        turns,
        durationMs,
        events,
      };
    } finally {
      if (declaredAuto) {
        await this.clearClientTools(options.conversationId).catch(() => undefined);
      }
    }
  }

  // --- Multi-step Automations ---

  /** Lists all automations (`GET /api/automations`). */
  async listAutomations(signal?: AbortSignal): Promise<Record<string, unknown>[]> {
    return (
      (await this.requestJson<Record<string, unknown>[] | null>('GET', '/api/automations', {
        signal,
      })) ?? []
    );
  }

  /** Fetches a single automation definition (`GET /api/automations/{id}`). */
  async getAutomation(id: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const seg = escapeSegment(id, 'automationId');
    return this.requestJson<Record<string, unknown>>('GET', `/api/automations/${seg}`, { signal });
  }

  /** Creates a new automation (`POST /api/automations`). */
  async createAutomation(
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>('POST', '/api/automations', {
      body: payload,
      signal,
    });
  }

  /** Updates an existing automation (`PUT /api/automations/{id}`). */
  async updateAutomation(
    id: string,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const seg = escapeSegment(id, 'automationId');
    return this.requestJson<Record<string, unknown>>('PUT', `/api/automations/${seg}`, {
      body: payload,
      signal,
    });
  }

  /** Deletes an automation (`DELETE /api/automations/{id}`). */
  async deleteAutomation(id: string, signal?: AbortSignal): Promise<void> {
    const seg = escapeSegment(id, 'automationId');
    await this.requestJson<void>('DELETE', `/api/automations/${seg}`, {
      signal,
      expectVoid: true,
    });
  }

  /** Publishes an automation's draft (`POST /api/automations/{id}/publish`). */
  async publishAutomation(id: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const seg = escapeSegment(id, 'automationId');
    return this.requestJson<Record<string, unknown>>('POST', `/api/automations/${seg}/publish`, {
      signal,
    });
  }

  /** Starts an automation run (`POST /api/automations/{id}/run`). */
  async runAutomation(
    id: string,
    opts: RunAutomationOptions = {},
    signal?: AbortSignal,
  ): Promise<AutomationRun> {
    const seg = escapeSegment(id, 'automationId');
    const body: Record<string, unknown> = {};
    if (opts.inputs) body.inputs = opts.inputs;
    if (opts.dryRun) body.dry_run = true;
    if (opts.useDraft) body.use_draft = true;
    return this.requestJson<AutomationRun>('POST', `/api/automations/${seg}/run`, {
      body,
      signal,
    });
  }

  /** Lists runs for an automation (`GET /api/automations/{id}/runs`). */
  async listAutomationRuns(
    id: string,
    opts: { status?: string; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<AutomationRun[]> {
    const seg = escapeSegment(id, 'automationId');
    const params = new URLSearchParams();
    if (opts.status) params.set('status', opts.status);
    if (opts.limit && opts.limit > 0) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return (
      (await this.requestJson<AutomationRun[] | null>(
        'GET',
        `/api/automations/${seg}/runs${qs ? `?${qs}` : ''}`,
        { signal },
      )) ?? []
    );
  }

  /** Fetches an automation run and its step records (`GET /api/automation-runs/{runId}`). */
  async getAutomationRun(runId: string, signal?: AbortSignal): Promise<AutomationRunDetail> {
    const seg = escapeSegment(runId, 'runId');
    return this.requestJson<AutomationRunDetail>('GET', `/api/automation-runs/${seg}`, { signal });
  }

  /** Cancels a running automation (`POST /api/automation-runs/{runId}/cancel`). */
  async cancelAutomationRun(runId: string, signal?: AbortSignal): Promise<void> {
    const seg = escapeSegment(runId, 'runId');
    await this.requestJson<void>('POST', `/api/automation-runs/${seg}/cancel`, {
      signal,
      expectVoid: true,
    });
  }

  /** Approves a paused approval step (`POST /api/automation-runs/{runId}/approve`). */
  async approveAutomationRun(
    runId: string,
    note = '',
    signal?: AbortSignal,
  ): Promise<AutomationRun> {
    const seg = escapeSegment(runId, 'runId');
    return this.requestJson<AutomationRun>('POST', `/api/automation-runs/${seg}/approve`, {
      body: { note },
      signal,
    });
  }

  /** Rejects a paused approval step (`POST /api/automation-runs/{runId}/reject`). */
  async rejectAutomationRun(
    runId: string,
    note = '',
    signal?: AbortSignal,
  ): Promise<AutomationRun> {
    const seg = escapeSegment(runId, 'runId');
    return this.requestJson<AutomationRun>('POST', `/api/automation-runs/${seg}/reject`, {
      body: { note },
      signal,
    });
  }

  /**
   * Fires `POST /api/hooks/automation/{id}`, signing the raw JSON body with
   * `X-Proroots-Signature: sha256=<hex>` when `webhookSecret` is non-empty.
   */
  async triggerAutomationWebhook(
    id: string,
    payload: unknown,
    webhookSecret = '',
    signal?: AbortSignal,
  ): Promise<AutomationRun> {
    const seg = escapeSegment(id, 'automationId');
    const raw = JSON.stringify(payload);
    const headers: Record<string, string> = {};
    if (webhookSecret) {
      const digest = createHmac('sha256', webhookSecret).update(raw, 'utf8').digest('hex');
      headers['X-Proroots-Signature'] = `sha256=${digest}`;
    }
    return this.requestJson<AutomationRun>('POST', `/api/hooks/automation/${seg}`, {
      rawBody: raw,
      contentType: 'application/json',
      headers,
      signal,
    });
  }

  /** Streams live SSE {@link AutomationEvent}s from `GET /api/automation-runs/{runId}/events` until `run_finished`. */
  async *streamAutomationRun(
    runId: string,
    signal?: AbortSignal,
  ): AsyncGenerator<AutomationEvent, void, void> {
    this.checkTransportSecurity();
    const seg = escapeSegment(runId, 'runId');
    const path = `/api/automation-runs/${seg}/events`;
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: 'GET',
      headers: this.buildHeaders({ Accept: 'text/event-stream' }),
      redirect: 'manual',
      signal,
    });
    if (res.status >= 300) {
      const detail = (await res.text().catch(() => '')).trim().slice(0, 4096);
      throw new ProrootsAPIError('GET', path, res.status, detail);
    }
    if (!res.body) {
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx = buffer.indexOf('\n');
        while (idx !== -1) {
          const line = buffer.slice(0, idx).replace(/\r$/, '');
          buffer = buffer.slice(idx + 1);
          idx = buffer.indexOf('\n');

          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data) continue;
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(data) as Record<string, unknown>;
          } catch {
            continue;
          }
          const ev: AutomationEvent = {
            type: typeof parsed.type === 'string' ? parsed.type : '',
            run: parsed.run as AutomationRun | undefined,
            steps: parsed.steps as Record<string, unknown>[] | undefined,
            step_id: typeof parsed.step_id === 'string' ? parsed.step_id : undefined,
            status: typeof parsed.status === 'string' ? parsed.status : undefined,
            raw: parsed,
          };
          yield ev;
          if (ev.type === 'run_finished') {
            return;
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  // --- Recall & Team ---

  /** Searches cross-session recall memory (`GET /api/recall?q=...`). */
  async searchRecall(
    query: string,
    limit = 0,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>[]> {
    const params = new URLSearchParams({ q: query });
    if (limit > 0) params.set('limit', String(limit));
    return (
      (await this.requestJson<Record<string, unknown>[] | null>(
        'GET',
        `/api/recall?${params.toString()}`,
        { signal },
      )) ?? []
    );
  }

  /** Fetches the Proroots team overview (`GET /api/team`). */
  async listTeam(signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>('GET', '/api/team', { signal });
  }

  /** Lists team channels (`GET /api/team/channels`). */
  async listChannels(signal?: AbortSignal): Promise<Record<string, unknown>[]> {
    return (
      (await this.requestJson<Record<string, unknown>[] | null>('GET', '/api/team/channels', {
        signal,
      })) ?? []
    );
  }

  /** Posts a message to a team channel (`POST /api/team/channels/{id}/messages`). */
  async sendChannelMessage(
    channelId: string,
    content: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const seg = escapeSegment(channelId, 'channelId');
    return this.requestJson<Record<string, unknown>>(
      'POST',
      `/api/team/channels/${seg}/messages`,
      {
        body: { content },
        signal,
      },
    );
  }

  // --- Workspaces ---

  async listWorkspaces(signal?: AbortSignal): Promise<Workspace[]> {
    return (await this.requestJson<Workspace[] | null>('GET', '/api/workspaces', { signal })) ?? [];
  }

  async getWorkspace(workspaceId: string, signal?: AbortSignal): Promise<Workspace> {
    const seg = escapeSegment(workspaceId, 'workspaceId');
    return this.requestJson<Workspace>('GET', `/api/workspaces/${seg}`, { signal });
  }

  async createWorkspace(opts: WorkspaceOptions, signal?: AbortSignal): Promise<Workspace> {
    return this.requestJson<Workspace>('POST', '/api/workspaces', { body: opts, signal });
  }

  async updateWorkspace(
    workspaceId: string,
    opts: WorkspaceOptions,
    signal?: AbortSignal,
  ): Promise<Workspace> {
    const seg = escapeSegment(workspaceId, 'workspaceId');
    return this.requestJson<Workspace>('PATCH', `/api/workspaces/${seg}`, { body: opts, signal });
  }

  async deleteWorkspace(workspaceId: string, signal?: AbortSignal): Promise<void> {
    const seg = escapeSegment(workspaceId, 'workspaceId');
    await this.requestJson<void>('DELETE', `/api/workspaces/${seg}`, { signal, expectVoid: true });
  }

  // --- Team, Multi-Project Crew, Channels, Work Orders & Peer Activity ---

  async hireTeammate(opts: HireTeammateOptions, signal?: AbortSignal): Promise<Teammate> {
    return this.requestJson<Teammate>('POST', '/api/team/teammates', { body: opts, signal });
  }

  async cloneTeammate(
    teammateId: string,
    opts: CloneTeammateOptions,
    signal?: AbortSignal,
  ): Promise<Teammate> {
    const seg = escapeSegment(teammateId, 'teammateId');
    return this.requestJson<Teammate>('POST', `/api/team/teammates/${seg}/clone`, {
      body: opts,
      signal,
    });
  }

  async getTeammate(teammateId: string, signal?: AbortSignal): Promise<Teammate> {
    const seg = escapeSegment(teammateId, 'teammateId');
    return this.requestJson<Teammate>('GET', `/api/team/teammates/${seg}`, { signal });
  }

  async updateTeammate(
    teammateId: string,
    patch: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Teammate> {
    const seg = escapeSegment(teammateId, 'teammateId');
    return this.requestJson<Teammate>('PUT', `/api/team/teammates/${seg}`, {
      body: patch,
      signal,
    });
  }

  async deleteTeammate(teammateId: string, signal?: AbortSignal): Promise<void> {
    const seg = escapeSegment(teammateId, 'teammateId');
    await this.requestJson<void>('DELETE', `/api/team/teammates/${seg}`, {
      signal,
      expectVoid: true,
    });
  }

  async createChannel(
    name: string,
    description: string,
    workspaceId = '',
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const body: Record<string, unknown> = { name, description };
    if (workspaceId) body.workspace_id = workspaceId;
    return this.requestJson<Record<string, unknown>>('POST', '/api/team/channels', {
      body,
      signal,
    });
  }

  async getChannel(channelId: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const seg = escapeSegment(channelId, 'channelId');
    return this.requestJson<Record<string, unknown>>('GET', `/api/team/channels/${seg}`, {
      signal,
    });
  }

  async listChannelMessages(
    channelId: string,
    opts: { limit?: number; beforeId?: number } = {},
    signal?: AbortSignal,
  ): Promise<ConversationMessage[]> {
    const seg = escapeSegment(channelId, 'channelId');
    const params = new URLSearchParams();
    if (opts.limit && opts.limit > 0) params.set('limit', String(opts.limit));
    if (opts.beforeId && opts.beforeId > 0) params.set('before_id', String(opts.beforeId));
    const qs = params.toString();
    const raw = await this.requestJson<ConversationMessagesPage | ConversationMessage[]>(
      'GET',
      `/api/team/channels/${seg}/messages${qs ? `?${qs}` : ''}`,
      { signal },
    );
    return Array.isArray(raw) ? raw : (raw?.messages ?? []);
  }

  async setChannelWorkspace(
    channelId: string,
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const seg = escapeSegment(channelId, 'channelId');
    return this.requestJson<Record<string, unknown>>('PUT', `/api/team/channels/${seg}/workspace`, {
      body: { workspace_id: workspaceId },
      signal,
    });
  }

  async addChannelMember(
    channelId: string,
    teammateId: string,
    role = '',
    signal?: AbortSignal,
  ): Promise<void> {
    const seg = escapeSegment(channelId, 'channelId');
    const body: Record<string, string> = { kind: 'teammate', ref_id: teammateId };
    if (role) body.role = role;
    await this.requestJson<void>('POST', `/api/team/channels/${seg}/members`, {
      body,
      signal,
      expectVoid: true,
    });
  }

  async removeChannelMember(
    channelId: string,
    teammateId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const cSeg = escapeSegment(channelId, 'channelId');
    const tSeg = escapeSegment(teammateId, 'teammateId');
    await this.requestJson<void>(
      'DELETE',
      `/api/team/channels/${cSeg}/members/teammate/${tSeg}`,
      { signal, expectVoid: true },
    );
  }

  async deleteChannel(channelId: string, signal?: AbortSignal): Promise<void> {
    const seg = escapeSegment(channelId, 'channelId');
    await this.requestJson<void>('DELETE', `/api/team/channels/${seg}`, {
      signal,
      expectVoid: true,
    });
  }

  async listWorkOrders(
    opts: { status?: string; teammateId?: string; batchId?: string } = {},
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>[]> {
    const params = new URLSearchParams();
    if (opts.status) params.set('status', opts.status);
    if (opts.teammateId) params.set('teammate_id', opts.teammateId);
    if (opts.batchId) params.set('batch_id', opts.batchId);
    const qs = params.toString();
    const out = await this.requestJson<{ work_orders?: Record<string, unknown>[] }>(
      'GET',
      `/api/team/work-orders${qs ? `?${qs}` : ''}`,
      { signal },
    );
    return out?.work_orders ?? [];
  }

  async listPeerThreads(signal?: AbortSignal): Promise<Record<string, unknown>[]> {
    const out = await this.requestJson<{ peer_threads?: Record<string, unknown>[] }>(
      'GET',
      '/api/team/peer-threads',
      { signal },
    );
    return out?.peer_threads ?? [];
  }

  async getPeerThreadMessages(
    threadId: string,
    limit = 0,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const seg = escapeSegment(threadId, 'threadId');
    const qs = limit > 0 ? `?limit=${limit}` : '';
    return this.requestJson<Record<string, unknown>>(
      'GET',
      `/api/team/peer-threads/${seg}/messages${qs}`,
      { signal },
    );
  }

  async getCrewCatalog(signal?: AbortSignal): Promise<Record<string, unknown>[]> {
    return (
      (await this.requestJson<Record<string, unknown>[] | null>('GET', '/api/admin/crew', {
        signal,
      })) ?? []
    );
  }

  async provisionCrew(
    opts: CrewProvisionOptions,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>('POST', '/api/admin/crew/provision', {
      body: opts,
      signal,
    });
  }

  async hireCrewTeammate(
    templateName: string,
    opts: HireCrewTeammateOptions = {},
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const seg = escapeSegment(templateName, 'templateName');
    return this.requestJson<Record<string, unknown>>(
      'POST',
      `/api/admin/crew/teammates/${seg}/hire`,
      { body: opts, signal },
    );
  }

  // --- Cognitive Memory, User Profile & Hybrid Knowledge Graph ---

  async getUserProfile(signal?: AbortSignal): Promise<UserProfile> {
    return this.requestJson<UserProfile>('GET', '/api/user-profile', { signal });
  }

  async saveUserProfile(content: string, signal?: AbortSignal): Promise<UserProfile> {
    return this.requestJson<UserProfile>('POST', '/api/user-profile', {
      body: { content },
      signal,
    });
  }

  async listMemories(signal?: AbortSignal): Promise<Memory[]> {
    return (await this.requestJson<Memory[] | null>('GET', '/api/memories', { signal })) ?? [];
  }

  async createMemory(content: string, signal?: AbortSignal): Promise<Memory> {
    return this.requestJson<Memory>('POST', '/api/memories', { body: { content }, signal });
  }

  async approveMemory(memoryId: string, signal?: AbortSignal): Promise<Memory> {
    const seg = escapeSegment(memoryId, 'memoryId');
    return this.requestJson<Memory>('POST', `/api/memories/${seg}/approve`, { signal });
  }

  async deleteMemory(memoryId: string, signal?: AbortSignal): Promise<void> {
    const seg = escapeSegment(memoryId, 'memoryId');
    await this.requestJson<void>('DELETE', `/api/memories/${seg}`, { signal, expectVoid: true });
  }

  async listAgentMemories(agentId: string, signal?: AbortSignal): Promise<Memory[]> {
    const seg = escapeSegment(agentId, 'agentId');
    return (
      (await this.requestJson<Memory[] | null>('GET', `/api/agents/${seg}/memories`, {
        signal,
      })) ?? []
    );
  }

  async createAgentMemory(
    agentId: string,
    content: string,
    signal?: AbortSignal,
  ): Promise<Memory> {
    const seg = escapeSegment(agentId, 'agentId');
    return this.requestJson<Memory>('POST', `/api/agents/${seg}/memories`, {
      body: { content },
      signal,
    });
  }

  async searchKnowledge(
    opts: KnowledgeSearchOptions = {},
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const params = new URLSearchParams();
    if (opts.query) params.set('q', opts.query);
    if (opts.domain) params.set('domain', opts.domain);
    if (opts.language) params.set('language', opts.language);
    if (opts.kind) params.set('kind', opts.kind);
    if (opts.tag) params.set('tag', opts.tag);
    if (opts.space) params.set('space', opts.space);
    if (opts.workspace_id) params.set('workspace_id', opts.workspace_id);
    if (opts.teammate_id) params.set('teammate_id', opts.teammate_id);
    if (opts.agent_id) params.set('agent_id', opts.agent_id);
    if (opts.verified) params.set('verified', 'true');
    if (opts.include_superseded) params.set('include_superseded', 'true');
    if (opts.expand_related) params.set('expand_related', 'true');
    if (opts.limit && opts.limit > 0) params.set('limit', String(opts.limit));
    if (opts.offset && opts.offset > 0) params.set('offset', String(opts.offset));
    const qs = params.toString();
    return this.requestJson<Record<string, unknown>>(
      'GET',
      `/api/knowledge${qs ? `?${qs}` : ''}`,
      { signal },
    );
  }

  async getKnowledgeStats(signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>('GET', '/api/knowledge/stats', { signal });
  }

  async getKnowledge(entryId: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const seg = escapeSegment(entryId, 'entryId');
    return this.requestJson<Record<string, unknown>>('GET', `/api/knowledge/${seg}`, { signal });
  }

  async createKnowledge(
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>('POST', '/api/knowledge', {
      body: payload,
      signal,
    });
  }

  async deleteKnowledge(entryId: string, signal?: AbortSignal): Promise<void> {
    const seg = escapeSegment(entryId, 'entryId');
    await this.requestJson<void>('DELETE', `/api/knowledge/${seg}`, { signal, expectVoid: true });
  }

  async getKnowledgeGraph(
    opts: { space?: string; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const params = new URLSearchParams();
    if (opts.space) params.set('space', opts.space);
    if (opts.limit && opts.limit > 0) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return this.requestJson<Record<string, unknown>>(
      'GET',
      `/api/knowledge/graph${qs ? `?${qs}` : ''}`,
      { signal },
    );
  }

  // --- Code Audit, Reverse Lab & Traffic Lab ---

  async startCodeAudit(
    workspaceId: string,
    options: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const seg = escapeSegment(workspaceId, 'workspaceId');
    return this.requestJson<Record<string, unknown>>('POST', `/api/workspaces/${seg}/audits`, {
      body: options,
      signal,
    });
  }

  async listWorkspaceCodeAudits(
    workspaceId: string,
    opts: { branch?: string; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>[]> {
    const seg = escapeSegment(workspaceId, 'workspaceId');
    const params = new URLSearchParams();
    if (opts.branch) params.set('branch', opts.branch);
    if (opts.limit && opts.limit > 0) params.set('limit', String(opts.limit));
    const qs = params.toString();
    const out = await this.requestJson<{ scans?: Record<string, unknown>[] }>(
      'GET',
      `/api/workspaces/${seg}/audits${qs ? `?${qs}` : ''}`,
      { signal },
    );
    return out?.scans ?? [];
  }

  async listWorkspaceCodeAuditBranches(
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const seg = escapeSegment(workspaceId, 'workspaceId');
    return this.requestJson<Record<string, unknown>>(
      'GET',
      `/api/workspaces/${seg}/audits/branches`,
      { signal },
    );
  }

  async listCodeAudits(
    opts: { workspaceId?: string; branch?: string; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>[]> {
    const params = new URLSearchParams();
    if (opts.workspaceId) params.set('workspace_id', opts.workspaceId);
    if (opts.branch) params.set('branch', opts.branch);
    if (opts.limit && opts.limit > 0) params.set('limit', String(opts.limit));
    const qs = params.toString();
    const out = await this.requestJson<{ scans?: Record<string, unknown>[] }>(
      'GET',
      `/api/audits${qs ? `?${qs}` : ''}`,
      { signal },
    );
    return out?.scans ?? [];
  }

  async getCodeAudit(scanId: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const seg = escapeSegment(scanId, 'scanId');
    return this.requestJson<Record<string, unknown>>('GET', `/api/audits/${seg}`, { signal });
  }

  async cancelCodeAudit(scanId: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const seg = escapeSegment(scanId, 'scanId');
    return this.requestJson<Record<string, unknown>>('POST', `/api/audits/${seg}/cancel`, {
      signal,
    });
  }

  async listCodeAuditFindings(
    scanId: string,
    filter: CodeAuditFindingFilter = {},
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const seg = escapeSegment(scanId, 'scanId');
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(filter)) {
      if (v === undefined || v === '' || v === false) continue;
      params.set(k, v === true ? 'true' : String(v));
    }
    const qs = params.toString();
    return this.requestJson<Record<string, unknown>>(
      'GET',
      `/api/audits/${seg}/findings${qs ? `?${qs}` : ''}`,
      { signal },
    );
  }

  async triageCodeAuditFinding(
    scanId: string,
    findingId: string,
    triageStatus: string,
    note = '',
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const sSeg = escapeSegment(scanId, 'scanId');
    const fSeg = escapeSegment(findingId, 'findingId');
    return this.requestJson<Record<string, unknown>>(
      'PATCH',
      `/api/audits/${sSeg}/findings/${fSeg}`,
      {
        body: { triage_status: triageStatus, note },
        signal,
      },
    );
  }

  async remediateCodeAuditFindings(
    scanId: string,
    options: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const seg = escapeSegment(scanId, 'scanId');
    return this.requestJson<Record<string, unknown>>('POST', `/api/audits/${seg}/remediate`, {
      body: options,
      signal,
    });
  }

  async listSpecimens(
    opts: { workspaceId?: string; conversationId?: string; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>[]> {
    const params = new URLSearchParams();
    if (opts.workspaceId) params.set('workspace_id', opts.workspaceId);
    if (opts.conversationId) params.set('conversation_id', opts.conversationId);
    if (opts.limit && opts.limit > 0) params.set('limit', String(opts.limit));
    const qs = params.toString();
    const out = await this.requestJson<{ specimens?: Record<string, unknown>[] }>(
      'GET',
      `/api/relab/specimens${qs ? `?${qs}` : ''}`,
      { signal },
    );
    return out?.specimens ?? [];
  }

  async ingestSpecimen(
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>('POST', '/api/relab/specimens', {
      body: payload,
      signal,
    });
  }

  async getSpecimen(specimenId: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const seg = escapeSegment(specimenId, 'specimenId');
    return this.requestJson<Record<string, unknown>>('GET', `/api/relab/specimens/${seg}`, {
      signal,
    });
  }

  async deleteSpecimen(specimenId: string, signal?: AbortSignal): Promise<void> {
    const seg = escapeSegment(specimenId, 'specimenId');
    await this.requestJson<void>('DELETE', `/api/relab/specimens/${seg}`, {
      signal,
      expectVoid: true,
    });
  }

  async startSpecimenScan(
    specimenId: string,
    options: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const seg = escapeSegment(specimenId, 'specimenId');
    return this.requestJson<Record<string, unknown>>(
      'POST',
      `/api/relab/specimens/${seg}/scans`,
      { body: options, signal },
    );
  }

  async getSpecimenScan(scanId: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const seg = escapeSegment(scanId, 'scanId');
    return this.requestJson<Record<string, unknown>>('GET', `/api/relab/scans/${seg}`, { signal });
  }

  async getProxyStatus(signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>('GET', '/api/proxy/status', { signal });
  }

  async updateProxyConfig(
    config: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>('PUT', '/api/proxy/config', {
      body: config,
      signal,
    });
  }

  async listProxyExchanges(
    filter: ProxyExchangeFilter = {},
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(filter)) {
      if (v === undefined || v === '' || v === false) continue;
      params.set(k, v === true ? 'true' : String(v));
    }
    const qs = params.toString();
    return this.requestJson<Record<string, unknown>>(
      'GET',
      `/api/proxy/exchanges${qs ? `?${qs}` : ''}`,
      { signal },
    );
  }

  async getProxyExchange(
    exchangeId: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const seg = escapeSegment(exchangeId, 'exchangeId');
    return this.requestJson<Record<string, unknown>>('GET', `/api/proxy/exchanges/${seg}`, {
      signal,
    });
  }

  async listProxyRules(sessionId = '', signal?: AbortSignal): Promise<Record<string, unknown>> {
    const qs = sessionId ? `?${new URLSearchParams({ session_id: sessionId }).toString()}` : '';
    return this.requestJson<Record<string, unknown>>('GET', `/api/proxy/rules${qs}`, { signal });
  }

  async createProxyRule(
    rule: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>('POST', '/api/proxy/rules', {
      body: rule,
      signal,
    });
  }

  async updateProxyRule(
    ruleId: string,
    rule: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const seg = escapeSegment(ruleId, 'ruleId');
    return this.requestJson<Record<string, unknown>>('PUT', `/api/proxy/rules/${seg}`, {
      body: rule,
      signal,
    });
  }

  async deleteProxyRule(ruleId: string, signal?: AbortSignal): Promise<void> {
    const seg = escapeSegment(ruleId, 'ruleId');
    await this.requestJson<void>('DELETE', `/api/proxy/rules/${seg}`, {
      signal,
      expectVoid: true,
    });
  }

  async listProxyIntercepts(signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>('GET', '/api/proxy/intercepts', { signal });
  }

  async decideProxyIntercept(
    holdId: string,
    decision: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const seg = escapeSegment(holdId, 'holdId');
    return this.requestJson<Record<string, unknown>>(
      'POST',
      `/api/proxy/intercepts/${seg}/decide`,
      { body: decision, signal },
    );
  }

  async replayProxyRequest(
    requestPayload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>('POST', '/api/proxy/replay', {
      body: requestPayload,
      signal,
    });
  }

  async runProxyParamStudy(
    studyPayload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>('POST', '/api/proxy/studies', {
      body: studyPayload,
      signal,
    });
  }
}

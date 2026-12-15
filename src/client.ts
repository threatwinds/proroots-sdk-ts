import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import WebSocket from 'ws';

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
  type Conversation,
  type ConversationList,
  type RunEvent,
  type RunRecord,
  type ServerConfig,
  type TurnOptions,
  type TurnResult,
} from './types.js';

export interface ClientOptions {
  baseUrl?: string;
  authToken?: string;
  timeoutMs?: number;
  uploadTimeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

export interface RunAgentOptions {
  conversationId?: string;
  input?: string;
  attachmentIds?: string[];
  messageId?: number;
}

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
 * Thin HTTP + WebSocket + SSE client for a running Proroots server (API contract 1).
 */
export class ProrootsClient {
  readonly baseUrl: string;
  private readonly parsedUrl: URL;
  private readonly authToken: string;
  private readonly timeoutMs: number;
  private readonly uploadTimeoutMs: number;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(options: ClientOptions = {}) {
    const rawUrl = (options.baseUrl ?? process.env.PROROOTS_URL ?? DEFAULT_BASE_URL)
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
    this.uploadTimeoutMs = options.uploadTimeoutMs ?? 120_000;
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

  async getConfig(signal?: AbortSignal): Promise<ServerConfig> {
    return this.requestJson<ServerConfig>('GET', '/api/config', { signal });
  }

  async checkContract(signal?: AbortSignal): Promise<ServerConfig> {
    const cfg = await this.getConfig(signal);
    if (cfg.api_contract !== API_CONTRACT) {
      throw new ProrootsError(
        `proroots: server api_contract=${cfg.api_contract}, SDK requires ${API_CONTRACT}`,
      );
    }
    return cfg;
  }

  async getVersion(signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>('GET', '/api/version', { signal });
  }

  async listModels(signal?: AbortSignal): Promise<Record<string, unknown>[]> {
    return this.requestJson<Record<string, unknown>[]>('GET', '/api/models', { signal });
  }

  // --- Agents ---

  async listAgents(signal?: AbortSignal): Promise<Agent[]> {
    return this.requestJson<Agent[]>('GET', '/api/agents', { signal });
  }

  async getAgent(agentId: string, signal?: AbortSignal): Promise<Agent> {
    const seg = escapeSegment(agentId, 'agentId');
    return this.requestJson<Agent>('GET', `/api/agents/${seg}`, { signal });
  }

  async createAgentYaml(yamlContent: string, signal?: AbortSignal): Promise<Agent> {
    return this.requestJson<Agent>('POST', '/api/agents', {
      rawBody: yamlContent,
      contentType: 'application/x-yaml',
      signal,
    });
  }

  async deleteAgent(agentId: string, signal?: AbortSignal): Promise<void> {
    const seg = escapeSegment(agentId, 'agentId');
    await this.requestJson<void>('DELETE', `/api/agents/${seg}`, {
      signal,
      expectVoid: true,
    });
  }

  async reloadAgents(signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>('POST', '/api/agents/reload', { signal });
  }

  // --- Conversations ---

  async createConversation(title = '', cwd = '', signal?: AbortSignal): Promise<Conversation> {
    const body: Record<string, string> = {};
    if (title) body.title = title;
    if (cwd) body.cwd = cwd;
    return this.requestJson<Conversation>('POST', '/api/conversations', { body, signal });
  }

  async getConversation(conversationId: string, signal?: AbortSignal): Promise<Conversation> {
    const seg = escapeSegment(conversationId, 'conversationId');
    return this.requestJson<Conversation>('GET', `/api/conversations/${seg}`, { signal });
  }

  async listConversations(
    opts: { cursor?: string; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<ConversationList> {
    const params = new URLSearchParams();
    if (opts.cursor) params.set('cursor', opts.cursor);
    if (opts.limit && opts.limit > 0) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return this.requestJson<ConversationList>(
      'GET',
      `/api/conversations${qs ? `?${qs}` : ''}`,
      { signal },
    );
  }

  async deleteConversation(conversationId: string, signal?: AbortSignal): Promise<void> {
    const seg = escapeSegment(conversationId, 'conversationId');
    await this.requestJson<void>('DELETE', `/api/conversations/${seg}`, {
      signal,
      expectVoid: true,
    });
  }

  async updateConversationTitle(
    conversationId: string,
    title: string,
    signal?: AbortSignal,
  ): Promise<Conversation> {
    const seg = escapeSegment(conversationId, 'conversationId');
    return this.requestJson<Conversation>('PATCH', `/api/conversations/${seg}/title`, {
      body: { title },
      signal,
    });
  }

  async setConversationCwd(
    conversationId: string,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<Conversation> {
    const seg = escapeSegment(conversationId, 'conversationId');
    return this.requestJson<Conversation>('PATCH', `/api/conversations/${seg}/cwd`, {
      body: { cwd },
      signal,
    });
  }

  async setConversationToolMode(
    conversationId: string,
    mode: string,
    signal?: AbortSignal,
  ): Promise<Conversation> {
    const seg = escapeSegment(conversationId, 'conversationId');
    return this.requestJson<Conversation>('PATCH', `/api/conversations/${seg}/tool-mode`, {
      body: { mode },
      signal,
    });
  }

  async setConversationReasoningEffort(
    conversationId: string,
    effort: string,
    signal?: AbortSignal,
  ): Promise<Conversation> {
    const seg = escapeSegment(conversationId, 'conversationId');
    return this.requestJson<Conversation>(
      'PATCH',
      `/api/conversations/${seg}/reasoning-effort`,
      {
        body: { effort },
        signal,
      },
    );
  }

  async setConversationRunMode(
    conversationId: string,
    mode: string,
    signal?: AbortSignal,
  ): Promise<Conversation> {
    const seg = escapeSegment(conversationId, 'conversationId');
    return this.requestJson<Conversation>('PATCH', `/api/conversations/${seg}/run-mode`, {
      body: { mode },
      signal,
    });
  }

  async compactConversation(
    conversationId: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const seg = escapeSegment(conversationId, 'conversationId');
    return this.requestJson<Record<string, unknown>>(
      'POST',
      `/api/conversations/${seg}/compact`,
      { signal },
    );
  }

  async undoConversation(
    conversationId: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const seg = escapeSegment(conversationId, 'conversationId');
    return this.requestJson<Record<string, unknown>>('POST', `/api/conversations/${seg}/undo`, {
      signal,
    });
  }

  async redoConversation(
    conversationId: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const seg = escapeSegment(conversationId, 'conversationId');
    return this.requestJson<Record<string, unknown>>('POST', `/api/conversations/${seg}/redo`, {
      signal,
    });
  }

  async forkConversation(
    conversationId: string,
    opts: { title?: string; messageId?: number } = {},
    signal?: AbortSignal,
  ): Promise<Conversation> {
    const seg = escapeSegment(conversationId, 'conversationId');
    const body: Record<string, unknown> = {};
    if (opts.title) body.title = opts.title;
    if (opts.messageId && opts.messageId > 0) body.message_id = opts.messageId;
    return this.requestJson<Conversation>('POST', `/api/conversations/${seg}/fork`, {
      body,
      signal,
    });
  }

  async sendMessage(
    conversationId: string,
    content: string,
    attachmentIds?: string[],
    signal?: AbortSignal,
  ): Promise<{ id: number }> {
    const seg = escapeSegment(conversationId, 'conversationId');
    const body: Record<string, unknown> = { content };
    if (attachmentIds && attachmentIds.length > 0) {
      body.attachment_ids = attachmentIds;
    }
    return this.requestJson<{ id: number }>('POST', `/api/conversations/${seg}/messages`, {
      body,
      signal,
    });
  }

  async uploadAttachment(
    conversationId: string,
    filename: string,
    data: Uint8Array | Buffer | Blob,
    contentType = 'application/octet-stream',
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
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
    return (await res.json()) as Record<string, unknown>;
  }

  async listCommands(
    conversationId: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>[]> {
    const seg = escapeSegment(conversationId, 'conversationId');
    return this.requestJson<Record<string, unknown>[]>(
      'GET',
      `/api/conversations/${seg}/commands`,
      { signal },
    );
  }

  async runSlashCommand(
    conversationId: string,
    command: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const seg = escapeSegment(conversationId, 'conversationId');
    return this.requestJson<Record<string, unknown>>(
      'POST',
      `/api/conversations/${seg}/commands`,
      {
        body: { command },
        signal,
      },
    );
  }

  // --- Client-contributed tools ---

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

  async clearClientTools(conversationId: string, signal?: AbortSignal): Promise<void> {
    const seg = escapeSegment(conversationId, 'conversationId');
    await this.requestJson<void>('DELETE', `/api/conversations/${seg}/client-tools`, {
      signal,
      expectVoid: true,
    });
  }

  async resolveClientTool(
    runId: string,
    requestId: string,
    output = '',
    error = '',
    signal?: AbortSignal,
  ): Promise<void> {
    const seg = escapeSegment(runId, 'runId');
    const body: Record<string, string> = { request_id: requestId };
    if (output) body.output = output;
    if (error) body.error = error;
    await this.requestJson<void>('POST', `/api/runs/${seg}/client-tool-result`, {
      body,
      signal,
      expectVoid: true,
    });
  }

  // --- Runs & Live Streaming ---

  async runAgent(
    agentId: string,
    opts: RunAgentOptions = {},
    signal?: AbortSignal,
  ): Promise<{ run_id: string }> {
    const seg = escapeSegment(agentId, 'agentId');
    const body: Record<string, unknown> = {};
    if (opts.conversationId) body.conversation_id = opts.conversationId;
    if (opts.input) body.input = opts.input;
    if (opts.attachmentIds && opts.attachmentIds.length > 0) {
      body.attachment_ids = opts.attachmentIds;
    }
    if (opts.messageId && opts.messageId > 0) body.message_id = opts.messageId;
    return this.requestJson<{ run_id: string }>('POST', `/api/agents/${seg}/run`, {
      body,
      signal,
    });
  }

  async getRun(runId: string, signal?: AbortSignal): Promise<RunRecord> {
    const seg = escapeSegment(runId, 'runId');
    return this.requestJson<RunRecord>('GET', `/api/runs/${seg}`, { signal });
  }

  async listRuns(
    opts: { agentId?: string; status?: string; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<RunRecord[]> {
    const params = new URLSearchParams();
    if (opts.agentId) params.set('agent_id', opts.agentId);
    if (opts.status) params.set('status', opts.status);
    if (opts.limit && opts.limit > 0) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return this.requestJson<RunRecord[]>('GET', `/api/runs${qs ? `?${qs}` : ''}`, { signal });
  }

  async getRunEvents(runId: string, signal?: AbortSignal): Promise<RunEvent[]> {
    const seg = escapeSegment(runId, 'runId');
    return this.requestJson<RunEvent[]>('GET', `/api/runs/${seg}/events`, { signal });
  }

  async cancelRun(runId: string, signal?: AbortSignal): Promise<void> {
    const seg = escapeSegment(runId, 'runId');
    await this.requestJson<void>('POST', `/api/runs/${seg}/cancel`, {
      signal,
      expectVoid: true,
    });
  }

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

  async runTurn(options: TurnOptions): Promise<TurnResult> {
    const msg = await this.sendMessage(
      options.conversationId,
      options.content,
      options.attachmentIds,
      options.signal,
    );
    const { run_id: runId } = await this.runAgent(
      options.agentId,
      {
        conversationId: options.conversationId,
        attachmentIds: options.attachmentIds,
        messageId: msg.id,
      },
      options.signal,
    );

    const textParts: string[] = [];
    const thinkingParts: string[] = [];
    const events: RunEvent[] = [];
    let status: TurnResult['status'] = 'completed';
    let errorMsg = '';
    let promptTokens = 0;
    let completionTokens = 0;
    let totalTokens = 0;
    let durationMs = 0;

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
            const handler = options.toolHandlers?.[toolName];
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
            durationMs = ev.duration_ms ?? 0;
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
      error: errorMsg,
      promptTokens,
      completionTokens,
      totalTokens,
      durationMs,
      events,
    };
  }

  // --- Multi-step Automations ---

  async listAutomations(signal?: AbortSignal): Promise<Record<string, unknown>[]> {
    return this.requestJson<Record<string, unknown>[]>('GET', '/api/automations', { signal });
  }

  async getAutomation(id: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const seg = escapeSegment(id, 'automationId');
    return this.requestJson<Record<string, unknown>>('GET', `/api/automations/${seg}`, { signal });
  }

  async createAutomation(
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>('POST', '/api/automations', {
      body: payload,
      signal,
    });
  }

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

  async deleteAutomation(id: string, signal?: AbortSignal): Promise<void> {
    const seg = escapeSegment(id, 'automationId');
    await this.requestJson<void>('DELETE', `/api/automations/${seg}`, {
      signal,
      expectVoid: true,
    });
  }

  async publishAutomation(id: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const seg = escapeSegment(id, 'automationId');
    return this.requestJson<Record<string, unknown>>('POST', `/api/automations/${seg}/publish`, {
      signal,
    });
  }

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
    return this.requestJson<AutomationRun[]>(
      'GET',
      `/api/automations/${seg}/runs${qs ? `?${qs}` : ''}`,
      { signal },
    );
  }

  async getAutomationRun(runId: string, signal?: AbortSignal): Promise<AutomationRunDetail> {
    const seg = escapeSegment(runId, 'runId');
    return this.requestJson<AutomationRunDetail>('GET', `/api/automation-runs/${seg}`, { signal });
  }

  async cancelAutomationRun(runId: string, signal?: AbortSignal): Promise<void> {
    const seg = escapeSegment(runId, 'runId');
    await this.requestJson<void>('POST', `/api/automation-runs/${seg}/cancel`, {
      signal,
      expectVoid: true,
    });
  }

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

  async searchRecall(
    query: string,
    limit = 0,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>[]> {
    const params = new URLSearchParams({ q: query });
    if (limit > 0) params.set('limit', String(limit));
    return this.requestJson<Record<string, unknown>[]>('GET', `/api/recall?${params.toString()}`, {
      signal,
    });
  }

  async listTeam(signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>('GET', '/api/team', { signal });
  }

  async listChannels(signal?: AbortSignal): Promise<Record<string, unknown>[]> {
    return this.requestJson<Record<string, unknown>[]>('GET', '/api/team/channels', { signal });
  }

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
}

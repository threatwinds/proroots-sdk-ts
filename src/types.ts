export const API_CONTRACT = 1;
export const DEFAULT_BASE_URL = 'http://127.0.0.1:8080';

export class ProrootsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProrootsError';
  }
}

export class ProrootsAPIError extends ProrootsError {
  readonly method: string;
  readonly path: string;
  readonly statusCode: number;
  readonly body: string;

  constructor(method: string, path: string, statusCode: number, body = '') {
    super(`proroots: ${method} ${path}: HTTP ${statusCode}${body ? ` ${body}` : ''}`);
    this.name = 'ProrootsAPIError';
    this.method = method;
    this.path = path;
    this.statusCode = statusCode;
    this.body = body;
  }

  get isNotFound(): boolean {
    return this.statusCode === 404;
  }
}

export interface ServerConfig {
  version: string;
  api_contract: number;
  default_agent: string;
  channel?: string;
  update_available?: boolean;
  latest_version?: string;
}

export interface Agent {
  id: string;
  name: string;
  description?: string;
  model?: string;
  model_ref?: string;
  system_prompt?: string;
  tools?: string[];
}

export interface ConversationMessage {
  id?: number;
  role: string;
  content: string;
  agent_id?: string;
  created_at?: string;
}

export interface Conversation {
  id: string;
  title: string;
  cwd?: string;
  kind?: string;
  fork_of?: string;
  tool_mode?: string;
  reasoning_effort?: string;
  run_mode?: string;
  created_at?: string;
  updated_at?: string;
  messages?: ConversationMessage[];
}

export interface ConversationList {
  conversations: Conversation[];
  next_cursor?: string;
}

export interface ClientToolDef {
  name: string;
  description: string;
  schema?: Record<string, unknown>;
}

export type RunEventType =
  | 'run_started'
  | 'model_chunk'
  | 'thinking_chunk'
  | 'tool_call'
  | 'tool_result'
  | 'run_completed'
  | 'run_failed'
  | 'delegate_started'
  | 'delegate_completed'
  | 'delegate_failed'
  | 'approval_request'
  | 'approval_granted'
  | 'approval_denied'
  | 'question_request'
  | 'question_answered'
  | 'client_tool_request'
  | 'queued_message_delivered'
  | 'memory_retrieved'
  | (string & {});

export interface RunEvent {
  type: RunEventType;
  run_id?: string;
  agent?: string;
  delegation_id?: string;
  parent_delegation_id?: string;
  content?: string;
  tool?: string;
  tool_call_id?: string;
  input?: unknown;
  output?: string;
  approval_id?: string;
  question_id?: string;
  message_id?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  error?: string;
  duration_ms?: number;
}

export interface RunRecord {
  id: string;
  agent_id: string;
  conversation_id?: string;
  trigger?: string;
  status: string;
  input?: string;
  output?: string;
  error?: string;
  started_at?: string;
  finished_at?: string;
}

export interface ApprovalDecision {
  allowed: boolean;
  scope?: '' | 'site' | 'session' | (string & {});
}

export type ToolHandler = (input: Record<string, unknown>) => string | Promise<string>;
export type ApprovalHandler = (
  event: RunEvent,
) => ApprovalDecision | boolean | Promise<ApprovalDecision | boolean>;
export type QuestionHandler = (event: RunEvent) => string | Promise<string>;

export interface TurnOptions {
  conversationId: string;
  agentId: string;
  content: string;
  attachmentIds?: string[];
  toolHandlers?: Record<string, ToolHandler>;
  onApproval?: ApprovalHandler;
  onQuestion?: QuestionHandler;
  onEvent?: (event: RunEvent) => void | Promise<void>;
  signal?: AbortSignal;
}

export interface TurnResult {
  runId: string;
  status: 'completed' | 'failed' | 'cancelled';
  text: string;
  thinking: string;
  error: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  durationMs: number;
  events: RunEvent[];
}

export interface AutomationRun {
  id: string;
  automation_id: string;
  status: string;
  trigger_kind?: string;
  dry_run?: boolean;
  error?: string;
  started_at?: string;
  finished_at?: string;
  output?: unknown;
}

export interface AutomationRunDetail {
  run: AutomationRun;
  steps: Record<string, unknown>[];
}

export interface AutomationEvent {
  type: string;
  run?: AutomationRun;
  steps?: Record<string, unknown>[];
  step_id?: string;
  status?: string;
  raw: Record<string, unknown>;
}

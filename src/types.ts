export const API_CONTRACT = 1;
export const DEFAULT_BASE_URL = 'http://127.0.0.1:8080';

export const AGENT_GENERAL = 'crew-general';
export const AGENT_PLAN = 'plan';
export const AGENT_EXPLORE = 'explore';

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
  default_model?: string;
  needs_setup?: boolean;
  crew_done?: boolean;
  channel?: string;
  update_available?: boolean;
  latest_version?: string;
  browser_engine?: string;
  browser_profile_mode?: string;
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

export interface ActiveRunInfo {
  run_id: string;
  agent_id: string;
}

export interface Conversation {
  id: string;
  title: string;
  cwd?: string;
  workspace_id?: string;
  ephemeral_workspace?: string;
  kind?: string;
  fork_of?: string;
  agent_id?: string;
  model_ref?: string;
  context_mode?: string;
  tool_mode?: string;
  reasoning_effort?: string;
  run_mode?: string;
  archived?: boolean;
  bookmarked?: boolean;
  tags?: string[];
  created_at?: string;
  updated_at?: string;
  messages?: ConversationMessage[];
  has_more_messages?: boolean;
  total_messages?: number;
  active_run?: ActiveRunInfo | null;
}

export interface ConversationMessagesPage {
  messages: ConversationMessage[];
  has_more: boolean;
  total_messages: number;
}

export interface TabDescriptor {
  tab_id: string;
  kind: string;
  title?: string;
  path?: string;
  url?: string;
  offset_line?: number;
  limit_lines?: number;
  total_lines?: number;
  pinned?: boolean;
  updated_at?: string;
}

export interface ConversationTabsState {
  enabled: boolean;
  context_mode: string;
  effective_mode: string;
  tabs: TabDescriptor[];
  estimated_tokens: number;
  limits?: Record<string, unknown>;
}

export interface TabActionRequest {
  action:
    | 'set_mode'
    | 'open_file'
    | 'scroll'
    | 'pin'
    | 'unpin'
    | 'close'
    | 'clear'
    | 'reset_terminal'
    | 'reset_repl'
    | (string & {});
  context_mode?: string;
  tab_id?: string;
  path?: string;
  offset?: number;
  limit?: number;
  pinned?: boolean;
  kind?: string;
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
  | 'hook_request'
  | 'tab_updated'
  | (string & {});

export interface RunEvent {
  sequence?: number;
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
  hook_id?: string;
  hook_event?: string;
  message_id?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cost_usd?: number;
  turns?: number;
  structured_output?: unknown;
  receipt?: string;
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

export interface HookDecision {
  action?: 'allow' | 'deny' | 'modify';
  reason?: string;
  updatedInput?: Record<string, unknown>;
  updatedOutput?: string;
  injectContext?: string;
}

/** Structural duck-type compatible with Zod v3 and v4 schemas without requiring zod as a dependency. */
export interface ZodLikeSchema<T = unknown> {
  safeParse?: (
    input: unknown,
  ) => { success: true; data: T } | { success: false; error: { message?: string } };
  parse?: (input: unknown) => T;
  toJSONSchema?: () => Record<string, unknown>;
  description?: string;
  _def?: Record<string, unknown>;
  def?: Record<string, unknown>;
}

export interface BoundTool {
  definition: ClientToolDef;
  handler: ToolHandler;
}

export interface SendMessageOptions {
  outputSchema?: Record<string, unknown> | ZodLikeSchema;
  systemPrompt?: string;
  modelRef?: string;
  allowedTools?: string[];
  maxTurns?: number;
  maxCostUsd?: number;
  clientHooks?: ('pre_tool_use' | 'post_tool_use')[];
}

export type ToolHandler = (input: Record<string, unknown>) => string | Promise<string>;
export type ApprovalHandler = (
  event: RunEvent,
) => ApprovalDecision | boolean | Promise<ApprovalDecision | boolean>;
export type QuestionHandler = (event: RunEvent) => string | Promise<string>;
export type HookHandler = (event: RunEvent) => HookDecision | Promise<HookDecision>;

export interface TurnOptions<T = unknown> {
  conversationId: string;
  agentId: string;
  content: string;
  attachmentIds?: string[];
  /** Schema-bound tools built with {@link defineTool} (auto-declared and auto-cleared). */
  tools?: BoundTool[];
  toolHandlers?: Record<string, ToolHandler>;
  /** JSON Schema object or Zod schema for schema-constrained JSON output. */
  outputSchema?: Record<string, unknown> | ZodLikeSchema<T>;
  /** Ephemeral system prompt override for this single run. */
  systemPrompt?: string;
  /** Ephemeral model override (`"provider/model"`) for this single run. */
  modelRef?: string;
  /** Narrows tools available for this single run (intersection with existing grants). */
  allowedTools?: string[];
  /** Maximum model iterations for this run. */
  maxTurns?: number;
  /** Maximum estimated USD budget for this run. */
  maxCostUsd?: number;
  /** Synchronous PreToolUse hook (allow, deny, rewrite input, or inject context). */
  onPreToolUse?: HookHandler;
  /** Synchronous PostToolUse hook (rewrite output or inject context). */
  onPostToolUse?: HookHandler;
  onApproval?: ApprovalHandler;
  onQuestion?: QuestionHandler;
  onEvent?: (event: RunEvent) => void | Promise<void>;
  signal?: AbortSignal;
}

export interface TurnResult<T = unknown> {
  runId: string;
  status: 'completed' | 'failed' | 'cancelled';
  text: string;
  thinking: string;
  structuredOutput?: T;
  error: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costUsd: number;
  turns: number;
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

export interface Workspace {
  id: string;
  name: string;
  path: string;
  sandbox?: boolean;
  sandbox_image?: string;
  sandbox_setup?: string;
  conversation_count?: number;
  is_repo?: boolean;
  created_at?: string;
  updated_at?: string;
}

export interface WorkspaceOptions {
  name?: string;
  path?: string;
  sandbox?: boolean;
  sandbox_image?: string;
  sandbox_setup?: string;
}

export interface Teammate {
  id: string;
  name: string;
  agent_id: string;
  workspace_id?: string;
  home_conversation_id?: string;
  paused?: boolean;
  structure_access?: string;
  instructions?: string;
  skills?: string[];
  reports_to?: string;
  tier?: string;
  role?: string;
  department?: string;
  can_notify_human?: string;
  schedules?: Record<string, unknown>[];
}

export interface HireTeammateOptions {
  name: string;
  agent_id?: string;
  category_id?: string;
  template_member?: string;
  model_ref?: string;
  workspace_id?: string;
  structure_access?: string;
  reports_to?: string;
  tier?: string;
  role?: string;
  department?: string;
  can_notify_human?: string;
}

export interface CloneTeammateOptions {
  name: string;
  workspace_id?: string;
  role?: string;
}

export interface CrewProvisionOptions {
  categories: string[];
  teammates?: string[];
  model_ref?: string;
  workspace_id?: string;
  name_suffix?: string;
  skip_always_general?: boolean;
}

export interface HireCrewTeammateOptions {
  model_ref?: string;
  workspace_id?: string;
  name_suffix?: string;
  custom_name?: string;
}

export interface Memory {
  id: string;
  agent_id?: string;
  content: string;
  status?: string;
  source?: string;
  created_at?: string;
  updated_at?: string;
}

export interface UserProfile {
  content: string;
  draft_content?: string;
  updated_at?: string;
}

export interface KnowledgeSearchOptions {
  query?: string;
  domain?: string;
  language?: string;
  kind?: string;
  tag?: string;
  space?: string;
  workspace_id?: string;
  teammate_id?: string;
  agent_id?: string;
  verified?: boolean;
  include_superseded?: boolean;
  expand_related?: boolean;
  limit?: number;
  offset?: number;
}

export interface CodeAuditFindingFilter {
  pillar?: string;
  severity?: string;
  verdict?: string;
  triage_status?: string;
  path?: string;
  cwe?: string;
  q?: string;
  include_fp?: boolean;
  only_new?: boolean;
  limit?: number;
  offset?: number;
}

export interface ProxyExchangeFilter {
  session_id?: string;
  conversation_id?: string;
  in_scope?: boolean;
  method?: string;
  status_class?: string;
  mime?: string;
  hide_static?: boolean;
  source?: string;
  modified_only?: boolean;
  intercepted_only?: boolean;
  q?: string;
  limit?: number;
  offset?: number;
}

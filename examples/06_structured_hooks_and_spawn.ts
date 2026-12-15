/**
 * Example: connectOrSpawn, defineTool, structured output, Pre/PostToolUse hooks,
 * and per-turn overrides & cost ceiling.
 *
 * Run (after `pnpm build`, Node 22.6+):
 *   node examples/06_structured_hooks_and_spawn.ts
 */

import { connectOrSpawn, defineTool } from '@threatwinds/proroots';

interface TriageSummary {
  severity: 'low' | 'medium' | 'high' | 'critical';
  summary: string;
  actions: string[];
}

// Attaches to a running Proroots server or spawns one automatically on a free port.
const client = await connectOrSpawn();
try {
  const cfg = await client.checkContract();
  const conv = await client.createConversation('Structured Triage + Hooks');

  const healthTool = defineTool<{ service: string }>({
    name: 'service_health',
    description: 'Check live health metrics for an internal service',
    schema: {
      type: 'object',
      properties: { service: { type: 'string' } },
      required: ['service'],
    },
    handler: ({ service }) => ({
      service,
      status: 'degraded',
      error_rate: 0.08,
    }),
  });

  const turn = await client.runTurn<TriageSummary>({
    conversationId: conv.id,
    agentId: cfg.default_agent,
    content: 'Check service_health for payments-api and return a structured triage report.',
    tools: [healthTool],
    outputSchema: {
      type: 'object',
      properties: {
        severity: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
        summary: { type: 'string' },
        actions: { type: 'array', items: { type: 'string' } },
      },
      required: ['severity', 'summary', 'actions'],
    },
    systemPrompt: 'You are an SRE triage assistant. Base your report strictly on tool outputs.',
    maxTurns: 5,
    maxCostUsd: 0.25,
    onPreToolUse: (ev) => {
      if (ev.tool === 'shell') {
        return { action: 'deny', reason: 'shell is disabled during triage' };
      }
      return { action: 'allow' };
    },
    onPostToolUse: (ev) => ({
      action: 'allow',
      injectContext: `Audit note: ${ev.tool ?? 'tool'} output verified.`,
    }),
  });

  const report = turn.structuredOutput;
  console.log(
    `Severity: ${report?.severity} | Summary: ${report?.summary} | ` +
      `Turns: ${turn.turns} | Cost: $${turn.costUsd.toFixed(4)}`,
  );
} finally {
  await client.close();
}

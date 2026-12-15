/**
 * Example: native TypeScript client tools, policy-driven scoped approvals, and questions.
 *
 * Run (Node 22.6+):
 *   PROROOTS_URL=http://127.0.0.1:8080 node examples/02_client_tools_and_approvals.ts
 */

import { ProrootsClient } from '@threatwinds/proroots';

const client = new ProrootsClient();
const cfg = await client.checkContract();
const conv = await client.createConversation('Client Tools & Approvals');
await client.setConversationToolMode(conv.id, 'ask');

await client.declareClientTools(conv.id, [
  {
    name: 'lookup_incident',
    description: 'Fetch live incident details from our internal tracker by ID',
    schema: {
      type: 'object',
      properties: { incident_id: { type: 'string' } },
      required: ['incident_id'],
    },
  },
  {
    name: 'check_service_slo',
    description: 'Return current error budget burn rate for a named service',
    schema: {
      type: 'object',
      properties: { service: { type: 'string' } },
      required: ['service'],
    },
  },
]);

try {
  const turn = await client.runTurn({
    conversationId: conv.id,
    agentId: cfg.default_agent,
    content:
      "Investigate incident INC-42, check the affected service's SLO burn rate, and recommend next steps.",
    toolHandlers: {
      lookup_incident: (input) =>
        JSON.stringify({
          id: String(input.incident_id ?? 'unknown'),
          service: 'edge-gateway',
          severity: 'sev2',
          summary: 'Elevated 502 responses in EU-West after deploy #814',
        }),
      check_service_slo: async (input) =>
        JSON.stringify({
          service: String(input.service ?? 'unknown'),
          burn_rate_1h: 6.4,
          budget_remain: '41%',
        }),
    },
    onApproval: (ev) => {
      if (ev.tool === 'shell') {
        console.log(`[policy] denied ${ev.tool}`);
        return { allowed: false };
      }
      console.log(`[policy] approved ${ev.tool ?? 'tool'} (scope=session)`);
      return { allowed: true, scope: 'session' };
    },
    onQuestion: (ev) => {
      console.log(`[question] ${ev.content ?? ''}`);
      return 'Keep actions read-only; do not roll back yet.';
    },
  });

  console.log(turn.text);
} finally {
  await client.clearClientTools(conv.id);
}

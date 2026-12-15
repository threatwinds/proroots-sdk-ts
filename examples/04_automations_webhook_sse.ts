/**
 * Example: trigger an automation (HMAC webhook or direct run), stream SSE, handle approvals.
 *
 * Run (Node 22.6+):
 *   AUTOMATION_ID=my-automation WEBHOOK_SECRET=optional-secret node examples/04_automations_webhook_sse.ts
 */

import { ProrootsClient } from '@threatwinds/proroots';

const automationId = process.env.AUTOMATION_ID ?? '';
if (!automationId) {
  console.error('Set AUTOMATION_ID to an existing Proroots automation ID.');
  process.exit(1);
}

const webhookSecret = process.env.WEBHOOK_SECRET ?? '';
const autoApprove = process.env.AUTO_APPROVE === 'true';

const client = new ProrootsClient();
await client.checkContract();

const run = webhookSecret
  ? await client.triggerAutomationWebhook(
      automationId,
      { source: 'ts-sdk-example', target: 'staging' },
      webhookSecret,
    )
  : await client.runAutomation(automationId, { inputs: { target: 'staging' } });

console.log(`Started automation run ${run.id} (status=${run.status})`);

for await (const ev of client.streamAutomationRun(run.id)) {
  const status = ev.status ?? ev.run?.status ?? '';
  console.log(`[sse] type=${ev.type} step=${ev.step_id ?? ''} status=${status}`);
  if (status === 'waiting_approval' && autoApprove) {
    await client.approveAutomationRun(run.id, 'auto-approved by TypeScript SDK example');
  }
}

const detail = await client.getAutomationRun(run.id);
console.log(`Final status: ${detail.run.status} (${detail.steps.length} steps)`);

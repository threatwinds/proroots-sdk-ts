/**
 * Example: fork a git-backed conversation into two parallel review branches.
 *
 * Run (Node 22.6+):
 *   WORKSPACE_CWD=/path/to/git/repo node examples/03_fork_parallel_branches.ts
 */

import { ProrootsClient } from '@threatwinds/proroots';

const cwd = process.env.WORKSPACE_CWD ?? '';
if (!cwd) {
  console.error('Set WORKSPACE_CWD to a git repository path before running this example.');
  process.exit(1);
}

const client = new ProrootsClient();
const cfg = await client.checkContract();
const base = await client.createConversation('Base Review Context', cwd);

await client.runTurn({
  conversationId: base.id,
  agentId: cfg.default_agent,
  content: 'Briefly identify the main modules and entrypoints of this repository.',
});

const branches = [
  {
    label: 'Security',
    prompt:
      'Audit the codebase for auth, injection, or path-traversal risks. Return top 3 findings.',
  },
  {
    label: 'Performance',
    prompt: 'Identify the top 3 potential bottlenecks or memory hot spots.',
  },
] as const;

const results = await Promise.all(
  branches.map(async ({ label, prompt }) => {
    const forked = await client.forkConversation(base.id);
    await client.setConversationTitle(forked.id, `${label} Branch`);
    const turn = await client.runTurn({
      conversationId: forked.id,
      agentId: cfg.default_agent,
      content: prompt,
    });
    return { label, text: turn.text };
  }),
);

for (const { label, text } of results) {
  console.log(`\n=== ${label} ===\n${text}`);
}

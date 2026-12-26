// Example 07: auto-discover a running Proroots server via runtime.json,
// configure Stateful Workspace tabs, inspect Workspaces & the 15-category Crew
// catalog, and read Hybrid Knowledge Graph stats.

import { AGENT_GENERAL, connectOrSpawn } from '../dist/index.js';

const client = await connectOrSpawn();
try {
  const cfg = await client.checkContract();
  console.log(
    `Connected to Proroots ${cfg.version} at ${client.baseUrl} (default_agent=${cfg.default_agent || AGENT_GENERAL})`,
  );

  const workspaces = await client.listWorkspaces();
  console.log(`Registered workspaces: ${workspaces.length}`);

  const crew = await client.getCrewCatalog();
  console.log(`Crew categories available: ${crew.length}`);

  const conv = await client.createConversation('TS Stateful Tabs Demo');
  try {
    const tabs = await client.setConversationContextMode(conv.id, 'stateful');
    console.log(
      `Conversation ${conv.id} effective context mode: ${tabs.effective_mode} (open tabs: ${tabs.tabs.length})`,
    );
  } finally {
    await client.deleteConversation(conv.id);
  }

  const kStats = await client.getKnowledgeStats();
  console.log('Knowledge graph stats:', kStats);
} finally {
  await client.close();
}

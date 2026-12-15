/**
 * Example: search cross-session recall memory and post a message to a team channel.
 *
 * Run (Node 22.6+):
 *   RECALL_QUERY=incident CHANNEL_ID=optional-id node examples/05_recall_and_team_channels.ts
 */

import { ProrootsClient } from '@threatwinds/proroots';

const query = process.env.RECALL_QUERY ?? 'incident';
const channelId = process.env.CHANNEL_ID ?? '';

const client = new ProrootsClient();
await client.checkContract();

const hits = await client.searchRecall(query, 5);
console.log(`Recall hits for ${JSON.stringify(query)}: ${hits.length}`);
for (const hit of hits) {
  console.log(
    `  - [${String(hit.conversation_id ?? '')}] ${String(hit.title ?? '')}: ${String(hit.snippet ?? '')}`,
  );
}

const channels = await client.listChannels();
console.log(`\nTeam channels (${channels.length}):`);
for (const ch of channels) {
  console.log(`  - id=${String(ch.id ?? '')} name=${String(ch.name ?? '')}`);
}

if (channelId) {
  await client.sendChannelMessage(
    channelId,
    'Automated status check completed from TypeScript SDK.',
  );
  console.log(`\nPosted message to channel ${channelId}`);
}

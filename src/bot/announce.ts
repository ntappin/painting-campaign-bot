// Runs scoring on a timer and posts results to the announcements channel.
import type { Client } from 'discord.js';
import type pg from 'pg';
import { runScoring } from '../scoring/run.js';
import * as data from './data.js';
import { formatHallOfFame, formatResults } from './format.js';

export async function scoreAndAnnounce(client: Client, pool: pg.Pool, channelId: string | undefined): Promise<void> {
  const r = await runScoring(pool);
  console.log(`scoring: seasons=${r.seasons.join(',') || '-'} snapshots=${r.snapshots} challenges=${r.challenges}`);
  if (!channelId) return;
  const channel = await client.channels.fetch(channelId);
  if (!channel?.isSendable()) {
    console.warn(`announce: channel ${channelId} not found or not writable`);
    return;
  }
  for (const c of await data.unpostedResults(pool)) {
    const results = await data.challengeResults(pool, c.id, 3);
    await channel.send({ content: formatResults(c, results), allowedMentions: { parse: [] } });
    await data.markResultsPosted(pool, c.id);
  }
  for (const year of await data.unpostedSeasons(pool)) {
    const [top, months] = await Promise.all([data.seasonTop(pool, year), data.monthlyWinners(pool, year)]);
    await channel.send({ content: formatHallOfFame(year, top, months), allowedMentions: { parse: [] } });
    await data.markSeasonPosted(pool, year);
  }
}

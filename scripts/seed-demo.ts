// Demo data for trying the bot before the real season starts.
//
//   node dist/scripts/seed-demo.js add [your Discord user id] [your name]
//   node dist/scripts/seed-demo.js remove
//
// "add" makes a demo season (year 2099) that runs Aug 1 to Dec 31 2026, with
// 5 players, backlogs that move through the stages over those 5 months, and
// 5 challenges (Aug painting comp, Sep backlog burn, Oct basing, Nov speed
// painting, Dec painting comp still open). Pass your Discord user id to be
// one of the 5 players, so /log, /vote and /sheet work for you.
// It does nothing if the demo season already exists.
//
// "remove" deletes the demo season and every demo player. Run it before
// January, or the leaderboard keeps showing the demo season.
//
// On the NAS: set DEMO_DATA=add (or remove) in .env and restart the project.
import 'dotenv/config';
import type pg from 'pg';
import { closePool, getPool } from '../src/db.js';

export const DEMO_YEAR = 2099;
const DEMO_PREFIX = 'demo-';
const START = new Date('2026-08-01T04:00:00Z'); // Aug 1, midnight Toronto
const NOW = new Date();

const NAMES = ['Alex', 'Bea', 'Cam', 'Dee', 'Eli'];
const FACTIONS = ['Orcs', 'Space Knights', 'Undead', 'Elves', 'Dwarves', 'Ratmen', 'Robots', 'Pirates'];
const UNITS = ['Warriors', 'Archers', 'Cavalry', 'Hero', 'Monster', 'Tank', 'Scouts', 'Guards', 'Wizard', 'Chariot'];
const PHOTO = (who: string, what: string) =>
  `https://placehold.co/800x600/2b2d31/ffffff/png?text=${encodeURIComponent(`${who}: ${what}`)}`;

// Small seeded random, so every run makes the same data.
let seed = 20261217;
function rand(): number {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
}
const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
const pick = <T>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)]!;
const at = (y: number, m: number, d: number, h = 19) => new Date(Date.UTC(y, m - 1, d, h + 5)); // Toronto evening
const between = (a: Date, b: Date) => new Date(a.getTime() + rand() * (b.getTime() - a.getTime()));

interface Challenge { month: number; kind: string; title: string; starts: Date; ends: Date; voting?: Date; rules?: object }
const CHALLENGES: Challenge[] = [
  { month: 8, kind: 'painting_comp', title: 'August Painting Competition (demo)', starts: at(2026, 8, 1, 0), ends: at(2026, 9, 1, 0), voting: at(2026, 9, 8, 0) },
  { month: 9, kind: 'backlog_burn', title: 'Backlog Burn (demo)', starts: at(2026, 9, 1, 0), ends: at(2026, 10, 1, 0) },
  { month: 10, kind: 'basing', title: 'Basing Month (demo)', starts: at(2026, 10, 1, 0), ends: at(2026, 11, 1, 0) },
  { month: 11, kind: 'speed_painting', title: 'Speed Painting Contest (demo)', starts: at(2026, 11, 1, 0), ends: at(2026, 12, 1, 0), voting: at(2026, 12, 8, 0), rules: { timeWeight: 0.5 } },
  { month: 12, kind: 'painting_comp', title: 'December Painting Competition (demo)', starts: at(2026, 12, 1, 0), ends: at(2027, 1, 1, 0), voting: at(2027, 1, 8, 0) },
];

export async function addDemo(pool: pg.Pool, myDiscordId?: string, myName = 'Me'): Promise<string> {
  const exists = await pool.query('select 1 from seasons where year = $1', [DEMO_YEAR]);
  if (exists.rowCount) return 'Demo season already exists. Nothing changed.';

  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query(
      `insert into seasons (year, starts_on, ends_on, status) values ($1, '2026-08-01', '2026-12-31', 'active')`,
      [DEMO_YEAR],
    );

    // Players. If you gave your id and you're already a member, you're reused.
    const players: { id: string; name: string }[] = [];
    for (let i = 0; i < NAMES.length; i++) {
      const mine = i === 0 && myDiscordId;
      const discordId = mine ? myDiscordId : `${DEMO_PREFIX}${i + 1}`;
      const name = mine ? myName : `${NAMES[i]} (demo)`;
      const { rows } = await client.query(
        `insert into members (discord_user_id, display_name, created_at) values ($1, $2, $3)
         on conflict (discord_user_id) do update set left_at = null
         returning id, display_name`,
        [discordId, name, START],
      );
      players.push({ id: rows[0].id, name: rows[0].display_name });
      await client.query(
        `insert into season_members (season_year, member_id, joined_at) values ($1, $2, $3)`,
        [DEMO_YEAR, rows[0].id, START],
      );
    }

    // Backlogs: each item starts low on Aug 1 and moves up over time.
    // Each player has a different pace, so the leaderboard spreads out.
    const itemsByPlayer = new Map<string, string[]>();
    for (const [p, player] of players.entries()) {
      const pace = [0.3, 0.24, 0.18, 0.13, 0.08][p]!;
      const ids: string[] = [];
      const count = int(18, 40);
      for (let n = 0; n < count; n++) {
        const faction = pick(FACTIONS.slice(p, p + 3));
        const name = `${pick(UNITS)} ${n + 1}`;
        const models = pick([1, 1, 1, 3, 5, 5, 10, 10, 20]);
        let stage = int(1, 4);
        const added = n < count - 3 ? START : between(START, NOW); // a few added later
        const { rows } = await client.query(
          `insert into backlog_items (member_id, row_key, name, faction, model_count, stage_id, first_seen_at, last_seen_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
          [player.id, `demo|${n}`, name, faction, models, stage, added, NOW],
        );
        const itemId = rows[0].id as string;
        ids.push(itemId);
        await client.query(
          `insert into stage_events (item_id, member_id, from_stage, to_stage, model_count, seen_at) values ($1, $2, null, $3, $4, $5)`,
          [itemId, player.id, stage, models, added],
        );
        // Weekly chances to move up 1 or 2 stages.
        for (let t = added.getTime() + 7 * 864e5; t < NOW.getTime() && stage < 9; t += 7 * 864e5) {
          if (rand() > pace) continue;
          const next = Math.min(9, stage + (rand() < 0.3 ? 2 : 1));
          await client.query(
            `insert into stage_events (item_id, member_id, from_stage, to_stage, model_count, seen_at) values ($1, $2, $3, $4, $5, $6)`,
            [itemId, player.id, stage, next, models, between(new Date(t - 7 * 864e5), new Date(t))],
          );
          stage = next;
        }
        await client.query('update backlog_items set stage_id = $2 where id = $1', [itemId, stage]);
      }
      itemsByPlayer.set(player.id, ids);
    }

    // Challenges. The scoring pass sets open/voting/closed from the dates.
    const challengeIds: Record<number, string> = {};
    for (const c of CHALLENGES) {
      const { rows } = await client.query(
        `insert into challenges (season_year, month, kind, title, starts_at, ends_at, voting_closes_at, rules)
         values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
        [DEMO_YEAR, c.month, c.kind, c.title, c.starts, c.ends, c.voting ?? null, JSON.stringify(c.rules ?? {})],
      );
      challengeIds[c.month] = rows[0].id;
    }

    // Entries and votes for the voted challenges. The player whose id you
    // gave sits out of December, so you can enter and vote yourself.
    const vote = async (entryId: string, owner: string, until: Date, from: Date) => {
      for (const v of players) {
        if (v.id === owner || rand() < 0.15) continue;
        await client.query(
          `insert into votes (entry_id, voter_member_id, score, cast_at) values ($1, $2, $3, $4)`,
          [entryId, v.id, int(2, 5), between(from, until)],
        );
      }
    };
    for (const month of [8, 11, 12]) {
      const c = CHALLENGES.find((x) => x.month === month)!;
      for (const [p, player] of players.entries()) {
        if (month === 12 && (p === 0 || p === 4)) continue;
        const items = itemsByPlayer.get(player.id)!;
        const submitted = between(c.starts, month === 12 ? NOW : c.ends);
        const what = month === 11 ? 'speed paint' : 'finished model';
        const { rows } = await client.query(
          `insert into challenge_entries (challenge_id, member_id, item_id, photo_url, notes, submitted_at)
           values ($1, $2, $3, $4, $5, $6) returning id`,
          [challengeIds[month], player.id, pick(items), PHOTO(player.name, what), 'Demo entry', submitted],
        );
        const entryId = rows[0].id as string;
        if (month === 11) {
          const start = between(c.starts, submitted);
          await client.query(
            `insert into time_logs (entry_id, challenge_id, member_id, started_at, ended_at, source) values ($1, $2, $3, $4, $5, 'command')`,
            [entryId, challengeIds[month], player.id, start, new Date(start.getTime() + int(35, 180) * 60_000)],
          );
        }
        await vote(entryId, player.id, month === 12 ? NOW : c.voting!, submitted);
      }
    }

    await client.query('commit');
    return `Demo season ${DEMO_YEAR} added: ${players.length} players, 5 challenges.` +
      (myDiscordId ? ' You are one of the players.' : '');
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release();
  }
}

export async function removeDemo(pool: pg.Pool): Promise<string> {
  const exists = await pool.query('select 1 from seasons where year = $1', [DEMO_YEAR]);
  if (!exists.rowCount) return 'No demo season. Nothing to remove.';
  const client = await pool.connect();
  try {
    await client.query('begin');
    const y = [DEMO_YEAR];
    const chal = `(select id from challenges where season_year = $1)`;
    await client.query(`delete from votes where entry_id in (select id from challenge_entries where challenge_id in ${chal})`, y);
    await client.query(`delete from time_logs where challenge_id in ${chal}`, y);
    await client.query(`delete from challenge_entries where challenge_id in ${chal}`, y);
    await client.query(`delete from challenge_results where challenge_id in ${chal}`, y);
    await client.query(`delete from challenges where season_year = $1`, y);
    await client.query(`delete from score_snapshots where season_year = $1`, y);
    await client.query(`delete from season_results where season_year = $1`, y);
    // Demo backlog items have no sheet; real ones always do.
    const demoItems = `(select id from backlog_items where source_id is null and row_key like 'demo|%')`;
    await client.query(`delete from games_played where item_id in ${demoItems}`);
    await client.query(`delete from stage_events where item_id in ${demoItems}`);
    await client.query(`delete from backlog_items where id in ${demoItems}`);
    await client.query(`delete from season_members where season_year = $1`, y);
    await client.query(`delete from seasons where year = $1`, y);
    // Fake players go entirely. A real member who joined the demo stays.
    await client.query(`delete from members where discord_user_id like '${DEMO_PREFIX}%'`);
    await client.query('commit');
    return `Demo season ${DEMO_YEAR} removed.`;
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [action, myId, myName] = process.argv.slice(2);
  const pool = getPool();
  try {
    if (action === 'add') console.log(await addDemo(pool, myId || undefined, myName || undefined));
    else if (action === 'remove') console.log(await removeDemo(pool));
    else console.log('Usage: seed-demo add [your Discord user id] | seed-demo remove');
  } finally {
    await closePool();
  }
}

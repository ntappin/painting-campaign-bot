// Message text. Short lines for phones. Discord shows <t:...> in each reader's own time zone.
import type { ChallengeKind } from '../scoring/challenges.js';
import { planFor } from '../campaign/calendar.js';
import type { ChallengeInfo, LeaderRow, ResultRow } from './data.js';

const MEDALS = ['🥇', '🥈', '🥉'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export const ts = (d: Date, style: 'f' | 'R' | 'D' = 'f') => `<t:${Math.floor(d.getTime() / 1000)}:${style}>`;
const n1 = (n: number) => (Math.round(n * 10) / 10).toString();
const place = (rank: number) => MEDALS[rank - 1] ?? `${rank}.`;

export function formatLeaderboard(year: number, rows: readonly LeaderRow[], me?: string, top = 10): string {
  if (rows.length === 0) return `🏆 **${year} Leaderboard**\nNo scores yet. Check back after the next sheet sync.`;
  const line = (r: LeaderRow) =>
    `${place(r.rank)} **${r.displayName}** · ${n1(r.parts.total)}\n` +
    `-# 📦 ${n1(r.parts.backlog)} · ✅ ${n1(r.parts.completion)} · 🖌️ ${n1(r.parts.stageWork)} · 📊 ${n1(r.parts.coverage)}`;
  const out = [`🏆 **${year} Leaderboard**`, ...rows.slice(0, top).map(line)];
  const mine = me ? rows.find((r) => r.memberId === me) : undefined;
  if (mine && mine.rank > top && !rows.slice(0, top).includes(mine)) out.push('…', line(mine));
  out.push('-# 📦 backlog size · ✅ % display ready · 🖌️ stage work · 📊 stage coverage. Max 100 each.');
  return out.join('\n');
}

/** One result line, worded for the kind of challenge. */
export function formatScore(kind: ChallengeKind, r: Pick<ResultRow, 'score' | 'details'>): string {
  const d = r.details as Record<string, any>;
  switch (kind) {
    case 'painting_comp':
      return `${d.average} avg · ${d.votes} vote${d.votes === 1 ? '' : 's'}`;
    case 'speed_painting':
      return `${n1(r.score)} pts · ${d.minutes} min · ${d.average} avg`;
    case 'backlog_burn':
      return `+${n1(r.score)}% done`;
    case 'basing':
      return `${r.score} pts`;
    case 'fall_tournament':
      return `${n1(r.score)}% painted this year · ${d.painted}/${d.models} models`;
    default:
      return `${r.score} model${r.score === 1 ? '' : 's'}`;
  }
}

export function formatChallenge(
  c: ChallengeInfo,
  leaders: readonly ResultRow[],
  now: Date,
  entryCount?: number,
): string {
  const plan = planFor(c.month);
  const out = [`🎨 **${c.title}**`];
  if (plan) out.push(plan.howToWin);
  if (now < c.endsAt) out.push(`⏰ Ends ${ts(c.endsAt)} (${ts(c.endsAt, 'R')})`);
  if (c.votingClosesAt) {
    if (now >= c.endsAt) out.push(c.rules.lateEntries ? '⏰ Deadline passed. Late entries still count.' : '⏰ Entries are closed.');
    out.push(`🗳️ Voting ends ${ts(c.votingClosesAt)} (${ts(c.votingClosesAt, 'R')})`);
  }
  if (entryCount !== undefined) out.push(`📸 ${entryCount} entr${entryCount === 1 ? 'y' : 'ies'} so far`);
  if (leaders.length > 0) {
    out.push('**Leading now**');
    for (const r of leaders) out.push(`${place(r.rank)} ${r.displayName} · ${formatScore(c.kind, r)}`);
  } else {
    out.push('-# No leader yet.');
  }
  return out.join('\n');
}

export function formatResults(c: ChallengeInfo, results: readonly ResultRow[]): string {
  if (results.length === 0) return `🏁 **${c.title}** is over. No one placed this time.`;
  const out = [`🏁 **${c.title}** results`];
  for (const r of results) out.push(`${place(r.rank)} ${r.displayName} · ${formatScore(c.kind, r)}`);
  out.push('Well done, everyone! 🎉');
  return out.join('\n');
}

export function formatHallOfFame(
  year: number,
  top: readonly { rank: number; displayName: string; total: number }[],
  months: readonly { month: number; title: string; winners: string }[],
): string {
  const out = [`👑 **${year} Hall of Fame**`];
  if (top.length === 0) out.push('No final standings.');
  for (const t of top) out.push(`${place(t.rank)} ${t.displayName} · ${n1(t.total)}`);
  if (months.length > 0) {
    out.push('**Monthly winners**');
    for (const m of months) out.push(`${MONTHS[m.month - 1]} · ${m.title}: ${m.winners}`);
  }
  return out.join('\n');
}

export function formatHistoryIndex(
  champions: readonly { year: number; displayName: string; total: number }[],
  currentYear: number | null,
  currentMonths: readonly { month: number; title: string; winners: string }[],
): string {
  const out = ['👑 **Hall of Fame**'];
  if (champions.length === 0) out.push('-# No finished seasons yet.');
  for (const c of champions) out.push(`${c.year} · ${c.displayName} · ${n1(c.total)}`);
  if (currentYear && currentMonths.length > 0) {
    out.push(`**${currentYear} winners so far**`);
    for (const m of currentMonths) out.push(`${MONTHS[m.month - 1]} · ${m.title}: ${m.winners}`);
  }
  out.push('-# Use `/history year:` for one season.');
  return out.join('\n');
}

export function entryLabel(e: { number: number; displayName: string; model: string | null }): string {
  const label = `#${e.number} ${e.displayName}${e.model ? ` · ${e.model}` : ''}`;
  return label.length > 100 ? `${label.slice(0, 99)}…` : label;
}

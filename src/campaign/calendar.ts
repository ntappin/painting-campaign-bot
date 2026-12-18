import type { ChallengeKind, ChallengeRules } from '../scoring/challenges.js';

export interface ChallengePlan {
  month: number;
  kind: ChallengeKind;
  title: string;
  /** One or two short lines for /challenge. */
  howToWin: string;
  /** Last month of the window, if it runs past its own month (Table Time). */
  endMonth?: number;
  /** Days of voting after the deadline. Only for voted challenges. */
  votingDays?: number;
  rules?: ChallengeRules;
}

/** The 12 monthly challenges. Dates marked TBD in the plan use defaults here. */
export const CALENDAR: readonly ChallengePlan[] = [
  {
    month: 1, kind: 'painting_comp', title: 'January Painting Competition',
    howToWin: 'Enter one finished model with `/log entry` by the deadline. Then 5 days of voting with `/vote` (1-5). Best average wins. Late entries still count.',
    votingDays: 5,
    rules: { lateEntries: true },
  },
  {
    month: 2, kind: 'backlog_burn', title: 'Backlog Burn',
    howToWin: 'Get models to Display ready. Biggest jump in your completion % wins.',
  },
  {
    month: 3, kind: 'progress_check', title: 'Early-Year Check',
    howToWin: 'Most models taken to Playable since January 1 wins. Keep your sheet up to date.',
  },
  {
    month: 4, kind: 'basing', title: 'Basing Month',
    howToWin: 'Texture and finish bases. 2 points per model textured, 3 per model with a playable base.',
  },
  {
    month: 5, kind: 'priming', title: 'Priming Month',
    howToWin: 'Most models primed this month wins.',
  },
  {
    month: 6, kind: 'speed_painting', title: 'Speed Painting Contest',
    howToWin: 'Take one primed model to Playable. Use `/log start` and `/log stop`, then `/log entry` with a photo. Time and votes both count.',
    votingDays: 5,
    rules: { timeWeight: 0.4 }, // quality 60, time 40 (decided Dec 18 2026)
  },
  {
    month: 7, kind: 'build', title: 'Build Month',
    howToWin: 'Most models assembled this month wins.',
  },
  {
    month: 8, kind: 'painting_comp', title: 'August Painting Competition',
    howToWin: 'Enter one finished model with `/log entry` by the deadline. Then 5 days of voting with `/vote` (1-5). Best average wins. Late entries still count.',
    votingDays: 5,
    rules: { lateEntries: true },
  },
  {
    month: 9, kind: 'table_time', title: 'Table Time',
    howToWin: 'Play games with models you have not used yet this year. Most unique models played by year end wins.',
    endMonth: 12,
  },
  {
    month: 10, kind: 'fall_tournament', title: 'Hazardous Fall Tournament',
    howToWin: 'Play the tournament, then post your army list with `/log list`. The higher the share of models you painted this year, the better. Date to come.',
  },
  {
    month: 11, kind: 'progress_check', title: 'Late-Year Check',
    howToWin: 'Most models taken to Playable since January 1 wins. Keep your sheet up to date.',
  },
  {
    month: 12, kind: 'display_push', title: 'Display Push',
    howToWin: 'Most models taken to Display ready in December wins.',
  },
];

export function planFor(month: number): ChallengePlan | undefined {
  return CALENDAR.find((c) => c.month === month);
}

/** Offset of `timeZone` from UTC at `at`, in ms. */
function tzOffsetMs(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return asUtc - at.getTime();
}

/** Midnight at the start of year/month/day in `timeZone`. Month and day may overflow. */
export function zonedMidnight(year: number, month: number, day: number, timeZone: string): Date {
  const guess = Date.UTC(year, month - 1, day);
  let t = guess - tzOffsetMs(new Date(guess), timeZone);
  t = guess - tzOffsetMs(new Date(t), timeZone); // second pass for DST edges
  return new Date(t);
}

export interface ChallengeRow {
  month: number;
  kind: ChallengeKind;
  title: string;
  startsAt: Date;
  endsAt: Date;
  votingClosesAt: Date | null;
  rules: ChallengeRules;
}

/** Challenge rows for one season, with times in the club's time zone. */
export function seasonChallenges(year: number, timeZone: string): ChallengeRow[] {
  return CALENDAR.map((c) => {
    const startsAt = zonedMidnight(year, c.month, 1, timeZone);
    const endsAt = zonedMidnight(year, (c.endMonth ?? c.month) + 1, 1, timeZone);
    const votingClosesAt = c.votingDays ? zonedMidnight(year, (c.endMonth ?? c.month) + 1, 1 + c.votingDays, timeZone) : null;
    return { month: c.month, kind: c.kind, title: c.title, startsAt, endsAt, votingClosesAt, rules: c.rules ?? {} };
  });
}

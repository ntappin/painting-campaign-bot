import {
  ActionRowBuilder,
  MessageFlags,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
  type ModalSubmitInteraction,
} from 'discord.js';
import type pg from 'pg';
import * as data from './data.js';
import {
  entryLabel,
  formatChallenge,
  formatHallOfFame,
  formatHistoryIndex,
  formatLeaderboard,
} from './format.js';
import { mappingLink } from '../web/token.js';

export interface Ctx {
  pool: pg.Pool;
  now?: () => Date;
}

const NOT_A_MEMBER = "You're not in the campaign yet. Run /sheet to join and link your sheet.";
const ephemeral = (content: string) => ({ content, flags: MessageFlags.Ephemeral as const });

export async function handleCommand(i: ChatInputCommandInteraction, ctx: Ctx): Promise<void> {
  const now = ctx.now?.() ?? new Date();
  switch (i.commandName) {
    case 'leaderboard':
      return leaderboard(i, ctx);
    case 'challenge':
      return challenge(i, ctx, now);
    case 'log':
      return log(i, ctx, now);
    case 'vote':
      return vote(i, ctx, now);
    case 'history':
      return history(i, ctx);
    case 'sheet':
      return sheet(i, ctx);
    default:
      await i.reply(ephemeral('Unknown command.'));
  }
}

async function leaderboard(i: ChatInputCommandInteraction, { pool }: Ctx) {
  const year = await data.leaderboardYear(pool);
  if (!year) return void (await i.reply(ephemeral('The campaign has not started yet.')));
  const [rows, me] = await Promise.all([data.leaderboard(pool, year), data.memberByDiscordId(pool, i.user.id)]);
  await i.reply({ content: formatLeaderboard(year, rows, me?.id), allowedMentions: { parse: [] } });
}

async function challenge(i: ChatInputCommandInteraction, { pool }: Ctx, now: Date) {
  const live = await data.liveChallenges(pool, now);
  if (live.length === 0) {
    const next = await data.nextChallenge(pool, now);
    const text = next
      ? `No challenge is running. Next up: **${next.title}**, starting <t:${Math.floor(next.startsAt.getTime() / 1000)}:R>.`
      : 'No challenge is running right now.';
    return void (await i.reply(ephemeral(text)));
  }
  const parts: string[] = [];
  for (const c of live) {
    const leaders = await data.challengeResults(pool, c.id, 3);
    const count = data.ENTRY_KINDS.includes(c.kind) ? (await data.entries(pool, c.id)).length : undefined;
    parts.push(formatChallenge(c, leaders, now, count));
  }
  await i.reply({ content: parts.join('\n\n').slice(0, 2000), allowedMentions: { parse: [] } });
}

async function log(i: ChatInputCommandInteraction, { pool }: Ctx, now: Date) {
  const me = await data.memberByDiscordId(pool, i.user.id);
  if (!me) return void (await i.reply(ephemeral(NOT_A_MEMBER)));
  const sub = i.options.getSubcommand();
  if (sub === 'list') {
    const t = await data.listChallenge(pool, now);
    if (!t) return void (await i.reply(ephemeral('Army lists open during the Hazardous Fall Tournament.')));
    return void (await i.showModal(armyListModal()));
  }
  const c = await data.entryChallenge(pool, now);

  if (sub === 'start' || sub === 'stop') {
    if (!c || c.kind !== 'speed_painting') {
      return void (await i.reply(ephemeral('The speed painting timer only runs during the Speed Painting Contest.')));
    }
    if (sub === 'start') {
      if (now >= c.endsAt) return void (await i.reply(ephemeral('The speed contest has ended. You can still vote.')));
      const r = await data.startTimer(pool, c.id, me.id, now);
      if (!r.ok) return void (await i.reply(ephemeral('Your timer is already running. Use `/log stop` when you take a break or finish.')));
      return void (await i.reply(`⏱️ **${me.displayName}** started painting. Go!`));
    }
    const r = await data.stopTimer(pool, c.id, me.id, now);
    if (!r.ok) return void (await i.reply(ephemeral('No timer is running. Use `/log start` first.')));
    const mins = Math.round((r.endedAt!.getTime() - r.startedAt.getTime()) / 60000);
    return void (await i.reply(
      `⏹️ **${me.displayName}** stopped after ${mins} min. Total so far: ${r.totalMinutes} min.\n-# Done? Post it with \`/log entry\`.`,
    ));
  }

  // sub === 'entry'
  if (!c) return void (await i.reply(ephemeral('No photo challenge is open right now. See `/challenge`.')));
  const photo = i.options.getAttachment('photo', true);
  if (!photo.contentType?.startsWith('image/')) return void (await i.reply(ephemeral('Please attach a photo (an image file).')));
  const itemId = i.options.getString('model');
  if (itemId && !(await data.ownsItem(pool, me.id, itemId))) {
    return void (await i.reply(ephemeral('Pick a model from the list, or leave it blank.')));
  }
  const note = i.options.getString('note');
  const isLate = now >= c.endsAt;
  if (isLate && !c.rules.lateEntries) {
    return void (await i.reply(ephemeral('Entries closed at the deadline. You can still vote with `/vote`.')));
  }
  const saved = await data.upsertEntry(pool, {
    challengeId: c.id, memberId: me.id, itemId, photoUrl: photo.url, note, isLate, now,
  });
  const list = await data.entries(pool, c.id);
  const mine = list.find((e) => e.id === saved.id);
  const lines = [
    `📸 **${me.displayName}** ${saved.replaced ? 'updated their entry in' : 'entered'} **${c.title}**`,
    mine ? `Entry #${mine.number}${mine.model ? ` · ${mine.model}` : ''}` : '',
    note ? `> ${note}` : '',
    isLate ? '-# Late entry. It still counts.' : '',
    'Vote with `/vote` (1-5, anonymous).',
  ].filter(Boolean);
  const reply = await i.reply({
    content: lines.join('\n'),
    files: [{ attachment: photo.url, name: photo.name }],
    allowedMentions: { parse: [] },
    withResponse: true,
  });
  const msg = reply.resource?.message;
  if (msg) await data.setEntryMessage(pool, saved.id, msg.channelId, msg.id, msg.attachments.first()?.url);
  const tips: string[] = [];
  if (saved.replaced) tips.push('Your old photo was replaced, so its votes were cleared.');
  if (c.kind === 'speed_painting') tips.push('Your time comes from `/log start` and `/log stop`.');
  if (tips.length) await i.followUp(ephemeral(tips.join('\n')));
}

async function vote(i: ChatInputCommandInteraction, { pool }: Ctx, now: Date) {
  const me = await data.memberByDiscordId(pool, i.user.id);
  if (!me) return void (await i.reply(ephemeral(NOT_A_MEMBER)));
  const entryId = i.options.getString('entry', true);
  const score = i.options.getInteger('score', true);
  if (!/^[0-9a-f-]{36}$/i.test(entryId)) return void (await i.reply(ephemeral('Pick an entry from the list.')));
  const result = await data.castVote(pool, { entryId, voterId: me.id, score, now });
  const text: Record<data.VoteOutcome, string> = {
    saved: `🗳️ Your ${score} is in. Only you can see this.`,
    updated: `🗳️ Vote changed to ${score}. Only you can see this.`,
    own_entry: "You can't vote on your own entry.",
    closed: 'Voting on that entry has closed.',
    not_found: 'That entry no longer exists. Pick one from the list.',
  };
  await i.reply(ephemeral(text[result]));
}

async function history(i: ChatInputCommandInteraction, { pool }: Ctx) {
  const year = i.options.getInteger('year');
  if (year) {
    const [top, months] = await Promise.all([data.seasonTop(pool, year), data.monthlyWinners(pool, year)]);
    if (top.length === 0 && months.length === 0) return void (await i.reply(ephemeral(`No results for ${year}.`)));
    return void (await i.reply({ content: formatHallOfFame(year, top, months), allowedMentions: { parse: [] } }));
  }
  const [champions, current] = await Promise.all([data.hallOfFame(pool), data.leaderboardYear(pool)]);
  const months = current ? await data.monthlyWinners(pool, current) : [];
  await i.reply({ content: formatHistoryIndex(champions, current, months), allowedMentions: { parse: [] } });
}

async function sheet(i: ChatInputCommandInteraction, { pool }: Ctx) {
  // Running /sheet is how a player joins: it adds them if they're new.
  const name = (i.member as { displayName?: string } | null)?.displayName ?? i.user.globalName ?? i.user.username ?? 'Player';
  const me = await data.joinMember(pool, i.user.id, name);
  await i.reply(
    ephemeral(`🔗 Your sheet setup page:\n${mappingLink(me.id)}\n-# Only you can see this. The link works for 24 hours.`),
  );
}

export const ARMY_LIST_MODAL = 'army-list';

export function armyListModal(): ModalBuilder {
  const row = (input: TextInputBuilder) => new ActionRowBuilder<TextInputBuilder>().addComponents(input);
  return new ModalBuilder()
    .setCustomId(ARMY_LIST_MODAL)
    .setTitle('Fall tournament army list')
    .addComponents(
      row(
        new TextInputBuilder()
          .setCustomId('list')
          .setLabel('Paste your list (text from your list app)')
          .setStyle(TextInputStyle.Paragraph)
          .setMaxLength(4000)
          .setRequired(true),
      ),
      row(
        new TextInputBuilder()
          .setCustomId('models')
          .setLabel('How many models are in the list?')
          .setStyle(TextInputStyle.Short)
          .setMaxLength(4)
          .setRequired(true),
      ),
      row(
        new TextInputBuilder()
          .setCustomId('painted')
          .setLabel('How many of them did you paint this year?')
          .setStyle(TextInputStyle.Short)
          .setMaxLength(4)
          .setRequired(true),
      ),
    );
}

/** Reads a whole number from a modal field, or null. */
export function wholeNumber(text: string): number | null {
  const t = text.trim();
  return /^\d{1,4}$/.test(t) ? Number(t) : null;
}

export async function handleModal(i: ModalSubmitInteraction, { pool, now: clock }: Ctx): Promise<void> {
  if (i.customId !== ARMY_LIST_MODAL) return;
  const now = clock?.() ?? new Date();
  const me = await data.memberByDiscordId(pool, i.user.id);
  if (!me) return void (await i.reply(ephemeral(NOT_A_MEMBER)));
  const t = await data.listChallenge(pool, now);
  if (!t) return void (await i.reply(ephemeral('Army lists are closed.')));
  const models = wholeNumber(i.fields.getTextInputValue('models'));
  const painted = wholeNumber(i.fields.getTextInputValue('painted'));
  if (!models || models < 1) return void (await i.reply(ephemeral('Models in the list must be a whole number, 1 or more.')));
  if (painted === null || painted > models) {
    return void (await i.reply(ephemeral(`Painted this year must be a whole number from 0 to ${models}.`)));
  }
  const saved = await data.upsertArmyList(pool, {
    challengeId: t.id, memberId: me.id, listText: i.fields.getTextInputValue('list'),
    listModels: models, paintedModels: painted, now,
  });
  const pct = Math.round((painted / models) * 1000) / 10;
  await i.reply({
    content: `🛡️ **${me.displayName}** ${saved.replaced ? 'updated their' : 'posted an'} army list for **${t.title}**\n${painted} of ${models} models painted this year · ${pct}%`,
    allowedMentions: { parse: [] },
  });
}

export async function handleAutocomplete(i: AutocompleteInteraction, ctx: Ctx): Promise<void> {
  const now = ctx.now?.() ?? new Date();
  const focused = i.options.getFocused(true);
  const text = String(focused.value).toLowerCase();
  const me = await data.memberByDiscordId(ctx.pool, i.user.id);
  if (!me) return void (await i.respond([]));

  if (i.commandName === 'vote' && focused.name === 'entry') {
    const c = await data.entryChallenge(ctx.pool, now);
    if (!c) return void (await i.respond([]));
    const choices = (await data.entries(ctx.pool, c.id))
      .filter((e) => e.memberId !== me.id)
      .map((e) => ({ name: entryLabel(e), value: e.id }))
      .filter((e) => e.name.toLowerCase().includes(text))
      .slice(0, 25);
    return void (await i.respond(choices));
  }
  if (i.commandName === 'log' && focused.name === 'model') {
    const items = await data.searchBacklog(ctx.pool, me.id, text);
    return void (await i.respond(
      items.map((it) => {
        const name = `${it.name}${it.faction ? ` (${it.faction})` : ''} ×${it.model_count}`;
        return { name: name.length > 100 ? `${name.slice(0, 99)}…` : name, value: it.id };
      }),
    ));
  }
  await i.respond([]);
}

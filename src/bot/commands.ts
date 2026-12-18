import { SlashCommandBuilder } from 'discord.js';

/** Slash command definitions. Handlers are in handlers.ts. */
export const commands = [
  new SlashCommandBuilder().setName('leaderboard').setDescription('Show the campaign leaderboard'),
  new SlashCommandBuilder().setName('challenge').setDescription("Show this month's challenge and who leads"),
  new SlashCommandBuilder()
    .setName('log')
    .setDescription('Enter a challenge or time your speed paint')
    .addSubcommand((s) =>
      s
        .setName('entry')
        .setDescription('Enter a photo in the painting or speed challenge')
        .addAttachmentOption((o) => o.setName('photo').setDescription('Photo of your model').setRequired(true))
        .addStringOption((o) =>
          o.setName('model').setDescription('Which model from your backlog').setAutocomplete(true),
        )
        .addStringOption((o) => o.setName('note').setDescription('Short note (optional)').setMaxLength(200)),
    )
    .addSubcommand((s) => s.setName('list').setDescription('Post the army list you played at the fall tournament'))
    .addSubcommand((s) => s.setName('start').setDescription('Start your speed painting timer'))
    .addSubcommand((s) => s.setName('stop').setDescription('Stop your speed painting timer')),
  new SlashCommandBuilder()
    .setName('vote')
    .setDescription('Vote 1-5 on an entry. Votes are anonymous.')
    .addStringOption((o) => o.setName('entry').setDescription('Pick an entry').setRequired(true).setAutocomplete(true))
    .addIntegerOption((o) =>
      o
        .setName('score')
        .setDescription('1 = needs work, 5 = amazing')
        .setRequired(true)
        .addChoices(
          { name: '1', value: 1 },
          { name: '2', value: 2 },
          { name: '3', value: 3 },
          { name: '4', value: 4 },
          { name: '5', value: 5 },
        ),
    ),
  new SlashCommandBuilder()
    .setName('history')
    .setDescription('Show the Hall of Fame and past winners')
    .addIntegerOption((o) => o.setName('year').setDescription('Season year, like 2027').setMinValue(2027)),
  new SlashCommandBuilder().setName('sheet').setDescription('Get a private link to set up your Google Sheet'),
];

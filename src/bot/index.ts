import { Client, Events, GatewayIntentBits, MessageFlags } from 'discord.js';
import { loadConfig } from '../config.js';
import { getPool } from '../db.js';
import { scoreAndAnnounce } from './announce.js';
import { handleAutocomplete, handleCommand, handleModal } from './handlers.js';

const config = loadConfig();
const pool = getPool(config.DATABASE_URL);
const client = new Client({ intents: [GatewayIntentBits.Guilds] });

async function tick() {
  try {
    await scoreAndAnnounce(client, pool, config.ANNOUNCE_CHANNEL_ID);
  } catch (err) {
    console.error('scoring failed', err);
  }
}

client.once(Events.ClientReady, (c) => {
  console.log(`Logged in as ${c.user.tag}`);
  if (config.RUN_SCORING) {
    void tick();
    setInterval(tick, config.SYNC_INTERVAL_MINUTES * 60_000);
  }
});

client.on(Events.InteractionCreate, async (interaction) => {
  try {
    if (interaction.isAutocomplete()) return await handleAutocomplete(interaction, { pool });
    if (interaction.isChatInputCommand()) return await handleCommand(interaction, { pool });
    if (interaction.isModalSubmit()) return await handleModal(interaction, { pool });
  } catch (err) {
    console.error(`/${'commandName' in interaction ? interaction.commandName : 'modal'} failed`, err);
    if (interaction.isRepliable() && !interaction.replied && !interaction.deferred) {
      await interaction.reply({ content: 'Something went wrong. Please try again soon.', flags: MessageFlags.Ephemeral }).catch(() => {});
    }
  }
});

await client.login(config.DISCORD_TOKEN);

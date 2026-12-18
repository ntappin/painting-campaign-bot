import { REST, Routes } from 'discord.js';
import { loadConfig } from '../src/config.js';
import { commands } from '../src/bot/commands.js';

const config = loadConfig();
const rest = new REST().setToken(config.DISCORD_TOKEN);
await rest.put(Routes.applicationGuildCommands(config.DISCORD_CLIENT_ID, config.DISCORD_GUILD_ID), {
  body: commands.map((c) => c.toJSON()),
});
console.log(`Registered ${commands.length} commands.`);

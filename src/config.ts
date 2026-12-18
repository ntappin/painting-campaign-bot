import 'dotenv/config';
import { z } from 'zod';

const Env = z.object({
  DISCORD_TOKEN: z.string().min(1),
  DISCORD_CLIENT_ID: z.string().min(1),
  DISCORD_GUILD_ID: z.string().min(1),
  DATABASE_URL: z.string().min(1),
  GOOGLE_SERVICE_ACCOUNT_JSON: z.string().default('./service-account.json'),
  SYNC_INTERVAL_MINUTES: z.coerce.number().int().positive().default(15),
  // Channel for monthly results and the year-end Hall of Fame. Optional.
  ANNOUNCE_CHANNEL_ID: z.string().optional(),
  // Run scoring inside the bot every SYNC_INTERVAL_MINUTES. Set false to use `npm run score` instead.
  RUN_SCORING: z.stringbool().default(true),
  // Club time zone for challenge start and end times (used by seed-season).
  CAMPAIGN_TZ: z.string().default('America/Toronto'),
});

export type Config = z.infer<typeof Env>;

/** Reads and checks env vars. Call once at startup. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return Env.parse(env);
}

# Run the bot on your Synology NAS

When you finish this guide, the bot will answer `/leaderboard` in your Discord server.
Members will be able to link their sheets from their phones, anywhere.
Everything runs on your NAS, and nothing costs money.

It takes about an hour the first time. The Tailscale part feels the strangest. After that it's clicking through screens.

**If you're stuck, start here:** open Container Manager, go to **Container**, click the one with the red or stopped icon, and open **Log**. The last few lines almost always say what's wrong. See [Fixing problems](#fixing-problems) at the end.

## What runs where

```
 Member's phone ──► Tailscale Funnel ──► web     (sheet setup page)
                                          │
 Google Sheets ◄─── sync (every 15 min) ──┤
                                          ▼
                                         db  (Postgres) ──► backup (daily copy)
                                          ▲
 Discord ◄───────────────────────────── bot  (commands + scoring)
```

Each box is one container. `setup` also runs for a few seconds on every start. It updates the database tables, registers the slash commands and creates the 2027 season. It's safe to repeat.

## Before you start

You need:
- A Synology NAS with **Container Manager** (DSM 7.2 or newer). Check in **Package Center**. Most "+" models work. About 1 GB of free RAM is plenty.
- The Discord app token, client id and server id (from the Discord developer portal).
- The Google service account key file (a `.json` file).
- A free Tailscale account (step 3).

---

## Step 1: Put the files on the NAS (10 min)

1. On your computer, open https://github.com/ntappin/painting-campaign-bot.
2. Click **Code ▸ Download ZIP**. Unzip it.
3. On the NAS, open **File Station**. Inside the `docker` shared folder, make a folder named `painting-bot`.
   (No `docker` folder? Container Manager makes it when installed. Or make it yourself.)
4. Upload everything from inside the unzipped folder into `docker/painting-bot`.
5. In `docker/painting-bot`, make a folder named `secrets`. Upload your Google key file into it and rename it to `service-account.json`.

**You got it if** `docker/painting-bot` holds `docker-compose.yml`, `Dockerfile`, `.env.example` and `secrets/service-account.json`.

## Step 2: Fill in the settings file (10 min)

1. On your computer, open `.env.example` in a text editor (Notepad, TextEdit in plain text mode, or VS Code).
2. Save a copy named exactly `.env` (dot at the start, no `.txt` at the end).
3. Fill in these lines:

| Setting | What to put |
|---|---|
| `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, `DISCORD_GUILD_ID` | From the Discord developer portal |
| `MAPPING_LINK_SECRET` | A long random string, 32+ characters |
| `POSTGRES_PASSWORD` | Another long random string. Letters and numbers only. |
| `CAMPAIGN_TZ` | Your club's time zone, e.g. `America/Toronto` |
| `ANNOUNCE_CHANNEL_ID` | The channel for monthly results (right-click the channel ▸ Copy Channel ID) |
| `TS_AUTHKEY` | Leave empty for now. You get it in step 3. |
| `PUBLIC_URL` | Leave as is for now. You set it in step 5. |

Leave `DATABASE_URL` and `GOOGLE_SERVICE_ACCOUNT_JSON` as they are. Docker sets them for you.

> **Random strings:** any password manager can make one. Pick "letters and numbers", length 40.

Don't upload `.env` yet. You'll add one more line first.

## Step 3: Set up Tailscale Funnel (10 min)

Funnel gives the setup page a public `https://` address. It works without opening any ports on your router. It's free on Tailscale's Personal plan.

1. Sign up at https://login.tailscale.com (Google or GitHub sign-in works).
2. Go to **DNS**. Turn on **MagicDNS**, then scroll down and turn on **HTTPS Certificates**.
3. Go to **Access controls**. Make sure the policy has this block (add it if it's missing):
   ```json
   "nodeAttrs": [
     { "target": ["autogroup:member"], "attr": ["funnel"] }
   ],
   ```
   Click **Save**.
4. Go to **Settings ▸ Keys ▸ Generate auth key**. Leave the defaults and click **Generate**. Copy the key (it starts with `tskey-auth-`).
5. Paste it into `.env` as `TS_AUTHKEY=tskey-auth-...`.
6. Upload `.env` into `docker/painting-bot` on the NAS.

> **Can't see `.env` in File Station?** Files that start with a dot can be hidden. Go to **Settings ▸ General** in File Station and turn on **Show hidden files**.

## Step 4: Start it in Container Manager (15 min, mostly waiting)

1. Open **Container Manager ▸ Project ▸ Create**.
2. Project name: `painting-bot`.
3. Path: pick `docker/painting-bot`.
4. Source: **Use existing docker-compose.yml**. Click **Next** through the screens. Skip Web Station.
5. Click **Done**. It builds the bot (5 to 10 minutes the first time), then starts it.

**You got it if** under **Container** you see `db`, `bot`, `sync`, `web`, `tunnel` and `backup` running (green), and `setup` stopped. A stopped `setup` is normal. Open its **Log**. The last line should say `Season 2027 ... challenges added`.

Now type `/leaderboard` in your Discord server. The bot should answer. 🎉

## Step 5: Point the links at your public address (5 min)

1. In the Tailscale admin page, go to **Machines**. Find `paint`. Its full name looks like `paint.tail1234.ts.net`.
2. In `.env`, set `PUBLIC_URL=https://paint.tail1234.ts.net` (use your real name). Upload it again.
3. In Container Manager, go to **Project ▸ painting-bot ▸ Action ▸ Stop**, then **Action ▸ Start**.

**Final check:** turn off Wi-Fi on your phone. In Discord, run `/sheet` and tap the link. The "Link your backlog sheet" page should open. That proves members can reach it from anywhere.

You're done. The bot syncs sheets every 15 minutes and scores on the same timer.

---

## Day to day

**Backups.** The `backup` container saves a copy of the database to `docker/painting-bot/backups` once a day. It keeps the last 14. Add that folder to Hyper Backup if you use it.

**Restoring a backup.** This replaces the current data with the copy, so stop `bot` and `sync` first.
In Container Manager, open the `backup` container ▸ **Terminal ▸ Create ▸ sh**, then run (with the date you want):
```
pg_restore -h db -U painting -d painting --clean --if-exists /backups/painting-2027-03-01.dump
```
Start `bot` and `sync` again after.

**Updating the bot.**
1. Download the new ZIP from GitHub.
2. Upload the files over the old ones. Keep `.env`, `secrets` and `backups`.
3. **Project ▸ painting-bot ▸ Action ▸ Stop**, then **Action ▸ Build**, then **Action ▸ Start**.

**New year.** Before January, change `SEASON_YEAR` in `.env` (e.g. `2028`), upload it, then Stop and Start. The new season and its challenges are made for you.

**When the NAS is off,** the bot is offline too. Nothing is lost. When the NAS comes back, everything restarts by itself and catches up on the next sync.

## Fixing problems

| What you see | What to do |
|---|---|
| Project won't start: "set POSTGRES_PASSWORD in .env" | `.env` is missing, or that line is empty. Check the file name has no `.txt`. |
| `setup` log: "Invalid token" or "401" | `DISCORD_TOKEN` is wrong. Reset it in the Discord portal and paste it again. |
| `setup` log: "Missing Access" | The bot isn't in your server, or `DISCORD_GUILD_ID` is wrong. |
| `sync` log: "no such file" for `service-account.json` | The key file must be at `secrets/service-account.json`, named exactly that. |
| `tunnel` log mentions Funnel or HTTPS not enabled | Redo step 3, parts 2 and 3, then Stop and Start. |
| `tunnel` log asks you to log in | The auth key expired (they last 90 days). Make a new one, put it in `.env`, Stop and Start. Once it has logged in, it stays logged in. |
| `/sheet` link opens on Wi-Fi but not on mobile data | Funnel isn't on. Check the `tunnel` log. |
| `/sheet` link goes to `localhost` | Step 5 isn't done yet. |

## Not using Tailscale?

You can use Synology's own free address instead. You'll need to open ports 80 and 443 on your router.

1. **Control Panel ▸ External Access ▸ DDNS ▸ Add.** Pick Synology and a name like `yourname.synology.me`. Tick "Get a certificate from Let's Encrypt".
2. On your router, forward ports 80 and 443 to the NAS.
3. **Control Panel ▸ Login Portal ▸ Advanced ▸ Reverse Proxy ▸ Create.** Source: HTTPS, `yourname.synology.me`, port 443. Destination: HTTP, `localhost`, port 3000.
4. In `docker-compose.yml`, delete the whole `tunnel:` block.
5. Set `PUBLIC_URL=https://yourname.synology.me` in `.env`. Then Stop, Build and Start.

You can also point a subdomain of one of your Shopify domains at it. In Shopify's DNS settings, add a CNAME record, e.g. `paint` ▸ `yourname.synology.me`. Use `paint.yourdomain.com` everywhere above instead.

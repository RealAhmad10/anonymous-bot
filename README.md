[English](README.md) | [فارسی](README.fa.md)

# Anonymous Bot

A Telegram bot for anonymous messages and random chat, with a mini app.
It runs on Cloudflare Workers and stores its data in D1.

## Features

- A personal link for receiving anonymous messages
- Send messages by username or numeric ID
- Random chat
- Replies and seen notifications
- User settings: anonymous name, bio, start text and receiving mode
- Stats and link management panel
- A Persian mini app with send, settings and stats sections

## Setup

1. Create a Worker on Cloudflare and attach a D1 database to it (binding name: `DB`).
2. Set these values as Worker secrets:

   - `BOT_TOKEN` — your bot token from BotFather
   - `ADMIN_ID` — the admin's numeric Telegram ID

3. Copy `wrangler.example.toml` to `wrangler.toml` and fill in your own Worker and database names.
4. Deploy:

   ```bash
   npx wrangler deploy
   ```

5. After deploying, open this address once to set up the webhook:

   ```
   https://YOUR-WORKER.workers.dev/setup?key=ADMIN_ID
   ```

The database tables are created automatically on first run.

## A note on privacy

Messages are shown to the recipient anonymously, but message mappings are kept in the database so replies work and spam can be handled. Old records are cleaned up periodically. If you run this project, you are responsible for how your users' data is stored.

## License

MIT

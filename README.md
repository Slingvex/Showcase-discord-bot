# 🎫 Discord Bot Showcase

A compact, production-minded Discord bot written in modern JavaScript — built to demonstrate clean architecture rather than raw feature count. Slash commands, a fully interactive ticket system, MongoDB persistence, and a lightweight anti-raid module live in just **three JavaScript modules**, with zero nesting and zero hidden abstractions.

![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18-339933?logo=node.js&logoColor=white)
![discord.js](https://img.shields.io/badge/discord.js-v14-5865F2?logo=discord&logoColor=white)
![MongoDB](https://img.shields.io/badge/MongoDB-Mongoose-47A248?logo=mongodb&logoColor=white)
![License](https://img.shields.io/badge/license-MIT-blue)

---

## Overview

Most bot repositories grow into a maze of folders long before they grow into a product. This project takes the opposite approach: a **flat, handler-driven structure** where every file has one clear responsibility, every exported function is documented, and new features plug in with a single registration call.

It is intentionally small enough to read end-to-end in ten minutes, yet complete enough to run in a real server: private support tickets with transcripts, persistent warnings, moderation utilities, and automatic raid detection.

---

## Features

### 🎟️ Interactive Ticket System
- One-click **Create Ticket** panel built with `ButtonBuilder` and `ActionRowBuilder`.
- Private channels with explicit permission overwrites for the author, the support role, and the bot — `@everyone` is denied view access.
- **One open ticket per member**, detected from the channel topic rather than fragile name matching.
- **Claim Ticket** flow: restricted to support staff, persisted in the channel topic, and the claim button is disabled after use.
- **Close Ticket** flow: generates a plain-text transcript of the last 500 messages and uploads it as a `.txt` attachment via `AttachmentBuilder`, bypassing Discord's 2,000-character message limit.
- Transcript is delivered to the configured log channel **before** the ticket channel is deleted.

### 🛡️ Auto-Mod & Anti-Raid
- Automatically deletes unauthorized Discord invite links (`discord.gg`, `discord.com/invite`, `discordapp.com/invite`).
- Administrators and members with **Manage Server** are always trusted and ignored.
- Detects join spikes — **5+ joins in 10 seconds** — and alerts staff with the newest member's account age.
- 30-second alert cooldown prevents notification spam during an actual raid.

### ⚠️ Moderation & Persistence
- `/warn` stores a warning in MongoDB and attempts a best-effort DM to the member.
- `/warnings` displays the ten most recent warnings with moderator and relative timestamp.
- `/clear` bulk-deletes up to 100 messages and reports the exact count.
- MongoDB connection is cached and de-duplicated; the bot keeps running (with graceful errors) if the database is unavailable.

### ⚙️ Developer Experience
- Slash commands are **registered automatically on startup** — instantly to a guild during development, globally as a fallback.
- Command registry is a single `Map`, so the registration payload can never drift from the router.
- Every Discord API and database call is wrapped in `try/catch` with descriptive logging.
- Graceful `SIGINT`/`SIGTERM` shutdown closes the gateway and the Mongo pool cleanly.
- `unhandledRejection` and `uncaughtException` are logged instead of crashing the process.

---

## Screenshots

> Replace these placeholders with your own captures (recommended: 1280×720 PNG).

| Ticket panel | Ticket channel |
| :---: | :---: |
| ![Ticket panel](docs/screenshots/ticket-panel.png) | ![Ticket channel](docs/screenshots/ticket-channel.png) |

| Transcript file | Anti-raid alert |
| :---: | :---: |
| ![Transcript](docs/screenshots/transcript.png) | ![Anti-raid alert](docs/screenshots/anti-raid.png) |

```
docs/
└── screenshots/
    ├── ticket-panel.png
    ├── ticket-channel.png
    ├── transcript.png
    └── anti-raid.png
```

---

## Project Structure

```
discord-bot-showcase/
├── index.js         # Client bootstrap, command registry, Auto-Mod/Anti-Raid, router
├── tickets.js       # Panel, channel creation, claim/close handlers, transcripts
├── database.js      # Mongoose connection + Warn & TicketConfig schemas + queries
├── package.json     # Dependencies and the `start` script
├── .env.example     # Documented environment template
├── .gitignore       # node_modules/, .env
└── README.md
```

| File | Responsibility |
| --- | --- |
| `index.js` | Wires the client, registers slash commands, owns moderation listeners, routes interactions. |
| `tickets.js` | All ticket UI and lifecycle logic; exports one button router plus individual handlers. |
| `database.js` | The only file that imports Mongoose. Exposes schema models and small async helpers. |
| `package.json` | Runtime dependencies and scripts. |

No `src/`, no `commands/`, no `events/` — the flat layout is deliberate and documented.

---

## Tech Stack

| Layer | Choice | Why |
| --- | --- | --- |
| Runtime | Node.js ≥ 18 | Native `fetch`, stable ESM/CJS interop, async/await everywhere. |
| Gateway | `discord.js` v14 | First-class builders, components, and permission overwrites. |
| Database | `mongoose` (MongoDB) | Schema validation and compound indexes for warning queries. |
| Config | `dotenv` | Twelve-factor configuration, no secrets in the repository. |

---

## Getting Started

### Prerequisites

- **Node.js 18 or newer**
- A Discord application — [create one here](https://discord.com/developers/applications)
- A MongoDB instance — local (`mongodb://127.0.0.1:27017/...`) or [MongoDB Atlas](https://www.mongodb.com/atlas)

### 1. Clone and install

```bash
git clone https://github.com/<your-username>/discord-bot-showcase.git
cd discord-bot-showcase
npm install
```

### 2. Create your application

1. Open the [Discord Developer Portal](https://discord.com/developers/applications) and create **New Application**.
2. **Bot** → **Reset Token** → copy the token.
3. Enable both privileged intents: **Server Members Intent** and **Message Content Intent**.
4. **OAuth2 → URL Generator** → scopes `bot` + `applications.commands` → permissions:
   - Manage Channels
   - Manage Messages
   - View Channels
   - Send Messages
   - Read Message History
   - Attach Files
   - Embed Links
5. Invite the bot with the generated URL.

### 3. Configure the environment

```bash
cp .env.example .env
```

Then fill in the values:

| Variable | Required | Description |
| --- | --- | --- |
| `DISCORD_TOKEN` | ✅ | Bot token from the Developer Portal. |
| `CLIENT_ID` | ✅ | Application ID, used for slash command registration. |
| `GUILD_ID` | ⬜ | Development guild ID. When set, commands register instantly; when empty, global registration is used. |
| `MONGO_URI` | ⬜ | MongoDB connection string. Without it the bot runs, but database features report an error. |
| `SUPPORT_ROLE_ID` | ⬜ | Role allowed to see, claim, and close every ticket. |

### 4. Run

```bash
npm start
```

Expected output:

```
[database] MongoDB connected.
[commands] Registered 4 command(s) in guild 123456789012345678.
[boot] Logged in as ShowcaseBot#0000 (123456789012345678).
```

---

## Commands

| Command | Permission | Description |
| --- | --- | --- |
| `/ticket-panel` | Manage Server | Sends the ticket embed with the **Create Ticket** button to the current channel. |
| `/warn <user> [reason]` | Manage Messages | Stores a warning and DMs the member (best effort). |
| `/warnings <user>` | Manage Messages | Lists the ten most recent warnings for a member. |
| `/clear <amount>` | Manage Messages | Bulk-deletes 1–100 recent messages in the channel. |

> Commands are re-registered on every startup, so editing a command definition only requires a restart.

### Optional: ticket category and log channel

Ticket settings are stored per guild in the `ticket_configs` collection. To route new tickets into a category and archive transcripts to a log channel, set the values once:

```js
// In a MongoDB shell or any script connected to the same database:
db.ticket_configs.updateOne(
  { guildId: '123456789012345678' },
  { $set: { categoryId: '987654321098765432', logChannelId: '111222333444555666' } },
  { upsert: true }
);
```

Without `logChannelId`, transcripts fall back to the guild's system channel and are skipped (with a warning) if none exists. `ticketCount` is incremented atomically on every ticket creation.

---

## How the Ticket Flow Works

```
/ticket-panel
      │
      ▼
 Embed + [Create Ticket]  ──click──▶  ticket-<username>
                                            │
                     ┌──────────────────────┼──────────────────────┐
                     ▼                      ▼                      ▼
              [Claim Ticket]          [Close Ticket]        500-message history
                     │                      │                      │
          topic + button update      transcript .txt ──▶ log channel │
                                            │                      │
                                    channel deleted  ◀──────────────┘
```

Ownership is derived from the channel topic (`Ticket owner: <id>`), so the logic survives restarts and does not depend on names, which users can change.

---

## Extending the Bot

### Add a slash command (≈ 20 seconds)

```js
registerCommand(
  new SlashCommandBuilder().setName('ping').setDescription('Check latency.'),
  async (interaction) => {
    await interaction.reply(`🏓 ${interaction.client.ws.ping}ms`);
  },
);
```

The registry feeds command registration and the router automatically — no other edits.

### Add a button

1. Add the ID to `TICKET_BUTTONS` in `tickets.js`.
2. Add one `case` to `handleTicketButton`.
3. Export a handler if other modules need to trigger it.

### Add a schema

Declare it in `database.js` next to the existing models, export the model and a couple of query helpers, then import the helper where needed. Handlers never import Mongoose directly.

---

## Error Handling & Security

- **No credentials in source.** Everything sensitive lives in `.env`, which is git-ignored.
- **Fail fast on boot.** Missing `DISCORD_TOKEN` or `CLIENT_ID` exits with a clear message instead of retrying silently.
- **Defensive handlers.** Every interaction handler catches its own errors and answers ephemerally, so a single failure never leaves a user without feedback.
- **Least privilege.** Channels are created with explicit allow/deny overwrites instead of inheriting permissive defaults.
- **Trusted-member bypass.** Auto-Mod never punishes administrators or members with Manage Server.
- **Process-level guards.** Unhandled rejections and uncaught exceptions are logged; the gateway and database close gracefully on shutdown.

---

## Troubleshooting

| Symptom | Cause & fix |
| --- | --- |
| `Used disallowed intents` | Enable **Server Members** and **Message Content** intents in the Developer Portal. |
| Slash commands missing | Set `GUILD_ID` for instant registration. Global commands can take up to an hour. |
| `Missing Permissions` when opening a ticket | Grant **Manage Channels** and ensure the support role sits below the bot's highest role. |
| `MONGO_URI is not set` | Add a connection string to `.env`; database commands will return a friendly error until then. |
| Transcript not uploaded | Configure `logChannelId` in `ticket_configs` or set a guild system channel. |

---

## Roadmap

- [ ] Paginated `/warnings` with buttons
- [ ] Ticket priority levels and assignment
- [ ] Configurable Auto-Mod rules per guild
- [ ] Slash command localization (i18n)
- [ ] Health metrics for hosting platforms

---

## License

Released under the [MIT License](https://opensource.org/licenses/MIT). Use it, fork it, ship it.

---

<p align="center"><em>Built with Node.js and discord.js — architecture first.</em></p>

'use strict';

/**
 * index.js
 * ---------------------------------------------------------------------------
 * Entry point of the bot. Keeps four concerns in one place, each in its own
 * clearly separated section:
 *
 *   1. Client bootstrap and environment validation
 *   2. Slash command registry + automatic registration (guild, then global)
 *   3. Lightweight Auto-Mod / Anti-Raid listeners
 *   4. Interaction router
 *
 * Adding a command = write a handler + one `registerCommand(...)` call.
 * Adding a button = add a branch in tickets.js. No refactoring required.
 * ---------------------------------------------------------------------------
 */

require('dotenv').config();

const {
  ActivityType,
  ChannelType,
  Client,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  MessageFlags,
  PermissionFlagsBits,
  REST,
  Routes,
  SlashCommandBuilder,
} = require('discord.js');

const {
  addWarning,
  connectDB,
  countWarnings,
  disconnectDB,
  getTicketConfig,
  getWarnings,
  isDatabaseReady,
} = require('./database');
const tickets = require('./tickets');

/* -------------------------------------------------------------------------- */
/*                          Environment & configuration                       */
/* -------------------------------------------------------------------------- */

const { DISCORD_TOKEN, CLIENT_ID, GUILD_ID } = process.env;

const BRAND_COLOR = 0x5865f2;
const SUCCESS_COLOR = 0x57f287;
const WARNING_COLOR = 0xfee75c;
const DANGER_COLOR = 0xed4245;

// A bot without a token or client ID cannot start; fail loudly and early
// instead of retrying forever in the background.
if (!DISCORD_TOKEN || !CLIENT_ID) {
  console.error(
    '[boot] Missing DISCORD_TOKEN or CLIENT_ID. Copy .env.example to .env and fill it in.',
  );
  process.exit(1);
}

/* -------------------------------------------------------------------------- */
/*                                   Client                                   */
/* -------------------------------------------------------------------------- */

// Intents are the minimum required by the features in this repository.
// `GuildMembers` (privileged) is needed for join-spike detection,
// `MessageContent` (privileged) for invite-link scanning.
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

/* -------------------------------------------------------------------------- */
/*                            Slash command registry                          */
/* -------------------------------------------------------------------------- */

/**
 * Map<name, { data: SlashCommandBuilder, execute: Function }>.
 * The Map doubles as the REST payload source, so registration can never drift
 * away from the router.
 */
const commands = new Map();

/**
 * Register a slash command.
 * @param {SlashCommandBuilder} data
 * @param {(interaction: import('discord.js').ChatInputCommandInteraction) => Promise<void>} execute
 */
function registerCommand(data, execute) {
  commands.set(data.name, { data, execute });
}

/* ----------------------------- /ticket-panel ------------------------------ */

registerCommand(
  new SlashCommandBuilder()
    .setName('ticket-panel')
    .setDescription('Send the ticket panel with the "Create Ticket" button.')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
  async (interaction) => {
    try {
      await tickets.sendTicketPanel(interaction.channel);
      await interaction.reply({
        content: '✅ Ticket panel sent.',
        flags: MessageFlags.Ephemeral,
      });
    } catch (error) {
      console.error('[commands] ticket-panel failed:', error.message);
      await safeReply(interaction, '❌ I could not send the panel. Check my channel permissions.');
    }
  },
);

/* --------------------------------- /warn ---------------------------------- */

registerCommand(
  new SlashCommandBuilder()
    .setName('warn')
    .setDescription('Warn a member and store the warning in the database.')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .addUserOption((option) =>
      option.setName('user').setDescription('Member to warn').setRequired(true),
    )
    .addStringOption((option) =>
      option.setName('reason').setDescription('Why this member is being warned').setMaxLength(512),
    ),
  async (interaction) => {
    const targetUser = interaction.options.getUser('user', true);
    const reason = interaction.options.getString('reason') ?? 'No reason provided.';

    if (!isDatabaseReady()) {
      return safeReply(interaction, '❌ The database is unavailable. Please try again later.');
    }

    // Resolve the member so we can block bots and DM the user afterwards.
    const targetMember = await interaction.guild.members
      .fetch(targetUser.id)
      .catch(() => null);

    if (targetMember?.user.bot) {
      return safeReply(interaction, '❌ Bots cannot be warned.');
    }

    try {
      await addWarning({
        guildId: interaction.guildId,
        userId: targetUser.id,
        moderatorId: interaction.user.id,
        reason,
      });

      // Best-effort DM: a closed inbox must not fail the command.
      let dmDelivered = true;
      try {
        await targetUser.send({
          embeds: [
            new EmbedBuilder()
              .setColor(WARNING_COLOR)
              .setTitle(`⚠️ You received a warning in ${interaction.guild.name}`)
              .addFields(
                { name: 'Reason', value: reason },
                { name: 'Moderator', value: interaction.user.tag },
              )
              .setTimestamp(),
          ],
        });
      } catch {
        dmDelivered = false;
      }

      await interaction.reply({
        embeds: [
          new EmbedBuilder()
            .setColor(WARNING_COLOR)
            .setTitle('⚠️ Warning issued')
            .addFields(
              { name: 'Member', value: `${targetUser} (\`${targetUser.id}\`)`, inline: true },
              { name: 'Moderator', value: `${interaction.user}`, inline: true },
              { name: 'Reason', value: reason },
            )
            .setFooter({ text: dmDelivered ? 'The member was notified by DM.' : 'DM could not be delivered.' })
            .setTimestamp(),
        ],
      });
    } catch (error) {
      console.error('[commands] warn failed:', error.message);
      await safeReply(interaction, '❌ I could not save this warning.');
    }
  },
);

/* ------------------------------- /warnings -------------------------------- */

registerCommand(
  new SlashCommandBuilder()
    .setName('warnings')
    .setDescription('Show the most recent warnings of a member.')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .addUserOption((option) =>
      option.setName('user').setDescription('Member whose warnings you want to see').setRequired(true),
    ),
  async (interaction) => {
    const targetUser = interaction.options.getUser('user', true);

    if (!isDatabaseReady()) {
      return safeReply(interaction, '❌ The database is unavailable. Please try again later.');
    }

    try {
      const [warnings, total] = await Promise.all([
        getWarnings(interaction.guildId, targetUser.id, 10),
        countWarnings(interaction.guildId, targetUser.id),
      ]);

      if (total === 0) {
        return safeReply(interaction, `✅ **${targetUser.tag}** has a clean record.`);
      }

      const embed = new EmbedBuilder()
        .setColor(warnings.length >= 3 ? DANGER_COLOR : WARNING_COLOR)
        .setTitle(`⚠️ Warnings — ${targetUser.tag}`)
        .setDescription(
          warnings
            .map((warning, index) => {
              const date = `<t:${Math.floor(new Date(warning.timestamp).getTime() / 1000)}:R>`;
              return `**${index + 1}.** ${warning.reason}\n└ by <@${warning.moderatorId}> • ${date}`;
            })
            .join('\n\n'),
        )
        .setFooter({ text: `Showing ${warnings.length} of ${total} warning(s)` })
        .setTimestamp();

      await interaction.reply({ embeds: [embed] });
    } catch (error) {
      console.error('[commands] warnings failed:', error.message);
      await safeReply(interaction, '❌ I could not load the warnings.');
    }
  },
);

/* --------------------------------- /clear --------------------------------- */

registerCommand(
  new SlashCommandBuilder()
    .setName('clear')
    .setDescription('Bulk delete recent messages in this channel.')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .addIntegerOption((option) =>
      option
        .setName('amount')
        .setDescription('Number of messages to delete (1-100)')
        .setMinValue(1)
        .setMaxValue(100)
        .setRequired(true),
    ),
  async (interaction) => {
    const amount = interaction.options.getInteger('amount', true);

    try {
      // `true` filters messages older than 14 days, which Discord refuses to
      // bulk delete anyway — this keeps the command from throwing.
      const deleted = await interaction.channel.bulkDelete(amount, true);

      await interaction.reply({
        embeds: [
          new EmbedBuilder()
            .setColor(SUCCESS_COLOR)
            .setDescription(`🧹 Deleted **${deleted.size}** message(s).`)
            .setFooter({ text: 'Messages older than 14 days cannot be bulk deleted.' }),
        ],
        flags: MessageFlags.Ephemeral,
      });
    } catch (error) {
      console.error('[commands] clear failed:', error.message);
      await safeReply(interaction, '❌ I could not delete those messages.');
    }
  },
);

/* -------------------------------------------------------------------------- */
/*                        Command registration (REST)                         */
/* -------------------------------------------------------------------------- */

/**
 * Publish every registered command.
 *
 * Strategy: guild commands are instant and used while testing. When GUILD_ID is
 * absent — or the guild registration fails (e.g. the bot is not in that guild
 * yet) — fall back to global commands so the bot still becomes usable.
 */
async function registerSlashCommands() {
  const rest = new REST({ version: '10' }).setToken(DISCORD_TOKEN);
  const body = [...commands.values()].map(({ data }) => data.toJSON());

  if (GUILD_ID) {
    try {
      await rest.put(Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID), { body });
      console.log(`[commands] Registered ${body.length} command(s) in guild ${GUILD_ID}.`);
      return;
    } catch (error) {
      console.warn(
        '[commands] Guild registration failed, falling back to global commands:',
        error.message,
      );
    }
  }

  try {
    await rest.put(Routes.applicationCommands(CLIENT_ID), { body });
    console.log(`[commands] Registered ${body.length} global command(s) (may take up to 1 hour).`);
  } catch (error) {
    console.error('[commands] Global registration failed:', error.message);
  }
}

/* -------------------------------------------------------------------------- */
/*                        Auto-Mod / Anti-Raid module                         */
/* -------------------------------------------------------------------------- */

// Matches discord.gg/abc, discord.com/invite/abc and discordapp.com/invite/abc.
const INVITE_REGEX =
  /(?:https?:\/\/)?(?:www\.)?(?:discord\.(?:gg|io|me|li)|discord(?:app)?\.com\/invite)\/[a-zA-Z0-9-]+/i;

const JOIN_WINDOW_MS = 10_000; // Rolling window used to detect a raid.
const JOIN_THRESHOLD = 5; // 5+ joins inside the window = suspicious.
const JOIN_ALERT_COOLDOWN_MS = 30_000; // Prevents alert spam during a raid.

/** guildId -> { timestamps: number[], lastAlertAt: number } */
const joinTracker = new Map();

/**
 * Find the best channel for moderation alerts:
 * configured ticket log channel -> system channel -> first writable text channel.
 */
async function resolveAlertChannel(guild) {
  let config = null;
  if (isDatabaseReady()) {
    try {
      config = await getTicketConfig(guild.id);
    } catch (error) {
      console.error('[automod] Could not read the ticket config:', error.message);
    }
  }

  const configured = config?.logChannelId ? guild.channels.cache.get(config.logChannelId) : null;
  if (configured?.isTextBased()) return configured;

  const systemChannel = guild.systemChannelId
    ? guild.channels.cache.get(guild.systemChannelId)
    : null;
  if (systemChannel?.isTextBased()) return systemChannel;

  return (
    guild.channels.cache.find(
      (channel) =>
        channel.type === ChannelType.GuildText &&
        channel.permissionsFor(guild.members.me)?.has(PermissionFlagsBits.SendMessages),
    ) ?? null
  );
}

/**
 * Auto-Mod: remove unauthorized Discord invite links.
 * Administrators and members with Manage Guild are trusted and skipped.
 */
async function handleInviteFilter(message) {
  try {
    if (!message.inGuild() || message.author.bot || !message.content) return;
    if (!INVITE_REGEX.test(message.content)) return;

    // `message.member` can be null if the member cache is cold — fall back to a fetch.
    const member = message.member ?? (await message.guild.members.fetch(message.author.id));
    if (!member) return;

    const isTrusted =
      member.permissions.has(PermissionFlagsBits.Administrator) ||
      member.permissions.has(PermissionFlagsBits.ManageGuild);
    if (isTrusted) return;

    await message.delete();

    const notice = await message.channel.send({
      embeds: [
        new EmbedBuilder()
          .setColor(DANGER_COLOR)
          .setDescription(`🚫 ${message.author}, posting invite links is not allowed here.`),
      ],
    });

    // Self-cleaning warning: keeps the channel tidy without a scheduler.
    setTimeout(() => notice.delete().catch(() => null), 6_000);
  } catch (error) {
    // Missing permissions or an already-deleted message: log and move on.
    console.error('[automod] Invite filter failed:', error.message);
  }
}

/**
 * Anti-Raid: detect join spikes inside a rolling window and alert staff.
 * The tracker is in-memory on purpose (fast, no DB round-trip per join); a
 * restart simply resets the counters.
 */
async function handleJoinSpike(member) {
  try {
    if (member.user.bot) return;

    const guildId = member.guild.id;
    const now = Date.now();
    const entry = joinTracker.get(guildId) ?? { timestamps: [], lastAlertAt: 0 };

    // Keep only joins inside the window, then record this one.
    entry.timestamps = entry.timestamps.filter((timestamp) => now - timestamp <= JOIN_WINDOW_MS);
    entry.timestamps.push(now);
    joinTracker.set(guildId, entry);

    if (entry.timestamps.length < JOIN_THRESHOLD) return;
    if (now - entry.lastAlertAt < JOIN_ALERT_COOLDOWN_MS) return;

    entry.lastAlertAt = now;

    const alertChannel = await resolveAlertChannel(member.guild);
    if (!alertChannel) {
      console.warn(`[anti-raid] Join spike detected in ${guildId} but no alert channel is available.`);
      return;
    }

    const accountAgeDays = Math.floor(
      (now - member.user.createdTimestamp) / (1000 * 60 * 60 * 24),
    );

    await alertChannel.send({
      content: '@here',
      embeds: [
        new EmbedBuilder()
          .setColor(DANGER_COLOR)
          .setTitle('🚨 Possible raid detected')
          .setDescription(
            `**${entry.timestamps.length}** members joined **${member.guild.name}** in the last ${
              JOIN_WINDOW_MS / 1000
            } seconds.`,
          )
          .addFields(
            { name: 'Latest member', value: `${member.user.tag} (\`${member.id}\`)`, inline: true },
            { name: 'Account age', value: `${accountAgeDays} day(s)`, inline: true },
          )
          .setFooter({ text: 'Consider enabling a verification level or slowing joins down.' })
          .setTimestamp(),
      ],
    });
  } catch (error) {
    console.error('[anti-raid] Join spike handler failed:', error.message);
  }
}

/* -------------------------------------------------------------------------- */
/*                             Interaction routing                            */
/* -------------------------------------------------------------------------- */

/** Reply to an interaction without ever throwing (already-acknowledged safe). */
async function safeReply(interaction, content) {
  try {
    const payload = { content, flags: MessageFlags.Ephemeral };
    if (interaction.deferred || interaction.replied) {
      await interaction.followUp(payload);
    } else {
      await interaction.reply(payload);
    }
  } catch (error) {
    console.error('[router] Could not reply to the interaction:', error.message);
  }
}

/**
 * Route a chat-input command to the handler stored in the registry.
 * Unknown commands are answered instead of silently ignored.
 */
async function handleSlashCommand(interaction) {
  const command = commands.get(interaction.commandName);
  if (!command) {
    return safeReply(interaction, '❌ This command is not available.');
  }
  return command.execute(interaction);
}

// Central router: one try/catch protects the whole process from handler bugs.
client.on(Events.InteractionCreate, async (interaction) => {
  try {
    if (interaction.isChatInputCommand()) {
      return await handleSlashCommand(interaction);
    }

    if (interaction.isButton()) {
      return await tickets.handleTicketButton(interaction);
    }
  } catch (error) {
    console.error('[router] Unhandled interaction error:', error);
    await safeReply(interaction, '❌ An unexpected error occurred.');
  }
});

/* -------------------------------------------------------------------------- */
/*                                  Lifecycle                                 */
/* -------------------------------------------------------------------------- */

client.once(Events.ClientReady, async (readyClient) => {
  console.log(`[boot] Logged in as ${readyClient.user.tag} (${readyClient.user.id}).`);
  console.log(
    `[boot] Serving ${readyClient.guilds.cache.size} guild(s) with ${commands.size} command(s).`,
  );

  readyClient.user.setActivity('support tickets', { type: ActivityType.Watching });

  await registerSlashCommands();
});

// Auto-Mod listeners.
client.on(Events.MessageCreate, handleInviteFilter);
client.on(Events.GuildMemberAdd, handleJoinSpike);

// Last-resort guards: log instead of letting Node terminate the process.
process.on('unhandledRejection', (error) => {
  console.error('[process] Unhandled promise rejection:', error);
});
process.on('uncaughtException', (error) => {
  console.error('[process] Uncaught exception:', error);
});

/**
 * Graceful shutdown: stop the gateway, close the Mongo pool, exit cleanly.
 * @param {string} signal
 */
async function shutdown(signal) {
  console.log(`\n[shutdown] Received ${signal}, closing gracefully...`);
  try {
    await client.destroy();
    await disconnectDB();
    process.exit(0);
  } catch (error) {
    console.error('[shutdown] Error while closing:', error.message);
    process.exit(1);
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

/* -------------------------------------------------------------------------- */
/*                                    Start                                   */
/* -------------------------------------------------------------------------- */

(async () => {
  // The database is a hard dependency for commands, but a connection failure
  // should not prevent the ticket panel from being served.
  try {
    await connectDB();
  } catch {
    console.warn('[boot] Continuing without MongoDB — database commands will answer with an error.');
  }

  try {
    await client.login(DISCORD_TOKEN);
  } catch (error) {
    console.error('[boot] Login failed. Check DISCORD_TOKEN:', error.message);
    process.exit(1);
  }
})();

module.exports = { client, commands, registerCommand };

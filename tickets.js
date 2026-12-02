'use strict';

/**
 * tickets.js
 * ---------------------------------------------------------------------------
 * Interactive, button-driven support ticket system.
 *
 * Flow:
 *   /ticket-panel  ->  embed + "Create Ticket" button
 *   Create Ticket  ->  private channel (user + support role + bot)
 *   Claim Ticket   ->  support member claims it (topic updated, button disabled)
 *   Close Ticket   ->  plain-text transcript (.txt) to the log channel, then
 *                      the channel is deleted
 *
 * Every public handler is defensive: unknown custom IDs and permission errors
 * are answered with an ephemeral message instead of an unhandled rejection.
 * ---------------------------------------------------------------------------
 */

const {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
} = require('discord.js');

const { getTicketConfig, incrementTicketCount, isDatabaseReady } = require('./database');

/* -------------------------------------------------------------------------- */
/*                                  Constants                                 */
/* -------------------------------------------------------------------------- */

// Namespaced custom IDs keep the button router predictable and collision-free.
const TICKET_BUTTONS = Object.freeze({
  CREATE: 'ticket:create',
  CLAIM: 'ticket:claim',
  CLOSE: 'ticket:close',
});

const BRAND_COLOR = 0x5865f2; // Discord blurple — consistent across embeds.
const SUCCESS_COLOR = 0x57f287;
const DANGER_COLOR = 0xed4245;

// Topic prefix stores the ticket owner ID, which is how a channel is later
// recognised as a ticket and how permissions are validated.
const TOPIC_PREFIX = 'Ticket owner:';

const MAX_TRANSCRIPT_MESSAGES = 500;

/* -------------------------------------------------------------------------- */
/*                                   Helpers                                  */
/* -------------------------------------------------------------------------- */

/** Escape a username so it is always a valid Discord channel name. */
function buildTicketChannelName(member) {
  const base = (member.user.username || 'user')
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 20);
  return `ticket-${base || 'user'}`;
}

/** Guard: is this channel one of our ticket channels? */
function isTicketChannel(channel) {
  return Boolean(channel?.topic?.startsWith(TOPIC_PREFIX));
}

/**
 * Extract the owner ID stored in a ticket channel topic.
 * The topic may carry extra metadata after a pipe ("Ticket owner: 123 | Claimed by: 456"),
 * so only the first segment is the owner.
 */
function getTicketOwnerId(channel) {
  if (!channel?.topic?.startsWith(TOPIC_PREFIX)) return null;
  const ownerId = channel.topic.slice(TOPIC_PREFIX.length).split('|')[0].trim();
  return ownerId || null;
}

/**
 * Does the interacting member have support-level rights?
 * Support role from the environment wins; server managers are always allowed.
 */
function isSupportMember(member, supportRoleId) {
  if (!member) return false;
  if (member.permissions?.has(PermissionFlagsBits.ManageChannels)) return true;
  return Boolean(supportRoleId && member.roles?.cache?.has(supportRoleId));
}

/** Build the panel embed shown by `/ticket-panel`. */
function buildPanelEmbed() {
  return new EmbedBuilder()
    .setColor(BRAND_COLOR)
    .setTitle('🎫 Support Tickets')
    .setDescription(
      [
        'Need help from our team?',
        '',
        'Click the **Create Ticket** button below and a private channel will be',
        'opened for you. Only you and the support team can see it.',
        '',
        '**Guidelines**',
        '• Describe your issue clearly and include screenshots if useful.',
        '• Do not open multiple tickets for the same issue.',
        '• A staff member will claim your ticket shortly.',
      ].join('\n'),
    )
    .setFooter({ text: 'One open ticket per member' });
}

/** The button row attached to every ticket channel's welcome message. */
function buildTicketControls({ claimDisabled = false } = {}) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(TICKET_BUTTONS.CLAIM)
      .setLabel('Claim Ticket')
      .setEmoji('🙋')
      .setStyle(ButtonStyle.Primary)
      .setDisabled(claimDisabled),
    new ButtonBuilder()
      .setCustomId(TICKET_BUTTONS.CLOSE)
      .setLabel('Close Ticket')
      .setEmoji('🔒')
      .setStyle(ButtonStyle.Danger),
  );
}

/** Safely answer an interaction, whether or not it was already acknowledged. */
async function replySafely(interaction, payload) {
  try {
    if (interaction.deferred || interaction.replied) {
      await interaction.followUp({ ...payload, flags: MessageFlags.Ephemeral });
    } else {
      await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
    }
  } catch (error) {
    console.error('[tickets] Could not answer interaction:', error.message);
  }
}

/**
 * Read the guild's ticket configuration without ever throwing.
 * Returns sensible empty defaults when Mongo is unavailable.
 */
async function loadTicketConfig(guildId) {
  if (!isDatabaseReady()) return { categoryId: null, logChannelId: null, ticketCount: 0 };
  try {
    return await getTicketConfig(guildId);
  } catch (error) {
    console.error('[tickets] Could not load ticket config:', error.message);
    return { categoryId: null, logChannelId: null, ticketCount: 0 };
  }
}

/**
 * Find an already-open ticket owned by this member.
 * Prefers the channel cache, then falls back to an API fetch of text channels.
 */
async function findOpenTicket(guild, userId) {
  const match = (channel) =>
    channel.type === ChannelType.GuildText && getTicketOwnerId(channel) === userId;

  const cached = guild.channels.cache.find(match);
  if (cached) return cached;

  try {
    const fetched = await guild.channels.fetch();
    return fetched.find(match) ?? null;
  } catch (error) {
    console.error('[tickets] Could not scan guild channels:', error.message);
    return null;
  }
}

/** Format one message for the transcript file. */
function formatTranscriptLine(message) {
  const timestamp = message.createdAt.toISOString().replace('T', ' ').slice(0, 19);
  const author = `${message.author.username} (${message.author.id})`;
  const body = message.content?.trim() || '[no text content]';
  const attachments = message.attachments.size
    ? `\n    Attachments: ${[...message.attachments.values()].map((a) => a.url).join(', ')}`
    : '';
  const embeds = message.embeds.length ? `\n    [${message.embeds.length} embed(s)]` : '';

  return `[${timestamp}] ${author}\n    ${body}${attachments}${embeds}`;
}

/**
 * Page backwards through a channel's history and return the newest
 * `maxMessages` messages in chronological order (oldest first).
 */
async function fetchTranscriptMessages(channel, maxMessages = MAX_TRANSCRIPT_MESSAGES) {
  const collected = [];
  let before;

  while (collected.length < maxMessages) {
    const batch = await channel.messages.fetch({
      limit: Math.min(100, maxMessages - collected.length),
      ...(before ? { before } : {}),
    });

    if (batch.size === 0) break;

    collected.push(...batch.values());
    before = batch.last().id; // Collections are newest-first: last() is oldest.
  }

  return collected.reverse();
}

/** Compose the full plain-text transcript (no Discord length limit). */
function buildTranscriptText({ guild, channel, ownerId, closedBy, messages }) {
  const header = [
    '=========================================================',
    '                 DISCORD TICKET TRANSCRIPT',
    '=========================================================',
    `Guild     : ${guild.name} (${guild.id})`,
    `Channel   : #${channel.name} (${channel.id})`,
    `Owner ID  : ${ownerId ?? 'unknown'}`,
    `Closed by : ${closedBy.tag} (${closedBy.id})`,
    `Closed at : ${new Date().toISOString()}`,
    `Messages  : ${messages.length}`,
    '=========================================================',
    '',
  ].join('\n');

  const body = messages.length
    ? messages.map(formatTranscriptLine).join('\n\n')
    : '[No messages were found in this ticket.]';

  return `${header}${body}\n`;
}

/* -------------------------------------------------------------------------- */
/*                              Panel creation                                */
/* -------------------------------------------------------------------------- */

/**
 * Send the persistent ticket panel (embed + Create button) to a channel.
 * @param {import('discord.js').GuildTextBasedChannel} channel
 * @returns {Promise<import('discord.js').Message>}
 */
async function sendTicketPanel(channel) {
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(TICKET_BUTTONS.CREATE)
      .setLabel('Create Ticket')
      .setEmoji('📩')
      .setStyle(ButtonStyle.Success),
  );

  return channel.send({ embeds: [buildPanelEmbed()], components: [row] });
}

/* -------------------------------------------------------------------------- */
/*                            Button handlers                                 */
/* -------------------------------------------------------------------------- */

/**
 * Handle "Create Ticket".
 * Creates a private channel with explicit overwrites for the author, the
 * support role and the bot, then posts the claim/close controls.
 */
async function handleCreateTicket(interaction) {
  const { guild, member } = interaction;
  if (!guild || !member) {
    return replySafely(interaction, { content: '❌ Tickets can only be opened inside a server.' });
  }

  // Acknowledge immediately: channel creation plus welcome message can exceed 3s.
  await interaction.deferReply({ flags: MessageFlags.Ephemeral }).catch(() => {});

  const supportRoleId = process.env.SUPPORT_ROLE_ID || null;

  // One open ticket per member keeps the support queue manageable.
  const existing = await findOpenTicket(guild, member.id);
  if (existing) {
    return replySafely(interaction, {
      content: `⚠️ You already have an open ticket: <#${existing.id}>`,
    });
  }

  const config = await loadTicketConfig(guild.id);

  // Explicit allow/deny list: @everyone is locked out, everyone else is opted in.
  const permissionOverwrites = [
    {
      id: guild.roles.everyone.id,
      deny: [PermissionFlagsBits.ViewChannel],
    },
    {
      id: member.id,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.AttachFiles,
        PermissionFlagsBits.EmbedLinks,
      ],
    },
    {
      id: interaction.client.user.id,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.ManageChannels,
        PermissionFlagsBits.ManageMessages,
        PermissionFlagsBits.AttachFiles,
      ],
    },
  ];

  if (supportRoleId && guild.roles.cache.has(supportRoleId)) {
    permissionOverwrites.push({
      id: supportRoleId,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.AttachFiles,
        PermissionFlagsBits.ManageMessages,
      ],
    });
  } else {
    console.warn('[tickets] SUPPORT_ROLE_ID is missing or invalid — only the owner can see tickets.');
  }

  let channel;
  try {
    channel = await guild.channels.create({
      name: buildTicketChannelName(member),
      type: ChannelType.GuildText,
      topic: `${TOPIC_PREFIX} ${member.id}`,
      parent: config.categoryId || null,
      permissionOverwrites,
      reason: `Ticket opened by ${member.user.tag}`,
    });
  } catch (error) {
    console.error('[tickets] Channel creation failed:', error.message);
    return replySafely(interaction, {
      content:
        '❌ I could not create the ticket channel. Please make sure I have the **Manage Channels** permission.',
    });
  }

  // Counter is best-effort: a database hiccup must never break the ticket.
  if (isDatabaseReady()) {
    try {
      await incrementTicketCount(guild.id);
    } catch (error) {
      console.error('[tickets] Could not increment ticket counter:', error.message);
    }
  }

  try {
    await channel.send({
      content: `${member} — welcome to your ticket! Support will be with you shortly.`,
      embeds: [
        new EmbedBuilder()
          .setColor(BRAND_COLOR)
          .setTitle('🎫 Ticket opened')
          .setDescription(
            'Describe your issue in as much detail as possible.\nA staff member will **claim** this ticket soon.',
          )
          .addFields({ name: 'Opened by', value: `${member} (\`${member.id}\`)` })
          .setTimestamp(),
      ],
      components: [buildTicketControls()],
    });
  } catch (error) {
    console.error('[tickets] Could not send the ticket welcome message:', error.message);
  }

  return replySafely(interaction, { content: `✅ Your ticket is ready: <#${channel.id}>` });
}

/**
 * Handle "Claim Ticket".
 * Only support members may claim; the claim is written to the channel topic so
 * it survives restarts, and the claim button is disabled afterwards.
 */
async function handleClaimTicket(interaction) {
  const { channel, member, guild } = interaction;
  const supportRoleId = process.env.SUPPORT_ROLE_ID || null;

  if (!guild || !isTicketChannel(channel)) {
    return replySafely(interaction, { content: '❌ This button only works inside a ticket channel.' });
  }

  if (!isSupportMember(member, supportRoleId)) {
    return replySafely(interaction, { content: '❌ Only the support team can claim tickets.' });
  }

  const ownerId = getTicketOwnerId(channel);

  try {
    await interaction.reply({
      embeds: [
        new EmbedBuilder()
          .setColor(SUCCESS_COLOR)
          .setDescription(`🙋 ${member} has claimed this ticket and will assist you.`),
      ],
    });

    // Persist the claim on the channel topic so any handler can read it later.
    await channel.setTopic(`${TOPIC_PREFIX} ${ownerId ?? 'unknown'} | Claimed by: ${member.id}`);

    // Disable the claim button on the original controls message.
    const controls = await channel.messages.fetch({ limit: 10 });
    const controlsMessage = controls.find(
      (m) => m.author.id === interaction.client.user.id && m.components.length > 0,
    );

    if (controlsMessage) {
      await controlsMessage.edit({ components: [buildTicketControls({ claimDisabled: true })] });
    }
  } catch (error) {
    console.error('[tickets] Claim failed:', error.message);
    return replySafely(interaction, { content: '❌ I could not claim this ticket.' });
  }
}

/**
 * Handle "Close Ticket".
 * Fetches history, builds a `.txt` transcript buffer, uploads it to the
 * configured log channel and only then deletes the ticket channel.
 */
async function handleCloseTicket(interaction) {
  const { channel, member, guild } = interaction;
  const supportRoleId = process.env.SUPPORT_ROLE_ID || null;

  if (!guild || !isTicketChannel(channel)) {
    return replySafely(interaction, { content: '❌ This button only works inside a ticket channel.' });
  }

  const ownerId = getTicketOwnerId(channel);
  const isOwner = ownerId === member?.id;
  if (!isOwner && !isSupportMember(member, supportRoleId)) {
    return replySafely(interaction, { content: '❌ You cannot close this ticket.' });
  }

  await interaction.deferReply().catch(() => {});

  // 1. Collect history (bounded to keep memory predictable on huge tickets).
  let messages = [];
  try {
    messages = await fetchTranscriptMessages(channel);
  } catch (error) {
    console.error('[tickets] Transcript fetch failed:', error.message);
    await replySafely(interaction, { content: '❌ I could not read the ticket history.' });
    return;
  }

  // 2. Build the file locally: a Buffer sidesteps the 2,000-character limit.
  const transcriptText = buildTranscriptText({
    guild,
    channel,
    ownerId,
    closedBy: member.user,
    messages,
  });

  const attachment = new AttachmentBuilder(Buffer.from(transcriptText, 'utf-8'), {
    name: `transcript-${channel.name}-${Date.now()}.txt`,
    description: `Transcript for #${channel.name}`,
  });

  // 3. Deliver the transcript to the configured log channel before deleting.
  const config = await loadTicketConfig(guild.id);
  const logChannelId = config.logChannelId || guild.systemChannelId || null;
  const logChannel = logChannelId
    ? guild.channels.cache.get(logChannelId) ??
      (await guild.channels.fetch(logChannelId).catch(() => null))
    : null;

  if (logChannel?.isTextBased()) {
    try {
      await logChannel.send({
        embeds: [
          new EmbedBuilder()
            .setColor(DANGER_COLOR)
            .setTitle('🔒 Ticket closed')
            .addFields(
              { name: 'Channel', value: `#${channel.name}`, inline: true },
              { name: 'Owner', value: ownerId ? `<@${ownerId}>` : 'Unknown', inline: true },
              { name: 'Closed by', value: `${member}`, inline: true },
              { name: 'Messages', value: `${messages.length}`, inline: true },
            )
            .setTimestamp(),
        ],
        files: [attachment],
      });
    } catch (error) {
      console.error('[tickets] Could not upload the transcript:', error.message);
    }
  } else {
    console.warn('[tickets] No log channel configured or accessible; transcript was not saved.');
  }

  // 4. Say goodbye, then remove the channel.
  try {
    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setColor(DANGER_COLOR)
          .setDescription('🔒 Ticket closed. This channel will be deleted in a few seconds.'),
      ],
    });
  } catch (error) {
    console.error('[tickets] Could not send the closing notice:', error.message);
  }

  // Give Discord a moment so the closing notice is actually visible.
  await new Promise((resolve) => setTimeout(resolve, 4_000));

  try {
    await channel.delete(`Ticket closed by ${member.user.tag}`);
  } catch (error) {
    console.error('[tickets] Could not delete the ticket channel:', error.message);
    await channel
      .send({ content: '⚠️ I could not delete this channel. Please check my permissions.' })
      .catch(() => null);
  }
}

/**
 * Router for every ticket button.
 * New buttons only need one entry in TICKET_BUTTONS and one case here.
 *
 * @param {import('discord.js').ButtonInteraction} interaction
 */
async function handleTicketButton(interaction) {
  try {
    switch (interaction.customId) {
      case TICKET_BUTTONS.CREATE:
        return await handleCreateTicket(interaction);
      case TICKET_BUTTONS.CLAIM:
        return await handleClaimTicket(interaction);
      case TICKET_BUTTONS.CLOSE:
        return await handleCloseTicket(interaction);
      default:
        // Not a ticket button: ignore quietly so other handlers can claim it.
        return undefined;
    }
  } catch (error) {
    console.error(`[tickets] Unhandled error in button "${interaction.customId}":`, error);
    return replySafely(interaction, { content: '❌ Something went wrong. Please try again.' });
  }
}

module.exports = {
  TICKET_BUTTONS,
  sendTicketPanel,
  handleTicketButton,
  // Exported individually so they can be triggered by other features (e.g. a
  // dashboard command or a scheduled cleanup job) without touching the router.
  handleCreateTicket,
  handleClaimTicket,
  handleCloseTicket,
};

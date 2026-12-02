'use strict';

/**
 * database.js
 * ---------------------------------------------------------------------------
 * Single source of truth for persistence.
 *
 * Responsibilities:
 *   1. Open (and cache) the Mongoose connection so the bot never opens more
 *      than one pool, no matter how often connectDB() is called.
 *   2. Declare the data models used by the bot (warnings + per-guild ticket
 *      configuration).
 *   3. Expose tiny async helpers so command handlers stay free of query code.
 *
 * Adding a new collection is a two-line change: describe a Schema below and
 * export its model. Handlers import the helper, not Mongoose itself .
 * ---------------------------------------------------------------------------
 */

const mongoose = require('mongoose');

const { Schema, model, connection } = mongoose;

/* -------------------------------------------------------------------------- */
/*                                   Schemas                                  */
/* -------------------------------------------------------------------------- */

/**
 * WarnSchema — one document per warning issued through `/warn`.
 * Indexed by (guildId, userId) so `/warnings` stays fast on large servers.
 */
const WarnSchema = new Schema(
  {
    guildId: { type: String, required: true, index: true },
    userId: { type: String, required: true, index: true },
    moderatorId: { type: String, required: true },
    reason: {
      type: String,
      default: 'No reason provided.',
      trim: true,
      maxlength: 512,
    },
    timestamp: { type: Date, default: Date.now },
  },
  { versionKey: false, collection: 'warnings' },
);

// Compound index matching the exact sort used by the `/warnings` command.
WarnSchema.index({ guildId: 1, userId: 1, timestamp: -1 });

/**
 * TicketConfigSchema — one document per guild, holding the channel/category
 * IDs the ticket system needs plus a lifetime ticket counter.
 *
 * categoryId and logChannelId stay optional so a guild can fall back to the
 * environment defaults (or to no category / no log channel at all).
 */
const TicketConfigSchema = new Schema(
  {
    guildId: { type: String, required: true, unique: true, index: true },
    categoryId: { type: String, default: null },
    logChannelId: { type: String, default: null },
    ticketCount: { type: Number, default: 0, min: 0 },
  },
  { versionKey: false, collection: 'ticket_configs', timestamps: true },
);

/* -------------------------------------------------------------------------- */
/*                                   Models                                   */
/* -------------------------------------------------------------------------- */

const Warning = model('Warning', WarnSchema);
const TicketConfig = model('TicketConfig', TicketConfigSchema);

/* -------------------------------------------------------------------------- */
/*                            Connection lifecycle                           */
/* -------------------------------------------------------------------------- */

let connectionPromise = null; // Deduplicates concurrent connectDB() calls.
let listenersBound = false; // Mongoose events must only be registered once.

/**
 * Attach connection state logging exactly once.
 * Keeping this in one place makes connection issues obvious in production logs.
 */
function bindConnectionListeners() {
  if (listenersBound) return;
  listenersBound = true;

  connection.on('connected', () => {
    console.log('[database] MongoDB connected.');
  });

  // These events fire on transient network problems, not only on hard failures,
  // so they are logged as warnings and the driver keeps retrying on its own.
  connection.on('disconnected', () => {
    console.warn('[database] MongoDB disconnected. The driver will retry automatically.');
  });

  connection.on('error', (error) => {
    console.error('[database] MongoDB connection error:', error.message);
  });
}

/**
 * Connect to MongoDB.
 *
 * @param {string} [uri=process.env.MONGO_URI] Connection string.
 * @returns {Promise<import('mongoose').Connection|null>} The live connection,
 *          or null when no URI is configured (the bot still runs, minus
 *          persistence).
 * @throws  {Error} When the initial connection attempt fails, so the caller
 *          can decide between retrying or exiting.
 */
async function connectDB(uri = process.env.MONGO_URI) {
  if (!uri) {
    console.warn('[database] MONGO_URI is not set — running without persistence.');
    return null;
  }

  // readyState 1 === connected. Reuse the existing pool.
  if (connection.readyState === 1) return connection;

  // readyState 2 === connecting. Share the in-flight promise instead of
  // starting a second handshake.
  if (connectionPromise) return connectionPromise;

  bindConnectionListeners();

  connectionPromise = mongoose
    .connect(uri, {
      serverSelectionTimeoutMS: 10_000, // Fail fast instead of hanging on boot.
      maxPoolSize: 10,
    })
    .then(() => {
      console.log('[database] Connection pool ready.');
      return connection;
    })
    .catch((error) => {
      // Reset the cache so a later call can retry cleanly.
      connectionPromise = null;
      console.error('[database] Initial connection failed:', error.message);
      throw error;
    });

  return connectionPromise;
}

/**
 * Close the connection pool during shutdown so Node can exit without a timeout.
 */
async function disconnectDB() {
  try {
    if (connection.readyState === 0) return;
    await mongoose.disconnect();
    console.log('[database] Connection closed.');
  } catch (error) {
    console.error('[database] Error while closing the connection:', error.message);
  }
}

/**
 * Small guard used by handlers that may run before the database is ready
 * (or when the bot intentionally runs without Mongo).
 */
function isDatabaseReady() {
  return connection.readyState === 1;
}

/* -------------------------------------------------------------------------- */
/*                              Query helpers                                 */
/* -------------------------------------------------------------------------- */

/**
 * Store a warning and return the created document.
 * @returns {Promise<import('mongoose').Document>}
 */
async function addWarning({ guildId, userId, moderatorId, reason }) {
  return Warning.create({ guildId, userId, moderatorId, reason });
}

/**
 * Fetch a user's warnings for one guild, newest first.
 * @param {string} guildId
 * @param {string} userId
 * @param {number} [limit=10]
 */
async function getWarnings(guildId, userId, limit = 10) {
  return Warning.find({ guildId, userId }).sort({ timestamp: -1 }).limit(limit).lean();
}

/** Total warnings for a user in a guild — used for pagination footers. */
async function countWarnings(guildId, userId) {
  return Warning.countDocuments({ guildId, userId });
}

/**
 * Read (or lazily create) the ticket configuration of a guild.
 * A missing document is never an error: it simply means "use defaults".
 */
async function getTicketConfig(guildId) {
  return TicketConfig.findOneAndUpdate(
    { guildId },
    { $setOnInsert: { guildId } },
    { upsert: true, new: true, lean: true },
  );
}

/**
 * Persist ticket channel/category settings for a guild.
 * @param {string} guildId
 * @param {{ categoryId?: string|null, logChannelId?: string|null }} settings
 */
async function setTicketConfig(guildId, settings = {}) {
  return TicketConfig.findOneAndUpdate(
    { guildId },
    { $set: settings, $setOnInsert: { guildId } },
    { upsert: true, new: true, lean: true },
  );
}

/** Atomically bump the lifetime ticket counter (safe under concurrent opens). */
async function incrementTicketCount(guildId) {
  const config = await TicketConfig.findOneAndUpdate(
    { guildId },
    { $inc: { ticketCount: 1 }, $setOnInsert: { guildId } },
    { upsert: true, new: true, lean: true },
  );
  return config?.ticketCount ?? 0;
}

module.exports = {
  // Connection
  connectDB,
  disconnectDB,
  isDatabaseReady,
  // Models (exported so new features can reuse or extend them)
  Warning,
  TicketConfig,
  WarnSchema,
  TicketConfigSchema,
  // Queries
  addWarning,
  getWarnings,
  countWarnings,
  getTicketConfig,
  setTicketConfig,
  incrementTicketCount,
};

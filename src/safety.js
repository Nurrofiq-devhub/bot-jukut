import { randomInt } from 'node:crypto';

const queue = [];
let queueIsRunning = false;
let previousQueuedItem;
const lastCommandAt = new Map();
const lastQueuedSendAt = new Map();
const recentGlobalSendTimes = [];
const configuredCooldownMs = Number.parseInt(process.env.COMMAND_COOLDOWN_MS ?? '3000', 10);
const cooldownMs = Number.isFinite(configuredCooldownMs) ? Math.max(0, configuredCooldownMs) : 3000;
const configuredUserCooldownMs = Number.parseInt(process.env.USER_COOLDOWN_MS ?? '3000', 10);
const userCooldownMs = Number.isFinite(configuredUserCooldownMs) ? Math.max(0, configuredUserCooldownMs) : 3000;
const configuredMaxMessagesPerMinute = Number.parseInt(process.env.MAX_MESSAGES_PER_MIN ?? '20', 10);
const maxMessagesPerMinute = Number.isFinite(configuredMaxMessagesPerMinute)
  ? Math.max(1, configuredMaxMessagesPerMinute)
  : 20;

const waitForNextMessage = (previous, next) => previous.senderJid === next.senderJid && previous.jid === next.jid
  ? randomInt(1500, 2501)
  : randomInt(3000, 5001);

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getTypingDuration(text) {
  if (text.length <= 40) return randomInt(1000, 2001);
  const baseDuration = Math.min(7500, text.length * 30);
  const jitter = 0.85 + Math.random() * 0.3;
  return Math.min(7500, Math.round(baseDuration * jitter));
}

async function waitForRateLimits(item) {
  while (true) {
    const now = Date.now();
    while (recentGlobalSendTimes.length > 0 && now - recentGlobalSendTimes[0] >= 60_000) {
      recentGlobalSendTimes.shift();
    }

    const lastUserSendAt = lastQueuedSendAt.get(item.senderJid) ?? 0;
    const userWaitMs = Math.max(0, lastUserSendAt + userCooldownMs - now);
    const globalWaitMs = recentGlobalSendTimes.length >= maxMessagesPerMinute
      ? Math.max(0, recentGlobalSendTimes[0] + 60_000 - now)
      : 0;
    const waitMs = Math.max(userWaitMs, globalWaitMs);
    if (waitMs <= 0) return;
    await wait(waitMs);
  }
}

async function updatePresence(socket, status, jid) {
  try {
    await socket.sendPresenceUpdate(status, jid);
  } catch (error) {
    console.warn(`[ANTREAN] Gagal memperbarui presence ${status}:`, error?.message ?? error);
  }
}

async function runQueue() {
  if (queueIsRunning) return;
  queueIsRunning = true;

  while (queue.length > 0) {
    const item = queue.shift();
    const { socket, jid, senderJid, content, text, resolve, reject } = item;
    try {
      if (previousQueuedItem) {
        await wait(waitForNextMessage(previousQueuedItem, item));
      }

      await waitForRateLimits(item);
      await wait(randomInt(3000, 5001));
      await updatePresence(socket, 'composing', jid);
      await wait(getTypingDuration(text));
      await updatePresence(socket, 'paused', jid);
      const result = await socket.sendMessage(jid, content);
      await updatePresence(socket, 'paused', jid);
      const sentAt = Date.now();
      recentGlobalSendTimes.push(sentAt);
      lastQueuedSendAt.set(senderJid, sentAt);
      previousQueuedItem = item;
      resolve(result);
    } catch (error) {
      reject(error);
      previousQueuedItem = item;
    }
  }

  queueIsRunning = false;
}

/** Mengirim pesan satu per satu dengan jeda wajar. */
export function enqueueMessage(socket, jid, content, senderJid = jid) {
  return new Promise((resolve, reject) => {
    const text = typeof content?.text === 'string' ? content.text : '';
    queue.push({ socket, jid, senderJid, text, content, resolve, reject });
    void runQueue();
  });
}

/** Mencegah satu pengirim menjalankan perintah berulang terlalu cepat. */
export function isCommandOnCooldown(chatJid, senderJid) {
  const key = `${chatJid}:${senderJid}`;
  const now = Date.now();
  const previous = lastCommandAt.get(key) ?? 0;

  if (now - previous < cooldownMs) return true;
  lastCommandAt.set(key, now);
  return false;
}

/** Memeriksa grup yang diizinkan; daftar kosong berarti semua grup dipantau. */
export function isGroupAllowed(jid) {
  const allowedIds = getAllowedGroupIds();

  return allowedIds.length === 0 || allowedIds.includes(jid);
}

/** Mengambil daftar JID grup tujuan sesuai konfigurasi. */
export function getAllowedGroupIds() {
  return (process.env.ALLOWED_GROUP_ID ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
}

/** Memeriksa izin input stok dengan membandingkan JID persis seperti konfigurasi. */
export function canUseStockInput(chatJid, senderJid) {
  return isOwnerJid(senderJid) || (chatJid.endsWith('@g.us') && isGroupAllowed(chatJid));
}

/** Mengambil daftar JID owner untuk command dan notifikasi terkait stok. */
export function getOwnerJids() {
  return (process.env.OWNER_JIDS ?? '')
    .split(',')
    .map((jid) => jid.trim())
    .filter(Boolean);
}

/** Mengambil daftar kepala toko; gunakan OWNER_JIDS sebagai fallback konfigurasi. */
export function getKepalaTokoJids() {
  const configured = (process.env.KEPALA_TOKO_JIDS ?? '')
    .split(',')
    .map((jid) => jid.trim())
    .filter(Boolean);
  return configured.length > 0 ? configured : getOwnerJids();
}

/** Memeriksa JID owner sesuai daftar OWNER_JIDS tanpa normalisasi format JID. */
export function isOwnerJid(senderJid) {
  return getOwnerJids().includes(senderJid);
}

/** Memeriksa akses kepala toko, termasuk fallback ke daftar owner. */
export function isKepalaTokoJid(senderJid) {
  return getKepalaTokoJids().includes(senderJid);
}

/** Alias role helper untuk pemeriksaan akses Owner. */
export function isOwner(senderJid) {
  return isOwnerJid(senderJid);
}

/** Alias role helper untuk pemeriksaan akses Kepala Toko. */
export function isKepalaToko(senderJid) {
  return isKepalaTokoJid(senderJid);
}
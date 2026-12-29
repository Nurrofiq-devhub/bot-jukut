import { canUseStockInput, enqueueMessage } from '../safety.js';
import { kirimChatOwner } from '../services/sheets.js';

const sessionLifetimeMs = 5 * 60 * 1000;
const sessions = new Map();

function sessionKey(jid, senderJid) {
  return `${jid}:${senderJid}`;
}

function sendText(socket, jid, text, senderJid = jid) {
  return enqueueMessage(socket, jid, { text }, senderJid);
}

function scheduleSessionExpiry(key, session) {
  if (session.expiryTimer) clearTimeout(session.expiryTimer);
  session.expiresAt = Date.now() + sessionLifetimeMs;
  session.expiryTimer = setTimeout(() => {
    if (sessions.get(key) === session && session.expiresAt <= Date.now()) {
      sessions.delete(key);
    }
  }, sessionLifetimeMs);
  session.expiryTimer.unref?.();
}

function deleteSession(key) {
  const session = sessions.get(key);
  if (session?.expiryTimer) clearTimeout(session.expiryTimer);
  sessions.delete(key);
}

function refreshSession(session) {
  scheduleSessionExpiry(sessionKey(session.jid, session.senderJid), session);
}

function getSession(jid, senderJid) {
  const key = sessionKey(jid, senderJid);
  const session = sessions.get(key);
  if (!session) return undefined;
  if (session.expiresAt <= Date.now()) {
    deleteSession(key);
    return undefined;
  }
  return session;
}

function getJakartaHour() {
  const hour = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jakarta',
    hour: '2-digit',
    hourCycle: 'h23',
  }).format(new Date());
  return Number(hour);
}

function formatResult(result, target) {
  const items = result.masuk ?? [];
  const skipped = result.dilewati ?? [];
  const lines = [
    `Input stok berhasil dikirim ke ${target}.`,
    `Jumlah item masuk: ${items.length}.`,
  ];

  if (skipped.length > 0) {
    lines.push(`Kode/baris dilewati: ${skipped.join(', ')}.`);
  }
  return lines.join('\n');
}

function getSubmissionTarget(session) {
  const isSecondShift = getJakartaHour() >= 16;
  if (session.flow === 'RUSAK') return isSecondShift ? 'Rusak S2' : 'Rusak S1';
  if (session.flow === 'AKHIR') return isSecondShift ? 'Akhir S2' : 'Akhir S1';
  if (session.mode === 'AWAL') return 'Awal S1';
  return isSecondShift ? 'Tambah S2' : 'Tambah S1';
}

/** Memproses menu dan sesi input stok per chat serta pengirim. */
export async function handleStockFlow(socket, jid, senderJid, text) {
  const trimmedText = text.trim();
  const key = sessionKey(jid, senderJid);
  const session = getSession(jid, senderJid);
  const startMatch = trimmedText.match(/^\/(stok|rusak|akhir)(?:\s|$)/i);
  const startCommand = startMatch?.[1].toLowerCase();
  const isCancelCommand = /^(?:batal|\/batal)$/i.test(trimmedText);

  if (isCancelCommand && session) {
    deleteSession(key);
    await sendText(socket, jid, 'Input stok dibatalkan.', senderJid);
    return true;
  }

  if (startCommand) {
    if (!canUseStockInput(jid, senderJid)) {
      await sendText(socket, jid, 'Input stok hanya tersedia di grup outlet yang diizinkan atau untuk owner.', senderJid);
      return true;
    }

    const newSession = { step: startCommand === 'stok' ? 'WAIT_TYPE' : 'WAIT_ITEMS', jid, senderJid };
    if (startCommand === 'rusak') newSession.flow = 'RUSAK';
    if (startCommand === 'akhir') newSession.flow = 'AKHIR';
    sessions.set(key, newSession);
    scheduleSessionExpiry(key, newSession);
    if (startCommand === 'stok') {
      await sendText(socket, jid, 'Pilih jenis input stok:\n1. Stok Pagi (Awal)\n2. Tambahan (otomatis Shift Siang / Shift Sore sesuai jam pesan dikirim)\n\nBalas 1 atau 2 (ketik batal untuk batal).', senderJid);
    } else if (startCommand === 'rusak') {
      await sendText(socket, jid, 'Kirim daftar item rusak, satu item per baris. Contoh:\nPa 1\nTh 2\n\nKetik batal untuk membatalkan.', senderJid);
    } else {
      await sendText(socket, jid, 'Kirim daftar sisa fisik, satu item per baris. Contoh:\nPa 12\nDd 8\n\nKetik batal untuk membatalkan.', senderJid);
    }
    return true;
  }

  if (!session) return false;
  if (isCancelCommand) return true;

  if (!canUseStockInput(jid, senderJid)) {
    deleteSession(key);
    await sendText(socket, jid, 'Input stok hanya tersedia di grup outlet yang diizinkan atau untuk owner. Sesi ditutup.', senderJid);
    return true;
  }

  refreshSession(session);

  if (session.step === 'WAIT_TYPE') {
    if (trimmedText === '1') {
      session.step = 'WAIT_ITEMS';
      session.mode = 'AWAL';
      await sendText(socket, jid, 'Kirim daftar stok pagi, satu item per baris. Contoh:\nPa 10\nDd 10\n\nKetik batal untuk membatalkan.', senderJid);
      return true;
    }
    if (trimmedText === '2') {
      session.step = 'WAIT_ITEMS';
      session.mode = 'TAMBAHAN';
      await sendText(socket, jid, 'Kirim daftar stok tambahan, satu item per baris. Contoh:\nPa 8\nDd 7\n\nKetik batal untuk membatalkan.', senderJid);
      return true;
    }

    await sendText(socket, jid, 'Balas 1 untuk Stok Pagi atau 2 untuk Tambahan. Ketik batal untuk keluar.', senderJid);
    return true;
  }

  const target = getSubmissionTarget(session);

  deleteSession(key);
  try {
    const result = await kirimChatOwner(trimmedText, target);
    await sendText(socket, jid, formatResult(result, target), senderJid);
  } catch (error) {
    console.error('[SHEETS] Gagal mencatat input stok:', error);
    await sendText(socket, jid, 'Input stok gagal disimpan. Coba lagi nanti atau hubungi admin.', senderJid);
  }

  return true;
}

/** Mengetahui apakah pengirim masih memiliki sesi input aktif. */
export function hasStockSession(jid, senderJid) {
  return Boolean(getSession(jid, senderJid));
}
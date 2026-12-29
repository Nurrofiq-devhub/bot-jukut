import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { enqueueMessage, getAllowedGroupIds, getKepalaTokoJids } from './safety.js';
import { getJadwalHarian } from './services/sheets.js';

const currentDirectory = path.dirname(fileURLToPath(import.meta.url));
const sentJadwalPath = path.join(currentDirectory, '..', 'data', 'sent_jadwal.json');
let reminderIsRunning = false;

function getJakartaParts(date = new Date()) {
  return Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date).map(({ type, value }) => [type, value]));
}

function getScheduleData(response) {
  return response?.data ?? response;
}

function getShiftCrews(data, shift) {
  const rows = data?.[shift];
  return Array.isArray(rows) ? rows : [];
}

function getMentionTag(jid) {
  return `@${jid.split('@')[0].split(':')[0]}`;
}

/** Membentuk jadwal pesan sekaligus menyertakan mention JID yang valid. */
export function formatJadwalReminder(response, mode) {
  const data = getScheduleData(response);
  const siang = getShiftCrews(data, 'siang');
  const malam = getShiftCrews(data, 'malam');
  const dateLabel = data?.tanggal ?? data?.dateLabel ?? (mode === 'besok' ? 'Besok' : 'Hari ini');
  const title = mode === 'besok' ? 'Jadwal Besok' : 'Jadwal Hari Ini';
  const lines = [`${title} — ${dateLabel}`];
  const mentions = [];

  for (const [shiftName, crews] of [['SIANG', siang], ['MALAM', malam]]) {
    lines.push('', shiftName);
    for (const crew of crews) {
      const name = crew.nama ?? crew.name ?? 'Crew';
      const role = crew.role ?? crew.kode ?? crew.posisi ?? '';
      const jid = typeof crew.jid === 'string' ? crew.jid : '';
      const mention = jid ? getMentionTag(jid) : '';
      if (jid && !mentions.includes(jid)) mentions.push(jid);
      lines.push(`- ${name}${role ? ` (${role})` : ''}${mention ? ` ${mention}` : ''}`);
    }
  }

  if (siang.length === 0 && malam.length === 0) lines.push('', 'Jadwal belum tersedia.');
  return { text: lines.join('\n'), mentions };
}

async function readSentKeys() {
  await mkdir(path.dirname(sentJadwalPath), { recursive: true });
  try {
    await access(sentJadwalPath);
  } catch {
    return new Set();
  }

  const content = JSON.parse(await readFile(sentJadwalPath, 'utf8'));
  const keys = Array.isArray(content) ? content : content.sent ?? [];
  if (!Array.isArray(keys) || keys.some((key) => typeof key !== 'string')) {
    throw new Error('data/sent_jadwal.json berisi format yang tidak valid.');
  }
  return new Set(keys);
}

async function saveSentKeys(keys) {
  await mkdir(path.dirname(sentJadwalPath), { recursive: true });
  await writeFile(sentJadwalPath, `${JSON.stringify([...keys].sort(), null, 2)}\n`, 'utf8');
}

async function sendToGroups(socket, message) {
  const groups = getAllowedGroupIds();
  const kepalaTokoJids = getKepalaTokoJids();
  if (groups.length === 0 && kepalaTokoJids.length === 0) {
    console.warn('[JADWAL] Tidak ada grup outlet atau KEPALA_TOKO_JIDS tujuan; pengingat tidak dikirim.');
    return false;
  }

  for (const groupJid of groups) {
    await enqueueMessage(socket, groupJid, message);
  }
  for (const kepalaTokoJid of new Set(kepalaTokoJids)) {
    await enqueueMessage(socket, kepalaTokoJid, message);
  }
  return true;
}

/** Mengirim jadwal uji manual ke grup tanpa membaca atau mengubah status deduplikasi. */
export async function sendJadwalTest(socket, mode) {
  if (mode !== 'hari_ini' && mode !== 'besok') {
    throw new Error('Mode tes jadwal harus hari_ini atau besok.');
  }

  const response = await getJadwalHarian(mode);
  const data = getScheduleData(response);
  const siang = getShiftCrews(data, 'siang');
  const malam = getShiftCrews(data, 'malam');
  console.log(`[JADWAL] Tes ${mode}: siang=${siang.length}, malam=${malam.length}.`);

  const message = formatJadwalReminder(response, mode);
  return sendToGroups(socket, { text: message.text, mentions: message.mentions });
}

/** Memeriksa slot jadwal 08:00 dan 22:00 WIB. */
export async function pollJadwalReminder(socket, now = new Date()) {
  if (reminderIsRunning) return;

  const local = getJakartaParts(now);
  const minute = Number(local.minute);
  let slot;
  let mode;
  if (local.hour === '08' && minute <= 15) {
    slot = '08:00';
    mode = 'hari_ini';
  } else if (local.hour === '22' && minute <= 15) {
    slot = '22:00';
    mode = 'besok';
  } else {
    return;
  }

  reminderIsRunning = true;
  try {
    const date = `${local.year}-${local.month}-${local.day}`;
    const key = `${date}::${slot}`;
    const sentKeys = await readSentKeys();
    if (sentKeys.has(key)) return;

    const response = await getJadwalHarian(mode);
    const data = getScheduleData(response);
    const siang = getShiftCrews(data, 'siang');
    const malam = getShiftCrews(data, 'malam');
    console.log(`[JADWAL] Poll ${mode}: siang=${siang.length}, malam=${malam.length}.`);
    const message = formatJadwalReminder(response, mode);
    const sent = await sendToGroups(socket, { text: message.text, mentions: message.mentions });
    if (!sent) return;

    sentKeys.add(key);
    await saveSentKeys(sentKeys);
  } catch (error) {
    console.error('[JADWAL] Gagal mengambil atau mengirim jadwal:', error);
  } finally {
    reminderIsRunning = false;
  }
}

/** Menjalankan pemeriksaan jadwal satu menit sekali. */
export function startJadwalReminder(socket) {
  const timer = setInterval(() => {
    void pollJadwalReminder(socket);
  }, 60 * 1000);
  timer.unref?.();
  void pollJadwalReminder(socket);
  return timer;
}

import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { enqueueMessage, getAllowedGroupIds, getKepalaTokoJids } from './safety.js';
import { getBelumAbsen } from './services/sheets.js';

const currentDirectory = path.dirname(fileURLToPath(import.meta.url));
const sentAlertsPath = path.join(currentDirectory, '..', 'data', 'sent_absen_alerts.json');
const alertSlots = [
  { time: '09:30', kelompok: 'siang' },
  { time: '16:30', kelompok: 'malam' },
  { time: '18:30', kelompok: 'malam5jam' },
];
let alertIsRunning = false;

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

function getDueSlot(local) {
  const currentMinute = Number(local.hour) * 60 + Number(local.minute);
  return alertSlots.find(({ time }) => {
    const [hour, minute] = time.split(':').map(Number);
    const slotMinute = hour * 60 + minute;
    return currentMinute >= slotMinute && currentMinute <= slotMinute + 4;
  });
}

function getMissingCrews(response) {
  const data = response?.data ?? response;
  if (Array.isArray(data)) return data;
  return Array.isArray(data?.belumAbsen) ? data.belumAbsen : [];
}

function getMentionTag(jid) {
  return `@${jid.split('@')[0].split(':')[0]}`;
}

/** Membuat pengingat dengan mention hanya untuk crew yang memiliki JID. */
export function formatAbsenAlert(crewList, kelompok) {
  const lines = [
    '*PENGINGAT ABSEN*',
    `Mohon perhatian, berikut crew shift ${kelompok} yang belum tercatat absennya:`,
  ];
  const mentions = [];

  for (const crew of crewList) {
    const nama = String(crew.nama ?? crew.name ?? 'Crew').trim();
    const role = String(crew.role ?? crew.posisi ?? crew.jabatan ?? '-').trim();
    const jamMasuk = String(crew.jamMasuk ?? crew.jam_masuk ?? crew.startTime ?? '-').trim();
    const jid = typeof crew.jid === 'string' ? crew.jid.trim() : '';
    const mention = jid ? getMentionTag(jid) : '';
    if (jid && !mentions.includes(jid)) mentions.push(jid);
    lines.push(`- ${nama}${mention ? ` ${mention}` : ''} — ${role} — Jam masuk: ${jamMasuk}`);
  }

  lines.push('', 'Mohon segera konfirmasi atau melakukan absensi. Terima kasih.');
  return { text: lines.join('\n'), mentions };
}

async function readSentAlerts() {
  await mkdir(path.dirname(sentAlertsPath), { recursive: true });
  try {
    await access(sentAlertsPath);
  } catch {
    return {};
  }

  const state = JSON.parse(await readFile(sentAlertsPath, 'utf8'));
  if (!state || Array.isArray(state) || typeof state !== 'object') {
    throw new Error('data/sent_absen_alerts.json berisi format yang tidak valid.');
  }
  return state;
}

async function writeSentAlerts(state) {
  await mkdir(path.dirname(sentAlertsPath), { recursive: true });
  await writeFile(sentAlertsPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

async function sendToAllowedGroups(socket, message) {
  const groupJids = getAllowedGroupIds();
  const kepalaTokoJids = getKepalaTokoJids();
  if (groupJids.length === 0 && kepalaTokoJids.length === 0) {
    console.warn('[ABSEN] Tidak ada grup outlet atau KEPALA_TOKO_JIDS tujuan; pengingat tidak dikirim.');
    return false;
  }

  for (const groupJid of groupJids) {
    await enqueueMessage(socket, groupJid, message);
  }
  for (const kepalaTokoJid of new Set(kepalaTokoJids)) {
    await enqueueMessage(socket, kepalaTokoJid, message);
  }
  return true;
}

/** Memeriksa dan mengirim pengingat untuk slot absen yang sedang jatuh tempo. */
export async function pollAbsenAlerts(socket, now = new Date()) {
  if (alertIsRunning) return;

  const local = getJakartaParts(now);
  const slot = getDueSlot(local);
  if (!slot) return;

  alertIsRunning = true;
  try {
    const date = `${local.year}-${local.month}-${local.day}`;
    const key = `${date}:${slot.kelompok}`;
    const sentAlerts = await readSentAlerts();
    if (sentAlerts[key]) return;

    const response = await getBelumAbsen(slot.kelompok);
    const missingCrews = getMissingCrews(response);
    if (missingCrews.length === 0) return;

    const message = formatAbsenAlert(missingCrews, slot.kelompok);
    const sent = await sendToAllowedGroups(socket, {
      text: message.text,
      mentions: message.mentions,
    });
    if (!sent) return;

    sentAlerts[key] = true;
    await writeSentAlerts(sentAlerts);
  } catch (error) {
    console.error('[ABSEN] Gagal memeriksa atau mengirim pengingat:', error);
  } finally {
    alertIsRunning = false;
  }
}

/** Menjalankan scheduler pemeriksaan absen setiap menit. */
export function startAbsenAlert(socket) {
  const timer = setInterval(() => {
    void pollAbsenAlerts(socket);
  }, 60 * 1000);
  timer.unref?.();
  void pollAbsenAlerts(socket);
  return timer;
}
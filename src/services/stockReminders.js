import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { enqueueMessage, getAllowedGroupIds } from '../safety.js';
import { getRekapRestok } from './sheets.js';

const currentDirectory = path.dirname(fileURLToPath(import.meta.url));
const sentRemindersPath = path.join(currentDirectory, '..', '..', 'data', 'sent_reminders.json');
let reminderCheckIsRunning = false;

function getJakartaDateTime(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  return Object.fromEntries(parts.map(({ type, value }) => [type, value]));
}

function getTodayIso(parts) {
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function isTodayComplete(days, todayIso) {
  return days.some((day) => {
    const date = String(day.dateISO ?? day.date ?? day.dateLabel ?? '').trim();
    return day.complete === true && date === todayIso;
  });
}

async function readSentReminders() {
  await mkdir(path.dirname(sentRemindersPath), { recursive: true });
  try {
    await access(sentRemindersPath);
  } catch {
    return new Set();
  }

  const content = JSON.parse(await readFile(sentRemindersPath, 'utf8'));
  const keys = Array.isArray(content) ? content : content.sent ?? [];
  if (!Array.isArray(keys) || keys.some((key) => typeof key !== 'string')) {
    throw new Error('data/sent_reminders.json berisi format yang tidak valid.');
  }
  return new Set(keys);
}

async function writeSentReminders(keys) {
  await mkdir(path.dirname(sentRemindersPath), { recursive: true });
  await writeFile(sentRemindersPath, `${JSON.stringify([...keys].sort(), null, 2)}\n`, 'utf8');
}

async function sendReminder(socket, text) {
  const groupJids = getAllowedGroupIds();
  if (groupJids.length === 0) {
    console.warn('[PENGINGAT] ALLOWED_GROUP_ID kosong; pengingat tidak dikirim.');
    return false;
  }

  for (const groupJid of groupJids) {
    await enqueueMessage(socket, groupJid, { text });
  }
  return true;
}

/** Memeriksa slot pengingat yang sudah jatuh tempo pada pukul 22 WIB. */
export async function pollDailyStockReminders(socket, now = new Date()) {
  if (reminderCheckIsRunning) return;

  const local = getJakartaDateTime(now);
  if (local.hour !== '22') return;

  const minute = Number(local.minute);
  const dueSlots = [];
  if (minute >= 0) dueSlots.push({ time: '22:00', minute: 0 });
  if (minute >= 30) dueSlots.push({ time: '22:30', minute: 30 });

  reminderCheckIsRunning = true;
  try {
    const sentKeys = await readSentReminders();
    const todayIso = getTodayIso(local);
    const pendingSlots = dueSlots.filter(({ time }) => !sentKeys.has(`${todayIso}::${time}`));
    if (pendingSlots.length === 0) return;

    const response = await getRekapRestok();
    const days = Array.isArray(response?.days) ? response.days : [];
    if (isTodayComplete(days, todayIso)) return;

    for (const slot of pendingSlots) {
      const message = slot.time === '22:00'
        ? 'Pengingat: cek stok harian hari ini belum dicentang lengkap.'
        : 'Pengingat 22:30: cek stok harian hari ini masih belum dicentang lengkap.';
      const sent = await sendReminder(socket, message);
      if (!sent) return;
      sentKeys.add(`${todayIso}::${slot.time}`);
      await writeSentReminders(sentKeys);
    }
  } catch (error) {
    console.error('[PENGINGAT] Gagal memeriksa status stok harian:', error);
  } finally {
    reminderCheckIsRunning = false;
  }
}

import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { enqueueMessage, getAllowedGroupIds } from '../safety.js';
import { getRekapRestok } from './sheets.js';
import { pollStokAlerts } from '../stokAlert.js';
import { pollDailyStockReminders } from './stockReminders.js';

const currentDirectory = path.dirname(fileURLToPath(import.meta.url));
const sentDatesPath = path.join(currentDirectory, '..', '..', 'data', 'sent_rekap.json');
let pollIsRunning = false;

function getDays(response) {
  if (Array.isArray(response)) return response;
  if (Array.isArray(response?.days)) return response.days;
  return [];
}

function isCompleteDay(day) {
  return day?.complete === true
    || day?.isComplete === true
    || day?.checked === true
    || day?.completed === true
    || String(day?.status ?? '').toUpperCase() === 'LENGKAP';
}

function hasDayIdentity(day) {
  return Boolean(day?.sheetName && day?.dateLabel);
}

function getDayKey(day) {
  return `${day.sheetName}::${day.dateLabel}`;
}

function getDateSortValue(day, fallbackIndex) {
  const dateValue = day.dateISO ?? day.date ?? day.dateValue;
  if (dateValue) {
    const parsedDate = new Date(dateValue);
    if (!Number.isNaN(parsedDate.getTime())) return parsedDate.getTime();
  }

  const label = String(day.dateLabel ?? '');
  const localDate = label.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
  if (localDate) {
    return new Date(Number(localDate[3]), Number(localDate[2]) - 1, Number(localDate[1])).getTime();
  }

  return fallbackIndex;
}

function getLatestCompleteDay(days) {
  return days
    .map((day, index) => ({ day, index }))
    .filter(({ day }) => hasDayIdentity(day) && isCompleteDay(day))
    .sort((left, right) => getDateSortValue(left.day, left.index) - getDateSortValue(right.day, right.index))
    .at(-1)?.day;
}

function getItems(day) {
  return Array.isArray(day.items) ? day.items : [];
}

function getItemsForStatus(day, status) {
  const explicitItems = status === 'HABIS' ? day.habis : day.perluRestok;
  if (Array.isArray(explicitItems)) return explicitItems;
  return getItems(day).filter((item) => String(item.status ?? '').toUpperCase() === status);
}

function getRefillables(day) {
  const refillables = day.refillables ?? day.refillable ?? day.bahanRefillable;
  return Array.isArray(refillables) ? refillables : [];
}

/** Membentuk pesan rekap bersih untuk WhatsApp. */
export function formatRekapMessage(day) {
  const lines = [`Rekap Stok — ${day.dateLabel}`];
  const habis = getItemsForStatus(day, 'HABIS');
  const restok = getItemsForStatus(day, 'RESTOK');
  const refillables = getRefillables(day).filter((item) => item.perluOrder === true);

  if (habis.length > 0) {
    lines.push('', 'Habis');
    for (const item of habis) {
      lines.push(`- ${item.nama} (${item.stokAkhir} ${item.satuan})`);
    }
  }

  if (restok.length > 0) {
    lines.push('', 'Perlu Restok');
    for (const item of restok) {
      lines.push(`- ${item.nama} (${item.stokAkhir} ${item.satuan})`);
    }
  }

  if (refillables.length > 0) {
    lines.push('', 'Refillable');
    for (const item of refillables) {
      const note = item.ket ? ` (${item.ket})` : '';
      lines.push(`- ${item.nama}: isi ${item.isi}, kosong ${item.kosong} ${item.satuan}${note}`);
    }
  }

  if (habis.length === 0 && restok.length === 0 && refillables.length === 0) {
    lines.push('Semua stok terpantau aman.');
  }

  return lines.join('\n');
}

async function ensureDataDirectory() {
  await mkdir(path.dirname(sentDatesPath), { recursive: true });
}

async function readSentDates() {
  await ensureDataDirectory();
  try {
    await access(sentDatesPath);
  } catch {
    return { firstRun: true, keys: new Set() };
  }

  const saved = JSON.parse(await readFile(sentDatesPath, 'utf8'));
  const keys = Array.isArray(saved) ? saved : saved.sent ?? [];
  if (!Array.isArray(keys) || keys.some((key) => typeof key !== 'string')) {
    throw new Error('data/sent_rekap.json berisi format yang tidak valid.');
  }
  return { firstRun: false, keys: new Set(keys) };
}

async function writeSentDates(keys) {
  await ensureDataDirectory();
  const contents = `${JSON.stringify([...keys].sort(), null, 2)}\n`;
  await writeFile(sentDatesPath, contents, 'utf8');
}

function isOperationalHour(date = new Date()) {
  const hour = Number(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jakarta',
    hour: '2-digit',
    hourCycle: 'h23',
  }).format(date));
  return hour >= 10 && hour <= 23;
}

function getPollIntervalMs() {
  const configuredMinutes = Number.parseFloat(process.env.REKAP_POLL_MINUTES ?? '5');
  const minutes = Number.isFinite(configuredMinutes) && configuredMinutes > 0 ? configuredMinutes : 5;
  return minutes * 60 * 1000;
}

async function sendToAllowedGroups(socket, message) {
  const groupJids = getAllowedGroupIds();
  if (groupJids.length === 0) {
    console.warn('[REKAP] ALLOWED_GROUP_ID kosong; rekap tidak dikirim ke WhatsApp.');
    return false;
  }

  for (const groupJid of groupJids) {
    await enqueueMessage(socket, groupJid, { text: message });
  }
  return true;
}

/** Polling hanya membaca Apps Script dan mengirim rekap hari baru yang lengkap. */
export async function pollRekapRestok(socket) {
  if (pollIsRunning || !isOperationalHour()) return;
  pollIsRunning = true;

  try {
    const response = await getRekapRestok();
    const days = getDays(response);
    if (days.length === 0 && response?.message) {
      console.warn(`[REKAP] ${response.message}`);
      return;
    }
    const completedDays = days.filter((day) => hasDayIdentity(day) && isCompleteDay(day));
    const storage = await readSentDates();

    if (storage.firstRun) {
      for (const day of completedDays) storage.keys.add(getDayKey(day));
      await writeSentDates(storage.keys);
      console.log(`[REKAP] Inisialisasi selesai; ${completedDays.length} tanggal lama ditandai tanpa mengirim.`);
      return;
    }

    const newDays = completedDays
      .filter((day) => !storage.keys.has(getDayKey(day)))
      .sort((left, right) => getDateSortValue(left, 0) - getDateSortValue(right, 0));

    for (const day of newDays) {
      const sent = await sendToAllowedGroups(socket, formatRekapMessage(day));
      if (!sent) return;
      storage.keys.add(getDayKey(day));
      await writeSentDates(storage.keys);
    }
  } catch (error) {
    console.error('[REKAP] Gagal memeriksa atau mengirim rekap:', error);
  } finally {
    pollIsRunning = false;
  }
}

/** Memulai polling Apps Script pada interval konfigurasi. */
export function startRekapPolling(socket) {
  const runPolls = () => {
    void Promise.all([
      pollRekapRestok(socket),
      pollStokAlerts(socket),
      pollDailyStockReminders(socket),
    ]);
  };

  const interval = setInterval(() => {
    runPolls();
  }, getPollIntervalMs());
  interval.unref?.();
  runPolls();
  return interval;
}

/** Mengambil rekap lengkap terbaru untuk command manual. */
export async function getLatestRekapMessage() {
  const response = await getRekapRestok();
  const latestDay = getLatestCompleteDay(getDays(response));
  if (!latestDay) return 'Belum ada rekap restok yang berstatus lengkap.';
  return formatRekapMessage(latestDay);
}

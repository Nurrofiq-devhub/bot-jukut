import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { enqueueMessage, getOwnerJids } from './safety.js';
import { getStokAyam } from './services/sheets.js';

const currentDirectory = path.dirname(fileURLToPath(import.meta.url));
const sentAlertsPath = path.join(currentDirectory, '..', 'data', 'sent_alerts.json');
const defaultAlertItems = [
  'Ayam Paha Atas',
  'Ayam Paha Bawah',
  'Ayam Dada',
  'Ayam Sayap',
  'Ati Ampela',
  'Tahu',
  'Tempe',
];
let pollIsRunning = false;

function isOperationalHour(date = new Date()) {
  const hour = Number(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jakarta',
    hour: '2-digit',
    hourCycle: 'h23',
  }).format(date));
  return hour >= 10 && hour <= 23;
}

function getAlertItems() {
  const configured = process.env.ALERT_ITEMS;
  const values = configured === undefined
    ? defaultAlertItems
    : configured.split(',').map((item) => item.trim()).filter(Boolean);
  return new Set(values.map((item) => item.toLocaleLowerCase('id-ID')));
}

function getThreshold() {
  const configured = Number.parseFloat(process.env.LOW_STOCK_THRESHOLD ?? '5');
  return Number.isFinite(configured) ? configured : 5;
}

function getLevel(stock, threshold) {
  if (stock <= 0) return 'HABIS';
  if (stock <= threshold) return 'MENIPIS';
  return 'AMAN';
}

function getLevelRank(level) {
  if (level === 'MENIPIS') return 1;
  if (level === 'HABIS') return 2;
  return 0;
}

function formatJakartaTime(date = new Date()) {
  return new Intl.DateTimeFormat('id-ID', {
    timeZone: 'Asia/Jakarta',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(date);
}

/** Membentuk satu pesan alert untuk semua item yang naik level. */
export function formatStokAlert(items, date = new Date()) {
  const lines = [`Info Stok Menipis (${formatJakartaTime(date)}):`];
  for (const { item, level, stock, threshold } of items) {
    const displayedStock = Math.max(0, stock);
    const detail = `sisa *${displayedStock}* (batas min: ${threshold})${level === 'HABIS' ? ' — HABIS' : ''}`;
    lines.push(`- ${item}: ${detail}`);
  }
  return lines.join('\n');
}

async function ensureDataDirectory() {
  await mkdir(path.dirname(sentAlertsPath), { recursive: true });
}

async function readAlertState() {
  await ensureDataDirectory();
  try {
    await access(sentAlertsPath);
  } catch {
    return {};
  }

  const state = JSON.parse(await readFile(sentAlertsPath, 'utf8'));
  if (!state || Array.isArray(state) || typeof state !== 'object') {
    throw new Error('data/sent_alerts.json berisi format yang tidak valid.');
  }
  return state;
}

async function writeAlertState(state) {
  await ensureDataDirectory();
  await writeFile(sentAlertsPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

async function sendToAllowedGroups(socket, message) {
  const ownerJids = getOwnerJids();
  if (ownerJids.length === 0) {
    console.warn('[ALERT STOK] OWNER_JIDS kosong; alert tidak dikirim.');
    return false;
  }

  for (const ownerJid of new Set(ownerJids)) {
    await enqueueMessage(socket, ownerJid, { text: message });
  }
  return true;
}

/** Memeriksa stok live dan memberi alert hanya saat level naik. */
export async function pollStokAlerts(socket) {
  if (pollIsRunning || !isOperationalHour()) return;
  pollIsRunning = true;

  try {
    const stockData = await getStokAyam();
    const date = String(stockData.tanggal ?? '').trim();
    if (!date) {
      console.warn('[ALERT STOK] Tanggal stok tidak tersedia; pemeriksaan dilewati.');
      return;
    }

    const configuredItems = getAlertItems();
    const defaultThreshold = getThreshold();
    const state = await readAlertState();
    const updatedState = { ...state };
    const newAlerts = [];

    for (const item of stockData.items ?? []) {
      const itemName = String(item.item ?? '').trim();
      if (!itemName || !configuredItems.has(itemName.toLocaleLowerCase('id-ID'))) continue;

      const stock = Number(item.stokSeharusnya);
      if (!Number.isFinite(stock)) continue;

      const threshold = (item.batasMin !== null
        && item.batasMin !== undefined
        && Number(item.batasMin) > 0)
        ? Number(item.batasMin)
        : defaultThreshold;

      const key = `${date}::${item.item}`;
      const level = getLevel(stock, threshold);
      const previousLevel = state[key] ?? 'AMAN';

      if (level === 'AMAN') {
        delete updatedState[key];
        continue;
      }

      if (getLevelRank(level) > getLevelRank(previousLevel)) {
        newAlerts.push({ key, item: itemName, level, stock, threshold });
      } else {
        updatedState[key] = level;
      }
    }

    if (newAlerts.length > 0) {
      const message = formatStokAlert(newAlerts);
      const sent = await sendToAllowedGroups(socket, message);
      if (sent) {
        for (const alert of newAlerts) {
          updatedState[alert.key] = alert.level;
        }
      } else {
        for (const alert of newAlerts) {
          delete updatedState[alert.key];
        }
      }
    }

    if (JSON.stringify(state) !== JSON.stringify(updatedState)) {
      await writeAlertState(updatedState);
    }
  } catch (error) {
    console.error('[ALERT STOK] Gagal memeriksa stok:', error);
  } finally {
    pollIsRunning = false;
  }
}

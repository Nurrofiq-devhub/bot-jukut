import { enqueueMessage } from '../safety.js';
import { getStokAyam, kirimChatOwner } from '../services/sheets.js';
import { getLatestRekapMessage } from '../services/rekap.js';

const helpText = [
  'Perintah bot Ayam Jukut Cabe Ijo:',
  '',
  'Perintah di Grup Outlet:',
  '/stok — input stok pagi atau tambahan',
  '/rusak — catat item rusak',
  '/akhir — catat sisa fisik',
  '/absen — kirim foto dengan caption /absen [keterangan]',
  '!sisa — cek sisa stok live',
  '!rekap — tampilkan rekap restok terbaru',
  '!stok — lihat ringkasan stok ayam',
  '',
  'Perintah di Chat Pribadi (DM):',
  '/daftar Nama — daftar sebagai crew',
  '/tukarjadwal — ajukan tukar jadwal',
  '/tukarjadwal depan — pilih jadwal periode berikutnya',
  '',
  'Perintah Umum (Grup & DM):',
  '/jadwal — lihat jadwal minggu ini',
  '/jadwal depan — lihat jadwal minggu depan',
  '!ping — cek apakah bot aktif',
  '!id — lihat JID chat atau grup ini',
  '!help — lihat daftar perintah',
].join('\n');

function formatStockSummary(stock) {
  const lines = [
    `Ringkasan stok ayam — ${stock.tanggal || 'tanggal tidak tersedia'}`,
    `Sync POS: ${stock.statusSync || 'belum ada status'}`,
  ];

  for (const item of stock.items ?? []) {
    lines.push(`${item.item}: stok ${item.totalStock}, POS ${item.terjualPos}, rusak ${item.rusak}, akhir fisik ${item.akhirFisik}, selisih ${item.selisih}`);
  }

  lines.push(`Paket ayam: ${stock.paket?.total ?? 0} porsi (siang ${stock.paket?.siang ?? 0}, malam ${stock.paket?.malam ?? 0})`);
  lines.push(`Non paket ayam: ${stock.nonPaket?.total ?? 0} porsi (siang ${stock.nonPaket?.siang ?? 0}, malam ${stock.nonPaket?.malam ?? 0})`);
  return lines.join('\n');
}

function formatLiveStock(stock) {
  const configuredNames = (process.env.ALERT_ITEMS ?? '')
    .split(',')
    .map((name) => name.trim().toLocaleLowerCase('id-ID'))
    .filter(Boolean);
  const priority = new Set(configuredNames);
  const thresholdValue = Number.parseFloat(process.env.LOW_STOCK_THRESHOLD ?? '5');
  const threshold = Number.isFinite(thresholdValue) ? thresholdValue : 5;
  const items = (stock.items ?? [])
    .filter((item) => Number(item.totalStock) > 0)
    .sort((left, right) => {
      const leftPriority = priority.has(String(left.item).toLocaleLowerCase('id-ID')) ? 0 : 1;
      const rightPriority = priority.has(String(right.item).toLocaleLowerCase('id-ID')) ? 0 : 1;
      return leftPriority - rightPriority;
    });
  const lines = [
    `Sisa stok live — ${stock.tanggal || 'tanggal tidak tersedia'}`,
    `Sync POS: ${stock.statusSync || 'tidak tersedia'}`,
  ];

  for (const item of items) {
    const remaining = Number(item.stokSeharusnya);
    if (!Number.isFinite(remaining)) continue;
    const level = remaining <= 0 ? 'HABIS' : remaining <= threshold ? 'MENIPIS' : '';
    const suffix = level ? ` — ${level}` : '';
    lines.push(`- ${item.item}: ${remaining} pcs${suffix}`);
  }

  if (items.length === 0) lines.push('Belum ada item dengan stok masuk hari ini.');
  return lines.join('\n');
}

function parseInputCommand(text) {
  const firstLine = text.split(/\r?\n/, 1)[0];
  const match = firstLine.match(/^!input\s+(Awal\s+S1|Tambah\s+S1|Tambah\s+S2)\s*$/i);
  if (!match) return null;

  const body = text.slice(firstLine.length).replace(/^\r?\n/, '').trim();
  return { target: match[1], body };
}

/** Menjalankan perintah dasar yang dikenali bot. */
export async function handleBasicCommand(socket, jid, command, text = '', senderJid = '') {
  let response;

  switch (command) {
    case '!ping':
      response = 'Pong! Bot outlet aktif.';
      break;
    case '!id':
      response = `JID chat ini: ${jid}`;
      break;
    case '!stok': {
      try {
        const stock = await getStokAyam();
        response = formatStockSummary(stock);
      } catch (error) {
        console.error('[SHEETS] Gagal mengambil stok ayam:', error);
        response = 'Stok belum bisa diambil. Periksa URL Web App, API key, dan deployment Apps Script.';
      }
      break;
    }
    case '!sisa': {
      try {
        const stock = await getStokAyam();
        response = formatLiveStock(stock);
      } catch (error) {
        console.error('[SHEETS] Gagal mengambil sisa stok live:', error);
        response = 'Sisa stok belum bisa diambil. Periksa koneksi dan pengaturan Web App.';
      }
      break;
    }
    case '!rekap': {
      try {
        response = await getLatestRekapMessage();
      } catch (error) {
        console.error('[REKAP] Gagal mengambil rekap terbaru:', error);
        response = 'Rekap belum bisa diambil. Periksa koneksi dan pengaturan Web App.';
      }
      break;
    }
    case '!input': {
      const ownerJid = (process.env.OWNER_JID ?? '').trim();
      if (!ownerJid || senderJid !== ownerJid) {
        response = 'Perintah input stok hanya tersedia untuk JID owner yang diatur pada OWNER_JID.';
        break;
      }

      const input = parseInputCommand(text);
      if (!input || !input.body) {
        response = 'Format:\n!input Awal S1\npa 10\npb 5\n\nTarget lain: Tambah S1 atau Tambah S2.';
        break;
      }

      try {
        const result = await kirimChatOwner(input.body, input.target);
        const inserted = (result.masuk ?? []).map((item) => `${item.item}: ${item.nilai} (${item.kolom})`);
        const skipped = result.dilewati ?? [];
        response = [
          inserted.length ? `Tercatat:\n${inserted.join('\n')}` : 'Tidak ada item yang tercatat.',
          skipped.length ? `Dilewati:\n${skipped.join('\n')}` : '',
        ].filter(Boolean).join('\n\n');
      } catch (error) {
        console.error('[SHEETS] Gagal mencatat input owner:', error);
        response = 'Input stok gagal dicatat. Periksa URL Web App, API key, dan deployment Apps Script.';
      }
      break;
    }
    case '!help':
      response = helpText;
      break;
    default:
      return false;
  }

  await enqueueMessage(socket, jid, { text: response }, senderJid || jid);
  return true;
}
import {
  enqueueMessage,
  isKepalaTokoJid,
  isOwnerJid,
} from '../safety.js';
import { getStokAyam, kirimChatOwner } from '../services/sheets.js';
import { getLatestRekapMessage } from '../services/rekap.js';

const crewHelp = [
  'Perintah bot Ayam Jukut Cabe Ijo:',
  '',
  '*Grup Outlet (grup yang diizinkan):*',
  '/absen — kirim foto dengan caption /absen [keterangan]',
  '/jadwal — lihat jadwal minggu ini',
  '/jadwal depan — lihat jadwal minggu depan',
  '/stok — input stok pagi atau tambahan',
  '/rusak — catat item rusak',
  '/akhir — catat sisa fisik',
  '!stok — lihat ringkasan stok ayam',
  '!sisa — cek sisa stok live',
  '!rekap — tampilkan rekap restok terbaru',
  '',
  '*Chat Pribadi (DM):*',
  '/daftar Nama — daftar sebagai crew',
  '/jadwal — lihat jadwal minggu ini',
  '/jadwal depan — lihat jadwal minggu depan',
  '/tukarjadwal — ajukan ganti satu arah atau tukar balik',
  '/tukarjadwal depan — pilih jadwal minggu depan',
  '/ubahrole — ajukan perubahan role ke Kepala Toko',
  '!id — lihat JID WhatsApp kamu sendiri',
  '!ping — cek apakah bot aktif',
  '!help — lihat daftar perintah',
];

/** Membuat daftar perintah yang sesuai dengan akses pengirim. */
export function formatHelp(senderJid) {
  const isOwner = isOwnerJid(senderJid);
  const isKepalaToko = isKepalaTokoJid(senderJid);
  const ownerListConfigured = (process.env.OWNER_JIDS ?? '').split(',').some((jid) => jid.trim());
  const isLegacyInputOwner = !ownerListConfigured
    && Boolean((process.env.OWNER_JID ?? '').trim())
    && senderJid === process.env.OWNER_JID.trim();
  const lines = [...crewHelp];

  if (isKepalaToko) {
    lines.push(
      '',
      '*Khusus Kepala Toko:*',
      '/umum <pesan> — kirim pengumuman ke grup outlet (DM)',
      '/umumtag <pesan> — pengumuman dengan mention crew bertugas (DM)',
      '/jadwalbesok — kirim jadwal besok ke grup outlet',
      '!testjadwal hari_ini|besok — kirim uji jadwal ke grup',
      'Approval ubah role (DM): YA <id>, SATU <id>, atau TOLAK <id>',
    );
    if (!isOwner) {
      lines.push(
        '/broadcast <pesan> — kirim pesan bertahap ke crew (DM)',
        '/stopbroadcast — hentikan broadcast setelah pesan aktif (DM)',
        '!id — lihat JID grup ini',
      );
    }
  }

  if (isOwner) {
    lines.push(
      '',
      '*Khusus Owner:*',
      '!input Awal S1 / Tambah S1 / Tambah S2 — input stok Owner',
      'Notifikasi stok menipis dan rekap restok dikirim ke DM Owner.',
    );
    if (!isKepalaToko) {
      lines.push(
        '/broadcast <pesan> — kirim pesan bertahap ke crew (DM)',
        '/stopbroadcast — hentikan broadcast setelah pesan aktif (DM)',
        '!id — lihat JID grup ini',
      );
    }
  }

  if (isOwner && isKepalaToko) {
    lines.push(
      '',
      '*Akses Owner & Kepala Toko:*',
      '/broadcast <pesan> — kirim pesan bertahap ke crew (DM)',
      '/stopbroadcast — hentikan broadcast setelah pesan aktif (DM)',
      '!id — lihat JID grup ini',
    );
  }

  if (!isOwner && isLegacyInputOwner) {
    lines.push('', '*Kompatibilitas Owner Lama:*', '!input Awal S1 / Tambah S1 / Tambah S2 — input stok');
  }

  return lines.join('\n');
}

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
      if (jid.endsWith('@g.us') && !isOwnerJid(senderJid) && !isKepalaTokoJid(senderJid)) {
        return true;
      }
      response = jid.endsWith('@g.us')
        ? `JID grup ini: ${jid}`
        : `JID WhatsApp kamu: ${senderJid}`;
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
      const ownerListConfigured = (process.env.OWNER_JIDS ?? '').split(',').some((jid) => jid.trim());
      const isLegacyOwner = !ownerListConfigured && ownerJid && senderJid === ownerJid;
      if (!isOwnerJid(senderJid) && !isLegacyOwner) {
        return true;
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
      response = formatHelp(senderJid);
      break;
    default:
      return false;
  }

  await enqueueMessage(socket, jid, { text: response }, senderJid || jid);
  return true;
}
import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { startAbsenAlert } from './absenAlert.js';
import { handleAnnouncementCommand, isAnnouncementCommand } from './commands/announcement.js';
import { handleBroadcastCommand, isBroadcastCommand } from './commands/broadcast.js';
import { handleBasicCommand } from './commands/basic.js';
import { handleRoleChangeMessage } from './commands/roleChange.js';
import { handleScheduleSwapMessage } from './commands/scheduleSwap.js';
import {
  handleJadwalMessage,
  handlePendingAbsenceMessage,
  hasPendingAbsenceSession,
} from './commands/jadwal.js';
import { handleStockFlow, hasStockSession } from './commands/stockFlow.js';
import { sendJadwalTest, startJadwalReminder } from './jadwalReminder.js';
import { startRekapPolling } from './services/rekap.js';
import { enqueueMessage, isCommandOnCooldown, isGroupAllowed, isKepalaTokoJid, isOwnerJid } from './safety.js';

const currentDirectory = path.dirname(fileURLToPath(import.meta.url));
const authDirectory = path.join(currentDirectory, '..', 'auth_info');
const logger = pino({ level: process.env.LOG_LEVEL ?? 'silent' });
let reconnectTimer;
let isConnecting = false;
let rekapPollTimer;
let jadwalReminderTimer;
let absenAlertTimer;
let pairingRequested = false;

function getMessageText(message) {
  const content = message.message;
  return content?.conversation
    ?? content?.extendedTextMessage?.text
    ?? content?.imageMessage?.caption
    ?? content?.videoMessage?.caption
    ?? '';
}

async function onMessages(socket, event) {
  if (event.type !== 'notify') return;

  for (const message of event.messages ?? []) {
    if (message.key?.fromMe) continue;

    const jid = message.key?.remoteJid;
    if (!jid || jid === 'status@broadcast') continue;

    const text = getMessageText(message).trim();
    const caption = message.message?.imageMessage?.caption?.trim() ?? '';
    const isGroup = jid.endsWith('@g.us');
    if (isGroup) {
      if (!isGroupAllowed(jid)) continue;
      const hasAllowedGroupIds = (process.env.ALLOWED_GROUP_ID ?? '')
        .split(',')
        .some((id) => id.trim().length > 0);
      if (!hasAllowedGroupIds) {
        console.log(`[GRUP] ${jid} -> ${text || '[pesan tanpa teks]'}`);
      }
    }

    const senderJid = message.key.participant || jid;
    if (isBroadcastCommand(text)) {
      try {
        await handleBroadcastCommand(socket, jid, senderJid, text);
      } catch (error) {
        console.error('[BROADCAST] Gagal memproses command:', error);
      }
      continue;
    }

    if (isAnnouncementCommand(text)) {
      try {
        await handleAnnouncementCommand(socket, jid, senderJid, text);
      } catch (error) {
        console.error('[PENGUMUMAN] Gagal memproses perintah:', error);
      }
      continue;
    }

    try {
      const roleChangeHandled = await handleRoleChangeMessage(socket, message, jid, senderJid, text);
      if (roleChangeHandled) continue;
    } catch (error) {
      console.error('[ROLE] Gagal memproses perubahan role:', error);
    }

    const testScheduleMatch = text.match(/^!testjadwal\s+(hari_ini|besok)$/i);
    const manualTomorrowSchedule = /^\/jadwalbesok$/i.test(text);
    if (testScheduleMatch || manualTomorrowSchedule) {
      if (!isKepalaTokoJid(senderJid) || isCommandOnCooldown(jid, senderJid)) continue;
      const mode = manualTomorrowSchedule ? 'besok' : testScheduleMatch[1].toLowerCase();
      try {
        const sent = await sendJadwalTest(socket, mode);
        if (!sent) console.warn('[JADWAL] Tes gagal dikirim karena ALLOWED_GROUP_ID kosong.');
      } catch (error) {
        console.error('[JADWAL] Gagal menjalankan tes manual:', error);
      }
      continue;
    }

    const jadwalStart = /^\/(?:daftar|tukarjadwal|ubahrole|jadwal|jadwalbesok|absen)(?:\s|$)/i.test(text)
      || /^\/absen(?:\s|$)/i.test(caption);
    if (jadwalStart && isCommandOnCooldown(jid, senderJid)) continue;

    if (hasPendingAbsenceSession(jid, senderJid)) {
      try {
        await handlePendingAbsenceMessage(socket, jid, senderJid, text);
      } catch (error) {
        console.error('[ABSEN] Gagal memproses pilihan pengganti:', error);
      }
      continue;
    }

    try {
      const scheduleSwapHandled = await handleScheduleSwapMessage(socket, message, jid, senderJid, text);
      if (scheduleSwapHandled) continue;
    } catch (error) {
      console.error('[JADWAL] Gagal memproses tukar jadwal:', error);
    }

    const groupOnlyCommand = /^\/(?:stok|rusak|akhir)(?:\s|$)/i.test(text)
      || /^!(?:stok|sisa|rekap)(?:\s|$)/i.test(text)
      || /^\/absen(?:\s|$)/i.test(caption);
    if (!isGroup && groupOnlyCommand) {
      if (isCommandOnCooldown(jid, senderJid)) continue;
      await enqueueMessage(socket, jid, { text: 'Perintah ini hanya bisa dipakai di grup outlet.' }, senderJid);
      continue;
    }

    try {
      const jadwalHandled = await handleJadwalMessage(socket, message, jid, senderJid, text);
      if (jadwalHandled) continue;
    } catch (error) {
      console.error('[JADWAL] Gagal memproses pesan jadwal:', error);
    }

    const stockStart = /^\/(?:stok|rusak|akhir)(?:\s|$)/i.test(text);
    const stockCancel = /^(?:batal|\/batal)$/i.test(text);
    const hasSession = hasStockSession(jid, senderJid);

    if (stockStart && isCommandOnCooldown(jid, senderJid)) continue;
    if (stockStart || stockCancel || hasSession) {
      try {
        const handled = await handleStockFlow(socket, jid, senderJid, text);
        if (handled) continue;
      } catch (error) {
        console.error('[STOK] Gagal memproses sesi input:', error);
      }
    }

    if (!text.startsWith('!')) continue;
    if (isCommandOnCooldown(jid, senderJid)) continue;

    const command = text.split(/\s+/, 1)[0].toLowerCase();
    try {
      const handled = await handleBasicCommand(socket, jid, command, text, senderJid);
      if (!handled) console.log(`[PERINTAH] Tidak dikenal: ${command}`);
    } catch (error) {
      console.error('[PESAN] Gagal memproses perintah:', error);
    }
  }
}

async function connectToWhatsApp() {
  if (isConnecting) return;
  isConnecting = true;

  try {
    const { state, saveCreds } = await useMultiFileAuthState(authDirectory);
    const { version, isLatest } = await fetchLatestBaileysVersion();
    console.log(`[KONEKSI] Menggunakan WhatsApp Web ${version.join('.')}${isLatest ? ' (terbaru)' : ''}.`);

    const socket = makeWASocket({
      version,
      auth: state,
      logger,
      printQRInTerminal: false,
    });

    socket.ev.on('creds.update', saveCreds);
    socket.ev.on('messages.upsert', (event) => {
      void onMessages(socket, event);
    });
    socket.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
      let pairingPhone = process.env.PAIRING_PHONE?.replace(/\D/g, '') ?? '';
      if (pairingPhone.startsWith('0')) pairingPhone = `62${pairingPhone.slice(1)}`;

      if (qr && !socket.authState.creds.registered && pairingPhone) {
        if (!pairingRequested) {
          pairingRequested = true;
          try {
            await new Promise((resolve) => setTimeout(resolve, 1500));
            const code = await socket.requestPairingCode(pairingPhone);
            console.log(`[AUTH] PAIRING CODE: ${code}`);
          } catch (error) {
            pairingRequested = false;
            console.error('[AUTH] Gagal meminta pairing code:', error);
          }
        }
      } else if (qr && !socket.authState.creds.registered) {
        console.log('[QR] Pindai kode ini melalui WhatsApp di ponsel:');
        qrcode.generate(qr, { small: true });
      }

      if (connection === 'open') {
        isConnecting = false;
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
        if (rekapPollTimer) clearInterval(rekapPollTimer);
        rekapPollTimer = startRekapPolling(socket);
        if (jadwalReminderTimer) clearInterval(jadwalReminderTimer);
        jadwalReminderTimer = startJadwalReminder(socket);
        if (absenAlertTimer) clearInterval(absenAlertTimer);
        absenAlertTimer = startAbsenAlert(socket);
        console.log('[KONEKSI] Bot WhatsApp tersambung.');
      }

      if (connection === 'close') {
        isConnecting = false;
        if (rekapPollTimer) clearInterval(rekapPollTimer);
        rekapPollTimer = undefined;
        if (jadwalReminderTimer) clearInterval(jadwalReminderTimer);
        jadwalReminderTimer = undefined;
        if (absenAlertTimer) clearInterval(absenAlertTimer);
        absenAlertTimer = undefined;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        if (statusCode === DisconnectReason.loggedOut) {
          console.error('[KONEKSI] Sesi keluar. Hapus folder auth_info lalu jalankan ulang untuk memindai QR baru.');
          return;
        }

        console.warn('[KONEKSI] Terputus; mencoba tersambung kembali dalam 3 detik.');
        if (!reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = undefined;
            void connectToWhatsApp();
          }, 3000);
        }
      }
    });
  } catch (error) {
    isConnecting = false;
    console.error('[KONEKSI] Gagal memulai koneksi:', error);
    if (!reconnectTimer) {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined;
        void connectToWhatsApp();
      }, 5000);
    }
  }
}

void connectToWhatsApp();
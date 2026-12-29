import { randomInt } from 'node:crypto';
import { enqueueMessage, isKepalaTokoJid, isOwnerJid } from '../safety.js';
import { getJadwalCrew } from '../services/sheets.js';

let activeBroadcast;

function isBroadcastManager(senderJid) {
  return isKepalaTokoJid(senderJid) || isOwnerJid(senderJid);
}

function getCrewRows(response) {
  const data = response?.data ?? response;
  return Array.isArray(data?.crewList) ? data.crewList : [];
}

function shuffle(values) {
  const result = [...values];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const swapIndex = randomInt(index + 1);
    [result[index], result[swapIndex]] = [result[swapIndex], result[index]];
  }
  return result;
}

function getTargets(response) {
  const seen = new Set();
  return shuffle(getCrewRows(response).filter((crew) => {
    const jid = typeof crew.jid === 'string' ? crew.jid.trim() : '';
    if (!jid || seen.has(jid)) return false;
    seen.add(jid);
    return true;
  }));
}

function getCrewName(crew) {
  return String(crew.nama ?? crew.name ?? crew.crewName ?? 'Crew').trim() || 'Crew';
}

function waitForNextTarget(broadcast) {
  return new Promise((resolve) => {
    const delay = randomInt(30_000, 75_001);
    const finish = () => {
      if (broadcast.delayTimer) clearTimeout(broadcast.delayTimer);
      broadcast.delayTimer = undefined;
      broadcast.finishDelay = undefined;
      resolve();
    };
    broadcast.finishDelay = finish;
    broadcast.delayTimer = setTimeout(finish, delay);
    broadcast.delayTimer.unref?.();
  });
}

function formatDuration(milliseconds) {
  const minutes = Math.max(1, Math.ceil(milliseconds / 60_000));
  return `sekitar ${minutes} menit`;
}

function estimateDuration(targetCount) {
  const expectedSendTimeMs = 8_000;
  const expectedPauseMs = 52_500;
  return targetCount * expectedSendTimeMs + Math.max(0, targetCount - 1) * expectedPauseMs;
}

async function finishBroadcast(broadcast) {
  if (activeBroadcast === broadcast) activeBroadcast = undefined;
  const stopped = broadcast.stopRequested ? ' (dihentikan sesuai permintaan)' : '';
  try {
    await enqueueMessage(
      broadcast.socket,
      broadcast.requesterJid,
      { text: `Broadcast selesai${stopped}. Terkirim: ${broadcast.sent}; gagal: ${broadcast.failed}.` },
      broadcast.requesterJid,
    );
  } catch (error) {
    console.error('[BROADCAST] Gagal mengirim laporan akhir:', error);
  }
}

async function runBroadcast(broadcast) {
  for (let index = 0; index < broadcast.targets.length; index += 1) {
    if (broadcast.stopRequested) break;

    const crew = broadcast.targets[index];
    const targetJid = crew.jid.trim();
    const text = `Halo ${getCrewName(crew)},\n\n${broadcast.message}`;
    try {
      await enqueueMessage(
        broadcast.socket,
        targetJid,
        { text },
        broadcast.requesterJid,
      );
      broadcast.sent += 1;
    } catch (error) {
      broadcast.failed += 1;
      console.error(`[BROADCAST] Gagal mengirim pesan ke ${targetJid}:`, error);
    }

    if (!broadcast.stopRequested && index < broadcast.targets.length - 1) {
      await waitForNextTarget(broadcast);
    }
  }

  await finishBroadcast(broadcast);
}

/** Mulai broadcast DM berurutan hanya untuk Owner atau Kepala Toko. */
export async function handleBroadcastCommand(socket, jid, senderJid, text) {
  if (jid.endsWith('@g.us') || !isBroadcastManager(senderJid)) return false;

  const trimmed = text.trim();
  if (/^\/stopbroadcast(?:\s|$)/i.test(trimmed)) {
    await stopBroadcast(socket, jid, senderJid);
    return true;
  }

  const match = trimmed.match(/^\/broadcast(?:\s+([\s\S]*))?$/i);
  if (!match) return false;
  if (activeBroadcast) {
    await enqueueMessage(socket, jid, { text: 'Broadcast lain sedang berjalan. Tunggu hingga selesai atau gunakan /stopbroadcast.' }, senderJid);
    return true;
  }

  const message = (match[1] ?? '').trim();
  if (!message) {
    await enqueueMessage(socket, jid, { text: 'Format: /broadcast <pesan>\nContoh: /broadcast Mohon cek jadwal terbaru hari ini.' }, senderJid);
    return true;
  }

  let broadcast;
  try {
    broadcast = {
      socket,
      requesterJid: senderJid,
      message,
      targets: [],
      sent: 0,
      failed: 0,
      stopRequested: false,
      delayTimer: undefined,
      finishDelay: undefined,
    };
    activeBroadcast = broadcast;

    const response = await getJadwalCrew(senderJid, 'this');
    const targets = getTargets(response);
    if (targets.length === 0) {
      if (activeBroadcast === broadcast) activeBroadcast = undefined;
      await enqueueMessage(socket, jid, { text: 'Tidak ada crew dengan JID terdaftar untuk menerima broadcast.' }, senderJid);
      return true;
    }
    broadcast.targets = targets;

    if (broadcast.stopRequested) {
      await finishBroadcast(broadcast);
      return true;
    }

    const estimated = formatDuration(estimateDuration(targets.length));
    try {
      await enqueueMessage(
        socket,
        senderJid,
        { text: `Broadcast dimulai untuk ${targets.length} crew. Estimasi durasi: ${estimated}. Gunakan /stopbroadcast untuk menghentikan setelah pesan saat ini selesai.` },
        senderJid,
      );
    } catch (error) {
      console.error('[BROADCAST] Gagal mengirim laporan awal:', error);
    }

    void runBroadcast(broadcast).catch(async (error) => {
      console.error('[BROADCAST] Proses gagal:', error);
      broadcast.failed += 1;
      await finishBroadcast(broadcast);
    });
    return true;
  } catch (error) {
    console.error('[BROADCAST] Gagal mengambil daftar crew:', error);
    if (activeBroadcast === broadcast) activeBroadcast = undefined;
    await enqueueMessage(socket, jid, { text: 'Daftar crew belum bisa diambil. Broadcast tidak dimulai; coba lagi nanti.' }, senderJid);
    return true;
  }
}

/** Minta broadcast berhenti setelah pesan yang sedang diproses selesai. */
export async function stopBroadcast(socket, jid, senderJid) {
  if (jid.endsWith('@g.us') || !isBroadcastManager(senderJid)) return false;
  if (!activeBroadcast) {
    await enqueueMessage(socket, jid, { text: 'Tidak ada broadcast yang sedang berjalan.' }, senderJid);
    return true;
  }

  const broadcast = activeBroadcast;
  broadcast.stopRequested = true;
  broadcast.finishDelay?.();
  await enqueueMessage(
    socket,
    jid,
    { text: `Permintaan berhenti diterima. Pesan yang sedang berjalan akan diselesaikan; saat ini terkirim ${broadcast.sent}, gagal ${broadcast.failed}.` },
    senderJid,
  );
  return true;
}

export function isBroadcastCommand(text) {
  return /^\/(?:broadcast|stopbroadcast)(?:\s|$)/i.test(text.trim());
}

import { enqueueMessage, getAllowedGroupIds, isKepalaTokoJid } from '../safety.js';
import { getJadwalHarian } from '../services/sheets.js';

const announcementPattern = /^\/(?:umumtag|umum)(?:\s|$)/i;

function getScheduleCrews(response) {
  const data = response?.data ?? response;
  const crews = [...(Array.isArray(data?.siang) ? data.siang : []), ...(Array.isArray(data?.malam) ? data.malam : [])];
  const seenJids = new Set();
  return crews.filter((crew) => {
    const jid = typeof crew.jid === 'string' ? crew.jid.trim() : '';
    if (!jid || seenJids.has(jid)) return false;
    seenJids.add(jid);
    return true;
  });
}

function getMentionTag(jid) {
  return `@${jid.split('@')[0].split(':')[0]}`;
}

function formatAnnouncement(message, crews = []) {
  const lines = ['*PENGUMUMAN OUTLET*', '', message];
  const mentions = [];

  if (crews.length > 0) {
    lines.push('', '*Crew bertugas hari ini:*');
    for (const crew of crews) {
      const jid = crew.jid.trim();
      const name = crew.nama ?? crew.name ?? 'Crew';
      lines.push(`- ${name} ${getMentionTag(jid)}`);
      mentions.push(jid);
    }
  }

  return { text: lines.join('\n'), mentions };
}

async function sendToAllowedGroups(socket, content, senderJid) {
  const groups = getAllowedGroupIds();
  if (groups.length === 0) return false;

  for (const groupJid of groups) {
    await enqueueMessage(socket, groupJid, content, senderJid);
  }
  return true;
}

/** Menangani /umum dan /umumtag hanya pada DM dari kepala toko. */
export async function handleAnnouncementCommand(socket, jid, senderJid, text) {
  if (jid.endsWith('@g.us') || !isKepalaTokoJid(senderJid)) return;

  const match = text.trim().match(/^\/(umumtag|umum)(?:\s+([\s\S]*))?$/i);
  if (!match) return;

  const tagged = match[1].toLowerCase() === 'umumtag';
  const message = (match[2] ?? '').trim();
  if (!message) {
    await enqueueMessage(
      socket,
      jid,
      { text: `Format: /${tagged ? 'umumtag' : 'umum'} <pesan>\nContoh: /${tagged ? 'umumtag' : 'umum'} Mohon cek pengumuman terbaru.` },
      senderJid,
    );
    return;
  }

  try {
    const crews = tagged ? getScheduleCrews(await getJadwalHarian('hari_ini')) : [];
    const content = formatAnnouncement(message, crews);
    const sent = await sendToAllowedGroups(socket, content, senderJid);
    if (!sent) {
      await enqueueMessage(socket, jid, { text: 'Pengumuman tidak terkirim: ALLOWED_GROUP_ID belum diatur.' }, senderJid);
      return;
    }

    await enqueueMessage(socket, jid, { text: 'Pengumuman berhasil dikirim ke grup outlet.' }, senderJid);
  } catch (error) {
    console.error('[PENGUMUMAN] Gagal mengirim pengumuman:', error);
    await enqueueMessage(socket, jid, { text: 'Pengumuman belum berhasil dikirim. Coba lagi nanti.' }, senderJid);
  }
}

export function isAnnouncementCommand(text) {
  return announcementPattern.test(text.trim());
}
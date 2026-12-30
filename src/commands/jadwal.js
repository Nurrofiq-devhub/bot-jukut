import { downloadMediaMessage } from '@whiskeysockets/baileys';
import { enqueueMessage, getAllowedGroupIds, isGroupAllowed } from '../safety.js';
import {
  catatAbsen,
  getJadwalCrew,
  getJadwalMingguan,
  registerCrew,
  tukarJadwal,
} from '../services/sheets.js';

const sessionLifetimeMs = 5 * 60 * 1000;
const requestLifetimeMs = 30 * 60 * 1000;
const sessions = new Map();
const pendingRequests = new Map();
const pendingAbsenceSessions = new Map();

function sendText(socket, jid, text, extra = {}, senderJid = jid) {
  return enqueueMessage(socket, jid, { text, ...extra }, senderJid);
}

function getBotPhoneNumber(socket) {
  const botId = String(socket.user?.id ?? '').replace(/:\d+@s\.whatsapp\.net$/, '');
  return botId.replace(/\D/g, '');
}

function createBotContactMessage(phoneNumber) {
  const formattedPhone = `+${phoneNumber}`;
  const vcard = [
    'BEGIN:VCARD',
    'VERSION:3.0',
    'FN:Bot Outlet Ayam Jukut',
    `TEL;type=CELL;type=VOICE;waid=${phoneNumber}:${formattedPhone}`,
    'END:VCARD',
  ].join('\n');

  return {
    contacts: {
      displayName: 'Bot Outlet Ayam Jukut',
      contacts: [{ vcard }],
    },
  };
}

function absenceSessionKey(jid, senderJid) {
  return `${jid}:${senderJid}`;
}

function clearPendingAbsenceSession(key) {
  const session = pendingAbsenceSessions.get(key);
  if (!session) return;
  if (session.timer) clearTimeout(session.timer);
  session.imageBase64 = '';
  session.caption = '';
  session.candidates.length = 0;
  pendingAbsenceSessions.delete(key);
}

function storePendingAbsenceSession(key, session) {
  clearPendingAbsenceSession(key);
  session.timer = setTimeout(() => {
    if (pendingAbsenceSessions.get(key) === session) clearPendingAbsenceSession(key);
  }, sessionLifetimeMs);
  session.timer.unref?.();
  pendingAbsenceSessions.set(key, session);
}

function getAbsenceCandidates(result) {
  const data = result?.data ?? result;
  return Array.isArray(data.candidates) ? data.candidates : [];
}

function getAttendanceData(result) {
  return result?.data?.absen
    ?? result?.data?.attendance
    ?? result?.data
    ?? result?.absen
    ?? result?.attendance
    ?? result;
}

function formatReplacementMenu(namaCrew, candidates) {
  const lines = [`${namaCrew} tidak terdaftar pada shift hari ini.`, 'Crew yang bertugas hari ini:'];
  candidates.forEach((candidate, index) => {
    const nama = candidate.nama ?? candidate.name ?? 'Crew';
    const shift = String(candidate.shift ?? '-').toUpperCase();
    const role = candidate.role ?? candidate.posisi ?? '-';
    lines.push(`${index + 1}. ${nama} — ${shift} (${role})`);
  });
  lines.push('', 'Balas dengan angka pilihan untuk menggantikan crew tersebut. Jadwal hari ini otomatis diganti ke nama kamu.');
  lines.push('Jika salah absen atau salah lihat jadwal, ketik 0 atau batal.');
  return lines.join('\n');
}

function formatReplacementAttendance(result, session, selected, senderJid) {
  const data = getAttendanceData(result);
  const namaCrew = data.namaCrew ?? data.nama ?? session.namaCrew;
  const shift = data.shift ?? selected.shift ?? '-';
  const role = data.role ?? selected.role ?? '-';
  const mention = senderJid ? ` @${senderJid.split('@')[0].split(':')[0]}` : '';
  const lines = [
    'Absen diterima',
    `Nama: ${namaCrew}${mention}`,
    `Menggantikan: ${selected.nama ?? selected.name ?? '-'}`,
    `Shift: ${shift} | Role: ${role}`,
    `Jam datang: ${data.jamDatang ?? session.waktuAbsen}`,
    `Jam masuk: ${data.jamMasuk ?? '-'}`,
  ];

  if (data.status === 'TERLAMBAT') {
    lines.push(`Terlambat: ${data.telatAktual ?? 0} mnt (dihitung ${data.telatDihitung ?? 0} mnt)`);
  } else if (data.status === 'TEPAT WAKTU') {
    lines.push('Status: Tepat waktu');
  }
  lines.push('Jadwal di Jadwal Setelah Edit sudah diperbarui.');
  if (data.linkFoto) lines.push(`Foto: ${data.linkFoto}`);
  return lines.join('\n');
}

/** Memproses pilihan pengganti sebelum command lain di chat. */
export async function handlePendingAbsenceMessage(socket, jid, senderJid, text) {
  const key = absenceSessionKey(jid, senderJid);
  const session = pendingAbsenceSessions.get(key);
  if (!session) return false;

  const choice = text.trim();
  if (/^(?:0|batal)$/i.test(choice)) {
    clearPendingAbsenceSession(key);
    await sendText(socket, jid, 'Absen dibatalkan. Tidak ada data atau jadwal yang diubah.', {}, senderJid);
    return true;
  }

  let selected;
  if (/^\d+$/.test(choice)) {
    const index = Number(choice);
    if (index >= 1 && index <= session.candidates.length) selected = session.candidates[index - 1];
  } else {
    selected = session.candidates.find((candidate) => (candidate.nama ?? candidate.name) === choice);
  }

  if (!selected) {
    await sendText(socket, jid, 'Pilihan tidak ditemukan. Balas dengan angka dalam daftar, atau ketik batal.', {}, senderJid);
    return true;
  }

  try {
    const result = await catatAbsen(
      senderJid,
      session.caption.replace(/^\/absen\s*/i, '').trim(),
      session.imageBase64,
      session.mimeType,
      {
        senderJid,
        nama: session.namaCrew,
        waktuAbsen: session.waktuAbsen,
        override: {
          replaceForName: selected.nama,
          shift: selected.shift,
          kodeRole: selected.kodeRole,
          tanggal: session.tanggal,
          jam: session.jam,
        },
      },
    );

    if (result?.success === false || result?.ok === false) {
      throw new Error(result.error ?? 'Apps Script menolak absensi pengganti.');
    }
    if (result?.needsReplacement || result?.data?.needsReplacement) {
      throw new Error('Apps Script masih meminta pilihan pengganti setelah pilihan diproses.');
    }

    const confirmation = formatReplacementAttendance(result, session, selected, senderJid);
    clearPendingAbsenceSession(key);
    await sendText(socket, jid, confirmation, { mentions: [senderJid] }, senderJid);
  } catch (error) {
    console.error('[ABSEN] Gagal memproses penggantian jadwal:', error);
    clearPendingAbsenceSession(key);
    await sendText(socket, jid, 'Absen pengganti belum berhasil diproses. Hubungi admin sebelum mencoba lagi.', {}, senderJid);
  }

  return true;
}

/** Memeriksa apakah pengirim memiliki sesi absen pengganti aktif pada chat ini. */
export function hasPendingAbsenceSession(jid, senderJid) {
  return pendingAbsenceSessions.has(absenceSessionKey(jid, senderJid));
}

function clearSession(senderJid) {
  const session = sessions.get(senderJid);
  if (session?.timer) clearTimeout(session.timer);
  sessions.delete(senderJid);
}

function refreshSession(senderJid, session) {
  if (session.timer) clearTimeout(session.timer);
  session.timer = setTimeout(() => {
    if (sessions.get(senderJid) === session) sessions.delete(senderJid);
  }, sessionLifetimeMs);
  session.timer.unref?.();
}

function getSession(senderJid) {
  return sessions.get(senderJid);
}

function getPhoneFromJid(jid, message) {
  const candidates = [jid, message.key?.participantAlt, message.key?.remoteJidAlt];
  const phoneJid = candidates.find((candidate) => typeof candidate === 'string' && candidate.endsWith('@s.whatsapp.net'));
  if (!phoneJid) return '';
  return phoneJid.split('@')[0].split(':')[0].replace(/\D/g, '');
}

function getJakartaTime() {
  return new Intl.DateTimeFormat('id-ID', {
    timeZone: 'Asia/Jakarta',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date());
}

function formatAttendance(result, senderJid) {
  const data = result?.absen ?? result?.attendance ?? result;
  const mention = senderJid ? ` @${senderJid.split('@')[0].split(':')[0]}` : '';
  const lines = [
    'Absen diterima',
    `Nama: ${data.nama ?? '-'}${mention}`,
    `Role: ${data.role ?? '-'} | Shift: ${data.shift ?? '-'}`,
    `Jam datang: ${data.jamDatang ?? getJakartaTime()}`,
    `Jam masuk: ${data.jamMasuk ?? '-'}`,
  ];

  if (data.status === 'TERLAMBAT') {
    lines.push(`Terlambat: ${data.telatAktual ?? 0} mnt (dihitung ${data.telatDihitung ?? 0} mnt)`);
  } else if (data.status === 'TEPAT WAKTU') {
    lines.push('Status: Tepat waktu');
  }
  if (data.linkFoto) lines.push(`Foto: ${data.linkFoto}`);
  return lines.join('\n');
}

function getScheduleRows(response) {
  const data = response?.data ?? response;
  for (const candidate of [data?.shifts, data?.jadwalSaya, data?.myShifts, data?.jadwal, data?.items, data?.schedule]) {
    if (Array.isArray(candidate)) return candidate;
  }
  return [];
}

function getCrewRows(response) {
  const data = response?.data ?? response;
  return Array.isArray(data?.crewList) ? data.crewList : [];
}

function getWeeklyDays(response) {
  const data = response?.data ?? response;
  for (const candidate of [data?.days, data?.hari, data?.jadwal, data?.items]) {
    if (Array.isArray(candidate)) return candidate;
  }
  return [];
}

function normalizeClock(value) {
  return String(value ?? '').replace(/:/g, '.');
}

function getScheduleRange(row, shiftName) {
  const role = String(row.role ?? row.posisi ?? row.jabatan ?? '').trim().toUpperCase();
  if (['FC', 'FP', 'FK', 'FW'].includes(role)) return '09.00–18.00';
  if (['PC2', 'PP2', 'K2'].includes(role)) return '18.00–CLOSE';

  const start = row.jamMulai ?? row.jamMasuk ?? row.startTime;
  const end = row.jamSelesai ?? row.jamKeluar ?? row.endTime;
  const provided = row.jamRentang ?? row.jam ?? row.waktu ?? row.timeRange
    ?? (start && end ? `${start}–${end}` : undefined);
  if (provided) return normalizeClock(provided);
  return shiftName === 'SIANG' ? '09.00–16.00' : '16.00–23.00';
}

function getShiftAssignments(day, shiftName) {
  const data = day[shiftName.toLowerCase()] ?? day[shiftName] ?? day[`${shiftName.toLowerCase()}Crew`];
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object') return [data];

  const shifts = Array.isArray(day.shifts) ? day.shifts : Array.isArray(day.shift) ? day.shift : [];
  return shifts.filter((row) => String(row.shift ?? row.namaShift ?? row.jadwal ?? '').toUpperCase().includes(shiftName));
}

function formatWeeklySchedule(response, tabMode) {
  const data = response?.data ?? response;
  const days = getWeeklyDays(response);
  const period = data.periode ?? data.tabName ?? data.sheetName ?? (tabMode === 'next' ? 'Minggu Depan' : 'Minggu Ini');
  const lines = ['*JADWAL SHIFT TAMSIS*', `*${period}*`, '', '━━━━━━━━━━━━━━'];

  for (const day of days) {
    lines.push('', `- ${day.hari ?? day.day ?? '-'}, ${day.tanggal ?? day.dateLabel ?? day.date ?? '-'}`, '', '*SIANG*');
    for (const assignment of getShiftAssignments(day, 'SIANG')) {
      const role = assignment.role ?? assignment.posisi ?? assignment.jabatan ?? '-';
      const nama = assignment.nama ?? assignment.name ?? assignment.crewName ?? '-';
      lines.push(`${getScheduleRange(assignment, 'SIANG')} — ${role}: *${nama}*`);
    }

    lines.push('', '*MALAM*');
    for (const assignment of getShiftAssignments(day, 'MALAM')) {
      const role = assignment.role ?? assignment.posisi ?? assignment.jabatan ?? '-';
      const nama = assignment.nama ?? assignment.name ?? assignment.crewName ?? '-';
      lines.push(`${getScheduleRange(assignment, 'MALAM')} — ${role}: *${nama}*`);
    }
  }

  lines.push('', '━━━━━━━━━━━━━━');
  return lines.join('\n');
}

function formatCrewSchedule(response, tabMode) {
  const data = response?.data ?? response;
  const shifts = getScheduleRows(response);
  const period = data.periode ?? data.tabName ?? data.sheetName ?? (tabMode === 'next' ? 'Minggu Depan' : 'Minggu Ini');
  if (shifts.length === 0) return `Jadwal kamu untuk ${period} belum tersedia.`;

  return [
    `Jadwal kamu — ${period}`,
    ...shifts.map((row) => {
      const day = row.hari ?? row.day ?? '-';
      const date = row.tanggal ?? row.dateLabel ?? row.date ?? '-';
      const shift = row.shift ?? row.namaShift ?? row.jadwal ?? '-';
      const role = row.role ?? row.posisi ?? row.jabatan ?? '-';
      const range = getScheduleRange(row, String(shift).toUpperCase().includes('SIANG') ? 'SIANG' : 'MALAM');
      return `- ${day}, ${date} — Shift ${shift} (${role}), ${range}`;
    }),
  ].join('\n');
}

function formatShift(row, index) {
  const shift = row.shift ?? row.namaShift ?? row.jadwal ?? '-';
  const role = row.role ?? row.posisi ?? '-';
  const hari = row.hari ?? row.day ?? '-';
  const tanggal = row.tanggal ?? row.dateLabel ?? row.date ?? '-';
  return `${index + 1}. ${hari} ${tanggal} — Shift ${shift} (${role})`;
}

function getShiftPayload(row, fromName, toName) {
  return {
    tabName: row.tabName ?? row.sheetName ?? row.tab ?? '',
    col: row.col ?? row.column ?? row.kolom ?? '',
    hari: row.hari ?? row.day ?? '',
    tanggal: row.tanggal ?? row.dateLabel ?? row.date ?? '',
    shift: row.shift ?? row.namaShift ?? row.jadwal ?? '',
    fromName,
    toName,
  };
}

function deletePendingRequest(targetJid) {
  const request = pendingRequests.get(targetJid);
  if (request?.timer) clearTimeout(request.timer);
  pendingRequests.delete(targetJid);
}

async function handleScheduleSwap(socket, jid, senderJid, text) {
  const normalized = text.trim();
  const session = getSession(senderJid);
  const isStart = /^\/tukarjadwal(?:\s+(depan))?\s*$/i.exec(normalized);
  const isCancel = /^(?:batal|\/batal)$/i.test(normalized);

  if (isStart) {
    if (jid.endsWith('@g.us')) {
      await sendText(socket, jid, 'Perintah /tukarjadwal hanya bisa digunakan melalui chat pribadi ke bot.', {}, senderJid);
      return true;
    }

    clearSession(senderJid);
    const tabMode = isStart[1] ? 'next' : 'this';
    try {
      const response = await getJadwalCrew(senderJid, tabMode);
      const data = response?.data ?? response;
      const shifts = getScheduleRows(response);
      const crewList = getCrewRows(response);
      if (shifts.length === 0) {
        await sendText(socket, jid, 'Jadwal kamu belum ditemukan untuk periode tersebut.', {}, senderJid);
        return true;
      }

      const newSession = {
        step: 'PILIH_SHIFT',
        senderJid,
        fromName: data.nama ?? data.crew?.nama ?? data.crewName ?? '',
        shifts,
        crewList,
      };
      sessions.set(senderJid, newSession);
      refreshSession(senderJid, newSession);
      const period = tabMode === 'next' ? 'periode berikutnya' : 'periode ini';
      const lines = [`Pilih jadwal ${period} yang ingin ditukar:`, ...shifts.map(formatShift), '', 'Balas nomor pilihan atau ketik batal.'];
      await sendText(socket, jid, lines.join('\n'), {}, senderJid);
    } catch (error) {
      console.error('[JADWAL] Gagal mengambil jadwal crew:', error);
      await sendText(socket, jid, 'Jadwal belum bisa diambil. Coba lagi nanti.', {}, senderJid);
    }
    return true;
  }

  if (jid.endsWith('@g.us')) return false;

  if (isCancel && session) {
    clearSession(senderJid);
    await sendText(socket, jid, 'Permintaan tukar jadwal dibatalkan.', {}, senderJid);
    return true;
  }

  const pendingRequest = pendingRequests.get(senderJid);
  if (pendingRequest && /^(YA|TIDAK)$/i.test(normalized)) {
    const answer = normalized.toUpperCase();
    deletePendingRequest(senderJid);
    if (answer === 'TIDAK') {
      await sendText(socket, senderJid, 'Permintaan tukar jadwal ditolak.', {}, senderJid);
      await sendText(socket, pendingRequest.fromJid, `${pendingRequest.toName} menolak permintaan tukar jadwal.`, {}, pendingRequest.fromJid);
      return true;
    }

    try {
      await tukarJadwal(pendingRequest.payload);
      const confirmation = `Tukar jadwal disetujui.\n${pendingRequest.fromName} dan ${pendingRequest.toName}: ${pendingRequest.payload.hari} ${pendingRequest.payload.tanggal} — Shift ${pendingRequest.payload.shift} (${pendingRequest.role}).`;
      await sendText(socket, senderJid, confirmation, {}, senderJid);
      await sendText(socket, pendingRequest.fromJid, confirmation, {}, pendingRequest.fromJid);
      const groupMessage = `Tukar jadwal disetujui: ${pendingRequest.fromName} ↔ ${pendingRequest.toName}, ${pendingRequest.payload.hari} ${pendingRequest.payload.tanggal} — Shift ${pendingRequest.payload.shift} (${pendingRequest.role}).`;
      for (const groupJid of getAllowedGroupIds()) {
        await sendText(socket, groupJid, groupMessage);
      }
    } catch (error) {
      console.error('[JADWAL] Gagal menyimpan tukar jadwal:', error);
      await sendText(socket, senderJid, 'Persetujuan diterima, tetapi jadwal belum berhasil diperbarui. Hubungi admin.', {}, senderJid);
      await sendText(socket, pendingRequest.fromJid, 'Crew menyetujui, tetapi jadwal belum berhasil diperbarui. Hubungi admin.', {}, pendingRequest.fromJid);
    }
    return true;
  }

  if (!session) return false;
  refreshSession(senderJid, session);

  const choice = Number.parseInt(normalized, 10);
  if (!Number.isInteger(choice) || choice < 1) {
    await sendText(socket, jid, 'Balas dengan nomor pilihan yang tertera atau ketik batal.', {}, senderJid);
    return true;
  }

  if (session.step === 'PILIH_SHIFT') {
    const selectedShift = session.shifts[choice - 1];
    if (!selectedShift) {
      await sendText(socket, jid, 'Nomor jadwal tidak ditemukan. Pilih nomor yang ada di daftar.', {}, senderJid);
      return true;
    }
    if (session.crewList.length === 0) {
      clearSession(senderJid);
      await sendText(socket, jid, 'Daftar crew pengganti belum tersedia.', {}, senderJid);
      return true;
    }

    session.selectedShift = selectedShift;
    session.step = 'PILIH_CREW';
    const crewLines = session.crewList.map((crew, index) => `${index + 1}. ${crew.nama ?? crew.name ?? 'Crew'}${crew.role ? ` (${crew.role})` : ''}`);
    await sendText(socket, jid, ['Pilih crew pengganti:', ...crewLines, '', 'Balas nomor crew atau ketik batal.'].join('\n'), {}, senderJid);
    return true;
  }

  if (session.step === 'PILIH_CREW') {
    const targetCrew = session.crewList[choice - 1];
    if (!targetCrew) {
      await sendText(socket, jid, 'Nomor crew tidak ditemukan. Pilih nomor yang ada di daftar.', {}, senderJid);
      return true;
    }
    if (!targetCrew.jid) {
      await sendText(socket, jid, 'JID crew pengganti belum tersedia. Hubungi admin.', {}, senderJid);
      return true;
    }
    if (pendingRequests.has(targetCrew.jid)) {
      await sendText(socket, jid, 'Crew tersebut sedang memiliki permintaan tukar jadwal lain.', {}, senderJid);
      return true;
    }

    const fromName = session.fromName || 'Crew';
    const toName = targetCrew.nama ?? targetCrew.name ?? 'Crew';
    const payload = getShiftPayload(session.selectedShift, fromName, toName);
    const pending = {
      fromJid: senderJid,
      fromName,
      toName,
      role: session.selectedShift.role ?? session.selectedShift.posisi ?? '-',
      payload,
    };
    pending.timer = setTimeout(() => {
      if (pendingRequests.get(targetCrew.jid) === pending) pendingRequests.delete(targetCrew.jid);
    }, requestLifetimeMs);
    pending.timer.unref?.();
    pendingRequests.set(targetCrew.jid, pending);
    clearSession(senderJid);

    const requestText = `${fromName} meminta tukar jadwal:\n${payload.hari} ${payload.tanggal} — Shift ${payload.shift} (${pending.role})\n\nBalas YA untuk setuju atau TIDAK untuk menolak.`;
    try {
      await sendText(socket, targetCrew.jid, requestText, {}, targetCrew.jid);
      await sendText(socket, jid, `Permintaan sudah dikirim ke ${toName}. Menunggu jawaban maksimal 30 menit.`, {}, senderJid);
    } catch (error) {
      deletePendingRequest(targetCrew.jid);
      console.error('[JADWAL] Gagal mengirim permintaan tukar jadwal:', error);
      await sendText(socket, jid, 'Permintaan belum bisa dikirim ke crew pengganti.', {}, senderJid);
    }
    return true;
  }

  return false;
}

function formatAbsenceError(error) {
  console.error('[ABSEN] Gagal mencatat absensi:', error);
  const message = String(error?.message ?? '').trim();
  if (/kamu sudah absen untuk shift\s+.+hari ini/i.test(message)) {
    return message;
  }
  if (/nomor wa kamu belum terdaftar/i.test(message)) {
    return 'Nomor WhatsApp kamu belum terdaftar. Daftar lewat chat pribadi dengan /daftar Nama sesuai data karyawan, lalu coba absen lagi.';
  }
  return 'Absensi belum bisa dicatat. Periksa koneksi atau hubungi admin.';
}

function formatRegistrationError(error) {
  const message = error?.message ?? '';
  console.error('[CREW] Gagal mendaftarkan crew:', error);

  const existingName = message.match(/sudah terdaftar sebagai\s+(.+?)\./i)?.[1];
  if (existingName) {
    return `Nomor WhatsApp ini sudah terdaftar sebagai ${existingName}. Hubungi admin untuk memperbaiki data karyawan.`;
  }
  if (/nama .* tidak ditemukan di data karyawan/i.test(message)) {
    return `Nama "${message.match(/Nama "(.+?)"/)?.[1] ?? 'tersebut'}" tidak ditemukan di data karyawan. Gunakan nama yang persis seperti di jadwal, atau minta admin memperbarui data.`;
  }
  return 'Pendaftaran belum berhasil. Periksa koneksi atau hubungi admin.';
}

/** Memproses pendaftaran crew, absensi foto, dan alur tukar jadwal. */
export async function handleJadwalMessage(socket, message, jid, senderJid, text) {
  const isGroup = jid.endsWith('@g.us');
  const caption = message.message?.imageMessage?.caption?.trim() ?? '';

  const weeklyMatch = text.match(/^\/jadwal(?:\s+(depan))?\s*$/i);
  if (weeklyMatch) {
    const tabMode = weeklyMatch[1] ? 'next' : 'this';
    try {
      if (isGroup) {
        if (!isGroupAllowed(jid)) return true;
        const response = await getJadwalMingguan(tabMode);
        await sendText(socket, jid, formatWeeklySchedule(response, tabMode), {}, senderJid);
      } else {
        const response = await getJadwalCrew(senderJid, tabMode);
        await sendText(socket, jid, formatCrewSchedule(response, tabMode), {}, senderJid);
      }
    } catch (error) {
      console.error('[JADWAL] Gagal mengambil jadwal:', error);
      await sendText(socket, jid, 'Jadwal belum bisa diambil. Coba lagi nanti.', {}, senderJid);
    }
    return true;
  }

  if (/^\/daftar(?:\s|$)/i.test(text)) {
    if (isGroup) {
      await sendText(socket, jid, 'Silakan kirim /daftar lewat chat pribadi ke bot.', {}, senderJid);
      return true;
    }
    const nama = text.replace(/^\/daftar\s*/i, '').trim().replace(/^\[(.*)\]$/, '$1').trim();
    if (!nama) {
      await sendText(socket, jid, 'Format: /daftar Nama Sesuai yang tertera di Jadwal', {}, senderJid);
      return true;
    }
    try {
      await registerCrew(nama, senderJid, getPhoneFromJid(senderJid, message));
      await sendText(
        socket,
        jid,
        `Pendaftaran diterima. Nama: ${nama}.\nJangan lupa simpan nomor ini di kontak HP kamu ya (misal: *Bot Outlet Ayam Jukut*) supaya info jadwal & tukar shift tetap lancar.`,
        {},
        senderJid,
      );

      const botPhoneNumber = getBotPhoneNumber(socket);
      if (botPhoneNumber) {
        try {
          await enqueueMessage(socket, jid, createBotContactMessage(botPhoneNumber), senderJid);
        } catch (error) {
          console.error('[CREW] Gagal mengirim kartu kontak bot:', error);
        }
      } else {
        console.warn('[CREW] JID nomor bot tidak tersedia; kartu kontak tidak dikirim.');
      }
    } catch (error) {
      await sendText(socket, jid, formatRegistrationError(error), {}, senderJid);
    }
    return true;
  }

  if (/^\/absen(?:\s|$)/i.test(caption)) {
    if (!isGroup) {
      await sendText(socket, jid, 'Absen foto hanya bisa dikirim ke grup outlet.', {}, senderJid);
      return true;
    }
    if (!isGroupAllowed(jid)) return true;
    const keterangan = caption.replace(/^\/absen\s*/i, '').trim();
    const waktuAbsen = message.messageTimestamp
      ? new Date(Number(message.messageTimestamp) * 1000).toISOString()
      : new Date().toISOString();
    try {
      const imageBuffer = await downloadMediaMessage(message, 'buffer', {});
      const imageBase64 = imageBuffer.toString('base64');
      const mimeType = message.message.imageMessage.mimetype ?? 'image/jpeg';
      const result = await catatAbsen(senderJid, keterangan, imageBase64, mimeType, {
        senderJid,
        nama: message.pushName ?? '',
        waktuAbsen,
      });
      if (result?.success === false || result?.ok === false) {
        throw new Error(result.error ?? 'Apps Script menolak absensi.');
      }

      if (result?.needsReplacement || result?.data?.needsReplacement) {
        const data = getAttendanceData(result);
        const candidates = getAbsenceCandidates(result);
        if (candidates.length === 0) {
          await sendText(socket, jid, 'Jadwal crew pengganti belum tersedia. Absen belum dicatat; hubungi admin.', {}, senderJid);
          return true;
        }
        const key = absenceSessionKey(jid, senderJid);
        const attendanceDate = new Date(waktuAbsen);
        const session = {
          namaCrew: data.namaCrew ?? data.nama ?? message.pushName ?? 'Crew',
          tanggal: data.tanggal ?? new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Asia/Jakarta',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
          }).format(attendanceDate),
          jam: data.jam ?? data.jamDatang ?? new Intl.DateTimeFormat('en-GB', {
            timeZone: 'Asia/Jakarta',
            hour: '2-digit',
            minute: '2-digit',
            hourCycle: 'h23',
          }).format(attendanceDate),
          imageBase64,
          mimeType,
          caption,
          waktuAbsen,
          candidates,
          timer: undefined,
        };
        storePendingAbsenceSession(key, session);
        await sendText(socket, jid, formatReplacementMenu(session.namaCrew, candidates), { mentions: [senderJid] }, senderJid);
        return true;
      }

      await sendText(socket, jid, formatAttendance(result, senderJid), { mentions: [senderJid] }, senderJid);
    } catch (error) {
      await sendText(socket, jid, formatAbsenceError(error), {}, senderJid);
    }
    return true;
  }

  if (/^\/absen(?:\s|$)/i.test(text)) {
    if (!isGroup) {
      await sendText(socket, jid, 'Absen foto hanya bisa dikirim ke grup outlet dengan caption /absen.', {}, senderJid);
    } else {
      await sendText(socket, jid, 'Kirim foto dengan caption /absen untuk mencatat kehadiran.', {}, senderJid);
    }
    return true;
  }

  if (/^\/tukarjadwal(?:\s|$)/i.test(text) || getSession(senderJid) || pendingRequests.has(senderJid)) {
    return handleScheduleSwap(socket, jid, senderJid, text);
  }

  return false;
}

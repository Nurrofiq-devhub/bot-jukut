import { enqueueMessage, getAllowedGroupIds } from '../safety.js';
import { getJadwalCrew, tukarJadwal, tukarJadwalDuaArah } from '../services/sheets.js';

const sessionLifetimeMs = 30 * 60 * 1000;
const sessionsByJid = new Map();

function sendText(socket, jid, text, senderJid = jid) {
  return enqueueMessage(socket, jid, { text }, senderJid);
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

function getScheduleOwnerName(response, fallback = '') {
  const data = response?.data ?? response;
  return data?.nama ?? data?.crew?.nama ?? data?.crewName ?? fallback;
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

function describeShift(row) {
  const shift = row.shift ?? row.namaShift ?? row.jadwal ?? '-';
  const role = row.role ?? row.posisi ?? row.jabatan ?? '-';
  const hari = row.hari ?? row.day ?? '-';
  const tanggal = row.tanggal ?? row.dateLabel ?? row.date ?? '-';
  return `${hari} ${tanggal} — Shift ${shift} (${role})`;
}

function clearState(state) {
  if (state.timer) clearTimeout(state.timer);
  for (const jid of state.participants ?? []) {
    if (sessionsByJid.get(jid) === state) sessionsByJid.delete(jid);
  }
}

function setState(state, participants = state.participants ?? []) {
  state.participants = [...new Set(participants)];
  if (state.timer) clearTimeout(state.timer);
  state.timer = setTimeout(() => {
    if (state.closed) return;
    state.closed = true;
    clearState(state);
    for (const jid of state.participants) {
      void sendText(state.socket, jid, 'Sesi tukar jadwal berakhir karena melewati batas waktu. Mulai kembali dengan /tukarjadwal.').catch((error) => {
        console.error('[JADWAL] Gagal mengirim notifikasi timeout tukar jadwal:', error);
      });
    }
  }, sessionLifetimeMs);
  state.timer.unref?.();
  for (const participant of state.participants) sessionsByJid.set(participant, state);
}

function cancelState(state, actorJid, text) {
  state.closed = true;
  const participants = [...(state.participants ?? [])];
  clearState(state);
  for (const participant of participants) {
    void sendText(state.socket, participant, participant === actorJid ? text : 'Permintaan tukar jadwal dibatalkan oleh crew lain.')
      .catch((error) => console.error('[JADWAL] Gagal mengirim pembatalan tukar jadwal:', error));
  }
}

async function notifySuccessfulSwap(socket, state, message) {
  await sendText(socket, state.requesterJid, message);
  if (state.targetJid !== state.requesterJid) await sendText(socket, state.targetJid, message);
  for (const groupJid of getAllowedGroupIds()) {
    await sendText(socket, groupJid, message);
  }
}

async function performOneWaySwap(socket, state) {
  const payload = getShiftPayload(state.shiftA, state.fromName, state.toName);
  try {
    await tukarJadwal(payload);
  } catch (error) {
    console.error('[JADWAL] Gagal menyimpan tukar jadwal satu arah:', error);
    state.closed = true;
    clearState(state);
    await sendText(socket, state.requesterJid, 'Tukar jadwal belum berhasil disimpan. Coba lagi nanti atau hubungi admin.');
    await sendText(socket, state.targetJid, 'Tukar jadwal belum berhasil disimpan. Silakan hubungi pengaju.');
    return;
  }

  const message = `Tukar jadwal berhasil.\n${state.fromName} memberikan ${describeShift(state.shiftA)} kepada ${state.toName}.`;
  state.closed = true;
  clearState(state);
  try {
    await notifySuccessfulSwap(socket, state, message);
  } catch (error) {
    console.error('[JADWAL] Perubahan tersimpan, tetapi notifikasi tukar jadwal gagal:', error);
  }
}

async function performTwoWaySwap(socket, state) {
  const payloadA = getShiftPayload(state.shiftA, state.fromName, state.toName);
  const payloadB = getShiftPayload(state.shiftB, state.toName, state.fromName);
  try {
    await tukarJadwalDuaArah({
      fromName: state.fromName,
      toName: state.toName,
      tabNameA: payloadA.tabName,
      colA: payloadA.col,
      hariA: payloadA.hari,
      tanggalA: payloadA.tanggal,
      shiftA: payloadA.shift,
      tabNameB: payloadB.tabName,
      colB: payloadB.col,
      hariB: payloadB.hari,
      tanggalB: payloadB.tanggal,
      shiftB: payloadB.shift,
    });
  } catch (error) {
    console.error('[JADWAL] Gagal menyimpan tukar jadwal dua arah:', error);
    state.closed = true;
    clearState(state);
    await sendText(socket, state.requesterJid, 'Tukar jadwal dua arah belum berhasil disimpan. Coba lagi nanti atau hubungi admin.');
    await sendText(socket, state.targetJid, 'Tukar jadwal dua arah belum berhasil disimpan. Silakan hubungi pengaju.');
    return;
  }

  const message = [
    'Tukar jadwal dua arah berhasil.',
    `${state.fromName}: ${describeShift(state.shiftA)}`,
    `${state.toName}: ${describeShift(state.shiftB)}`,
  ].join('\n');
  state.closed = true;
  clearState(state);
  try {
    await notifySuccessfulSwap(socket, state, message);
  } catch (error) {
    console.error('[JADWAL] Perubahan tersimpan, tetapi notifikasi tukar jadwal dua arah gagal:', error);
  }
}

/** Menangani sesi tukar jadwal satu arah dan dua arah via DM. */
export async function handleScheduleSwapMessage(socket, message, jid, senderJid, text) {
  const normalized = text.trim();
  const isStart = /^\/tukarjadwal(?:\s+(depan))?\s*$/i.exec(normalized);
  const activeState = sessionsByJid.get(senderJid);

  if (isStart && jid.endsWith('@g.us')) {
    await sendText(socket, jid, 'Perintah /tukarjadwal hanya bisa digunakan melalui chat pribadi ke bot.', senderJid);
    return true;
  }
  if (jid.endsWith('@g.us')) return false;

  if (isStart) {
    if (activeState) cancelState(activeState, senderJid, 'Sesi tukar jadwal sebelumnya dibatalkan.');
    const tabMode = isStart[1] ? 'next' : 'this';
    try {
      const response = await getJadwalCrew(senderJid, tabMode);
      const shifts = getScheduleRows(response);
      const crewList = getCrewRows(response).filter((crew) => crew.jid && crew.jid !== senderJid);
      if (shifts.length === 0) {
        await sendText(socket, jid, 'Jadwal kamu belum ditemukan untuk periode tersebut.', senderJid);
        return true;
      }

      const state = {
        socket,
        requesterJid: senderJid,
        fromName: getScheduleOwnerName(response, message.pushName ?? ''),
        tabMode,
        shifts,
        crewList,
        stage: 'PICK_A_SHIFT',
        participants: [senderJid],
      };
      setState(state);
      const period = tabMode === 'next' ? 'minggu depan' : 'minggu ini';
      const lines = [`Pilih shift kamu (${period}) yang ingin ditukar:`, ...shifts.map((row, index) => `${index + 1}. ${describeShift(row)}`), '', 'Balas nomor pilihan atau ketik batal.'];
      await sendText(socket, jid, lines.join('\n'), senderJid);
    } catch (error) {
      console.error('[JADWAL] Gagal mengambil jadwal pengaju:', error);
      await sendText(socket, jid, 'Jadwal belum bisa diambil. Coba lagi nanti.', senderJid);
    }
    return true;
  }

  if (!activeState) return false;
  if (/^(?:batal|\/batal|0)$/i.test(normalized)) {
    activeState.closed = true;
    cancelState(activeState, senderJid, 'Permintaan tukar jadwal dibatalkan.');
    return true;
  }

  if (activeState.stage === 'WAIT_TARGET_CHOICE' && senderJid === activeState.targetJid) {
    if (normalized === '1') {
      await performOneWaySwap(socket, activeState);
      return true;
    }
    if (normalized === '2') {
      try {
        const response = await getJadwalCrew(activeState.targetJid, activeState.tabMode);
        const shifts = getScheduleRows(response);
        if (shifts.length === 0) {
          activeState.closed = true;
          clearState(activeState);
          await sendText(socket, activeState.targetJid, 'Jadwal kamu belum ditemukan untuk periode ini. Permintaan dibatalkan.');
          await sendText(socket, activeState.requesterJid, `${activeState.toName} tidak memiliki shift yang bisa ditukar balik pada periode ini.`);
          return true;
        }
        activeState.shiftsB = shifts;
        activeState.toName = getScheduleOwnerName(response, activeState.toName);
        activeState.stage = 'PICK_B_SHIFT';
        setState(activeState);
        const lines = ['Pilih shift kamu yang ingin ditawarkan balik:', ...shifts.map((row, index) => `${index + 1}. ${describeShift(row)}`), '', 'Balas nomor pilihan atau ketik batal.'];
        await sendText(socket, activeState.targetJid, lines.join('\n'));
      } catch (error) {
        console.error('[JADWAL] Gagal mengambil jadwal crew tujuan:', error);
        activeState.closed = true;
        clearState(activeState);
        await sendText(socket, activeState.targetJid, 'Jadwal kamu belum bisa diambil; permintaan dibatalkan.');
        await sendText(socket, activeState.requesterJid, 'Jadwal crew tujuan belum bisa diambil; permintaan dibatalkan.');
      }
      return true;
    }
    await sendText(socket, jid, 'Balas 1 untuk ganti saja, 2 untuk tukar balik, atau 0 untuk menolak.');
    return true;
  }

  if (activeState.stage === 'PICK_A_SHIFT' && senderJid === activeState.requesterJid) {
    const choice = Number.parseInt(normalized, 10);
    const selected = Number.isInteger(choice) ? activeState.shifts[choice - 1] : undefined;
    if (!selected) {
      await sendText(socket, jid, 'Nomor shift tidak ditemukan. Balas dengan nomor dalam daftar atau ketik batal.', senderJid);
      return true;
    }
    activeState.shiftA = selected;
    activeState.stage = 'PICK_TARGET';
    const crewList = activeState.crewList;
    if (crewList.length === 0) {
      activeState.closed = true;
      clearState(activeState);
      await sendText(socket, jid, 'Daftar crew pengganti belum tersedia.', senderJid);
      return true;
    }
    const crewLines = crewList.map((crew, index) => `${index + 1}. ${crew.nama ?? crew.name ?? 'Crew'}${crew.role ? ` (${crew.role})` : ''}`);
    await sendText(socket, jid, ['Pilih crew tujuan:', ...crewLines, '', 'Balas nomor crew atau ketik batal.'].join('\n'), senderJid);
    return true;
  }

  if (activeState.stage === 'PICK_TARGET' && senderJid === activeState.requesterJid) {
    const choice = Number.parseInt(normalized, 10);
    const crew = Number.isInteger(choice) ? activeState.crewList[choice - 1] : undefined;
    if (!crew) {
      await sendText(socket, jid, 'Nomor crew tidak ditemukan. Balas dengan nomor dalam daftar atau ketik batal.', senderJid);
      return true;
    }
    if (sessionsByJid.has(crew.jid)) {
      await sendText(socket, jid, 'Crew tersebut sedang memiliki sesi tukar jadwal aktif. Pilih crew lain.', senderJid);
      return true;
    }

    activeState.targetJid = crew.jid;
    activeState.toName = crew.nama ?? crew.name ?? 'Crew';
    activeState.stage = 'WAIT_TARGET_CHOICE';
    setState(activeState, [activeState.requesterJid, activeState.targetJid]);
    const offer = [
      `${activeState.fromName} menawarkan jadwal:`,
      describeShift(activeState.shiftA),
      '',
      'Pilih:',
      '1. Ganti saja (1 arah)',
      '2. Tukar balik (2 arah)',
      '0. Tolak / batal',
      '',
      'Balas nomor pilihan atau ketik batal.',
    ].join('\n');
    try {
      await sendText(socket, activeState.targetJid, offer, activeState.targetJid);
      await sendText(socket, activeState.requesterJid, `Penawaran sudah dikirim ke ${activeState.toName}. Menunggu jawaban maksimal 30 menit.`, activeState.requesterJid);
    } catch (error) {
      console.error('[JADWAL] Gagal mengirim penawaran tukar jadwal:', error);
      activeState.closed = true;
      clearState(activeState);
      await sendText(socket, activeState.requesterJid, 'Penawaran belum bisa dikirim ke crew tujuan.', activeState.requesterJid);
    }
    return true;
  }

  if (activeState.stage === 'PICK_B_SHIFT' && senderJid === activeState.targetJid) {
    const choice = Number.parseInt(normalized, 10);
    const selected = Number.isInteger(choice) ? activeState.shiftsB[choice - 1] : undefined;
    if (!selected) {
      await sendText(socket, jid, 'Nomor shift tidak ditemukan. Balas dengan nomor dalam daftar atau ketik batal.');
      return true;
    }
    activeState.shiftB = selected;
    activeState.stage = 'WAIT_REQUESTER_CONFIRMATION';
    setState(activeState);
    const confirmation = [
      `${activeState.toName} menawarkan tukar balik:`,
      `${activeState.fromName}: ${describeShift(activeState.shiftA)}`,
      `${activeState.toName}: ${describeShift(activeState.shiftB)}`,
      '',
      'Balas YA untuk mengonfirmasi, TIDAK untuk menolak, atau batal untuk membatalkan.',
    ].join('\n');
    await sendText(socket, activeState.requesterJid, confirmation, activeState.requesterJid);
    await sendText(socket, activeState.targetJid, 'Penawaran tukar balik sudah dikirim ke crew pengaju. Menunggu konfirmasi maksimal 30 menit.', activeState.targetJid);
    return true;
  }

  if (activeState.stage === 'WAIT_REQUESTER_CONFIRMATION' && senderJid === activeState.requesterJid) {
    if (/^TIDAK$/i.test(normalized)) {
      activeState.closed = true;
      clearState(activeState);
      await sendText(socket, activeState.requesterJid, 'Tukar balik ditolak; jadwal tidak diubah.', activeState.requesterJid);
      await sendText(socket, activeState.targetJid, `${activeState.fromName} menolak tukar balik; jadwal tidak diubah.`, activeState.targetJid);
      return true;
    }
    if (/^YA$/i.test(normalized)) {
      await performTwoWaySwap(socket, activeState);
      return true;
    }
    await sendText(socket, jid, 'Balas YA untuk menyetujui atau TIDAK untuk menolak. Ketik batal untuk membatalkan.', senderJid);
    return true;
  }

  return true;
}

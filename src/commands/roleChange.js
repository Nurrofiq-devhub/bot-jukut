import { randomInt } from 'node:crypto';
import { enqueueMessage, getKepalaTokoJids, isKepalaTokoJid } from '../safety.js';
import { getJadwalCrew, previewUbahRole, ubahRole } from '../services/sheets.js';

const sessionLifetimeMs = 10 * 60 * 1000;
const approvalLifetimeMs = 30 * 60 * 1000;
const availableRoles = ['FC', 'FP', 'FK', 'FW', 'PC2', 'PP2', 'K2', 'W2', 'PC1', 'PP', 'K', 'W'];
const sessions = new Map();
const approvals = new Map();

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

function getScheduleOwnerName(response, fallback = '') {
  const data = response?.data ?? response;
  return data?.nama ?? data?.crew?.nama ?? data?.crewName ?? fallback;
}

function getShiftPayload(row) {
  return {
    tabName: row.tabName ?? row.sheetName ?? row.tab ?? '',
    col: row.col ?? row.column ?? row.kolom ?? '',
    hari: row.hari ?? row.day ?? '',
    tanggal: row.tanggal ?? row.dateLabel ?? row.date ?? '',
    shift: row.shift ?? row.namaShift ?? row.jadwal ?? '',
    roleSaatIni: row.role ?? row.posisi ?? row.jabatan ?? '',
  };
}

function describeShift(row) {
  const shift = row.shift ?? row.namaShift ?? row.jadwal ?? '-';
  const role = row.role ?? row.posisi ?? row.jabatan ?? '-';
  const hari = row.hari ?? row.day ?? '-';
  const tanggal = row.tanggal ?? row.dateLabel ?? row.date ?? '-';
  return `${hari} ${tanggal} — Shift ${shift} (${role})`;
}

function clearSession(session) {
  if (session?.timer) clearTimeout(session.timer);
  if (session && sessions.get(session.senderJid) === session) sessions.delete(session.senderJid);
}

function refreshSession(session) {
  if (session.timer) clearTimeout(session.timer);
  session.timer = setTimeout(() => {
    if (sessions.get(session.senderJid) !== session) return;
    sessions.delete(session.senderJid);
    void sendText(session.socket, session.senderJid, 'Sesi /ubahrole berakhir karena melewati batas waktu. Mulai kembali dengan /ubahrole.')
      .catch((error) => console.error('[ROLE] Gagal mengirim notifikasi timeout:', error));
  }, sessionLifetimeMs);
  session.timer.unref?.();
}

function formatPersonChange(person, fallbackRole = '') {
  if (!person || typeof person !== 'object') return '';
  const name = person.nama ?? person.name ?? person.crewName ?? 'Crew';
  const oldRole = person.roleLama ?? person.roleSebelum ?? person.roleAwal ?? person.oldRole ?? person.currentRole ?? person.role ?? fallbackRole ?? '-';
  const newRole = person.roleBaru ?? person.newRole ?? person.roleTujuan ?? person.roleSesudah ?? person.newRoleCode ?? fallbackRole ?? '-';
  const shift = person.shift ?? person.namaShift ?? person.jadwal ?? '-';
  const day = person.hari ?? person.day ?? '-';
  const date = person.tanggal ?? person.dateLabel ?? person.date ?? '-';
  return `- ${name}: ${oldRole} → ${newRole} | ${day} ${date} — ${shift}`;
}

function formatApprovalRequest(request) {
  const primary = request.preview?.primary ?? request.preview?.data?.primary ?? request.preview;
  const paired = request.preview?.paired ?? request.preview?.data?.paired;
  const lines = [
    `*PERMINTAAN UBAH ROLE #${request.id}*`,
    `Pengaju: ${request.name}`,
    formatPersonChange(primary, request.newRole) || `- ${request.name}: ${request.shiftPayload.roleSaatIni || '-'} → ${request.newRole} | ${request.shiftPayload.hari} ${request.shiftPayload.tanggal} — ${request.shiftPayload.shift}`,
  ];
  if (paired) lines.push(formatPersonChange(paired, request.newRole));
  lines.push(
    `Alasan: ${request.reason}`,
    '',
    `YA ${request.id} — setujui perubahan termasuk pasangan${paired ? '' : ' (jika ada)'}`,
    `SATU ${request.id} — ubah pengaju saja tanpa pasangan`,
    `TOLAK ${request.id} — batalkan permintaan`,
  );
  return lines.filter(Boolean).join('\n');
}

function getApprovalTargets() {
  return [...new Set(getKepalaTokoJids())];
}

function scheduleApprovalCleanup(request) {
  request.cleanupTimer = setTimeout(() => approvals.delete(request.id), 24 * 60 * 60 * 1000);
  request.cleanupTimer.unref?.();
}

function getAffectedJids(request, includePaired) {
  const primary = request.preview?.primary ?? request.preview?.data?.primary ?? {};
  const paired = request.preview?.paired ?? request.preview?.data?.paired ?? {};
  const primaryJid = primary.jid ?? primary.crewJid ?? primary.whatsappJid ?? request.senderJid;
  const pairedJid = paired.jid ?? paired.crewJid ?? paired.whatsappJid;
  return [...new Set([primaryJid, ...(includePaired && pairedJid ? [pairedJid] : [])].filter(Boolean))];
}

async function notifyDecision(socket, request, text, includePaired = false) {
  const recipients = getAffectedJids(request, includePaired);
  for (const recipient of recipients) await sendText(socket, recipient, text);
}

async function handleApproval(socket, jid, senderJid, text) {
  if (jid.endsWith('@g.us') || !isKepalaTokoJid(senderJid)) return false;
  const match = text.trim().match(/^(YA|SATU|TOLAK)\s+([A-Z0-9-]+)$/i);
  if (!match) return false;

  const decision = match[1].toUpperCase();
  const id = match[2].toUpperCase();
  const request = approvals.get(id);
  if (!request) {
    await sendText(socket, jid, `Permintaan #${id} tidak ditemukan atau sudah kedaluwarsa.`, senderJid);
    return true;
  }
  if (request.status !== 'PENDING') {
    await sendText(socket, jid, `Permintaan #${id} sudah diproses oleh ${request.processedBy ?? 'Kepala Toko'}.`, senderJid);
    return true;
  }

  request.status = 'PROCESSING';
  request.processedBy = senderJid;
  if (request.timer) clearTimeout(request.timer);

  if (decision === 'TOLAK') {
    request.status = 'REJECTED';
    scheduleApprovalCleanup(request);
    const notice = `Permintaan ubah role #${id} ditolak oleh Kepala Toko.`;
    try {
      await notifyDecision(socket, request, notice);
      await sendText(socket, jid, `Permintaan #${id} ditolak. Tidak ada perubahan jadwal.`, senderJid);
      for (const headJid of getApprovalTargets()) {
        if (headJid !== senderJid) await sendText(socket, headJid, `Permintaan #${id} sudah diproses oleh ${senderJid} (ditolak).`);
      }
    } catch (error) {
      console.error('[ROLE] Gagal mengirim notifikasi penolakan:', error);
    }
    return true;
  }

  const includePaired = decision === 'YA';
  try {
    await ubahRole({
      ...(request.preview && typeof request.preview === 'object' ? request.preview : {}),
      ...request.payload,
      includePaired,
    });
  } catch (error) {
    request.status = 'FAILED';
    scheduleApprovalCleanup(request);
    console.error('[ROLE] Gagal menerapkan perubahan role:', error);
    try {
      await notifyDecision(socket, request, `Permintaan ubah role #${id} gagal diterapkan. Hubungi admin.`);
      await sendText(socket, jid, `Permintaan #${id} gagal diterapkan. Periksa koneksi/API atau hubungi admin.`, senderJid);
      for (const headJid of getApprovalTargets()) {
        if (headJid !== senderJid) await sendText(socket, headJid, `Permintaan #${id} sudah diproses oleh ${senderJid}, tetapi API gagal menerapkan perubahan.`);
      }
    } catch (notifyError) {
      console.error('[ROLE] Gagal mengirim notifikasi kegagalan approval:', notifyError);
    }
    return true;
  }

  request.status = 'APPROVED';
  scheduleApprovalCleanup(request);
  const notice = includePaired
    ? `Permintaan ubah role #${id} disetujui oleh Kepala Toko; perubahan${request.preview?.paired ? ' beserta pasangan' : ''} telah diproses.`
    : `Permintaan ubah role #${id} disetujui untuk pengaju saja oleh Kepala Toko.`;
  try {
    await notifyDecision(socket, request, notice, includePaired);
    await sendText(socket, jid, `Permintaan #${id} disetujui dan perubahan telah diproses.`, senderJid);
    for (const headJid of getApprovalTargets()) {
      if (headJid !== senderJid) await sendText(socket, headJid, `Permintaan #${id} sudah diproses oleh ${senderJid} (${decision}).`);
    }
  } catch (notifyError) {
    console.error('[ROLE] Perubahan berhasil, tetapi notifikasi approval gagal dikirim:', notifyError);
  }
  return true;
}

async function submitForApproval(socket, session) {
  const targets = getApprovalTargets();
  if (targets.length === 0) {
    clearSession(session);
    await sendText(socket, session.senderJid, 'KEPALA_TOKO_JIDS belum diatur; permintaan belum dikirim.');
    return;
  }

  const shiftPayload = getShiftPayload(session.shift);
  const payload = {
    jid: session.senderJid,
    nama: session.name,
    tabMode: session.tabMode,
    ...shiftPayload,
    roleBaru: session.newRole,
    newRole: session.newRole,
    alasan: session.reason,
    reason: session.reason,
  };

  try {
    const response = await previewUbahRole(payload);
    const preview = response?.data ?? response;
    if (!preview || typeof preview !== 'object' || !preview.primary) {
      throw new Error('API preview_ubah_role tidak mengembalikan data primary.');
    }

    let id;
    do {
      id = String(randomInt(100000, 1000000));
    } while (approvals.has(id));
    const request = {
      id,
      socket,
      senderJid: session.senderJid,
      name: session.name,
      shiftPayload,
      newRole: session.newRole,
      reason: session.reason,
      payload,
      preview,
      status: 'PENDING',
    };
    request.timer = setTimeout(() => {
      if (request.status !== 'PENDING') return;
      request.status = 'EXPIRED';
      scheduleApprovalCleanup(request);
      void sendText(socket, request.senderJid, `Permintaan ubah role #${id} kedaluwarsa tanpa keputusan.`)
        .catch((error) => console.error('[ROLE] Gagal mengirim timeout approval:', error));
    }, approvalLifetimeMs);
    request.timer.unref?.();
    approvals.set(id, request);
    clearSession(session);

    const approvalMessage = formatApprovalRequest(request);
    let deliveryFailures = 0;
    for (const headJid of targets) {
      try {
        await sendText(socket, headJid, approvalMessage);
      } catch (error) {
        deliveryFailures += 1;
        console.error(`[ROLE] Gagal mengirim approval #${id} ke ${headJid}:`, error);
      }
    }
    const deliveryNote = deliveryFailures > 0
      ? ` (gagal terkirim ke ${deliveryFailures} Kepala Toko; notifikasi lain tetap diproses)`
      : '';
    await sendText(socket, request.senderJid, `Permintaan ubah role dikirim untuk approval Kepala Toko. ID: ${id}. Menunggu keputusan maksimal 30 menit.${deliveryNote}`);
  } catch (error) {
    console.error('[ROLE] Gagal meminta preview ubah role:', error);
    clearSession(session);
    await sendText(socket, session.senderJid, 'Perubahan role belum bisa diajukan. Periksa koneksi/API atau hubungi admin.');
  }
}

/** Menangani sesi crew dan approval Kepala Toko untuk /ubahrole. */
export async function handleRoleChangeMessage(socket, message, jid, senderJid, text) {
  const trimmed = text.trim();
  const start = /^\/ubahrole\s*$/i.test(trimmed);
  const active = sessions.get(senderJid);

  if (/^\/ubahrole(?:\s|$)/i.test(trimmed) && jid.endsWith('@g.us')) {
    await sendText(socket, jid, 'Perintah /ubahrole hanya bisa digunakan melalui chat pribadi ke bot.', senderJid);
    return true;
  }
  if (!jid.endsWith('@g.us') && await handleApproval(socket, jid, senderJid, trimmed)) return true;
  if (jid.endsWith('@g.us')) return false;

  if (start) {
    if (active) clearSession(active);
    const session = { socket, senderJid, name: message.pushName ?? '', stage: 'PICK_PERIOD' };
    sessions.set(senderJid, session);
    refreshSession(session);
    await sendText(socket, jid, 'Pilih jadwal yang ingin diubah rolenya:\n1. Minggu ini\n2. Minggu depan\n\nBalas 1 atau 2, atau ketik batal.', senderJid);
    return true;
  }

  if (!active) {
    return false;
  }

  if (/^(?:batal|\/batal)$/i.test(trimmed)) {
    clearSession(active);
    await sendText(socket, jid, 'Permintaan /ubahrole dibatalkan.', senderJid);
    return true;
  }
  refreshSession(active);

  if (active.stage === 'PICK_PERIOD') {
    if (trimmed !== '1' && trimmed !== '2') {
      await sendText(socket, jid, 'Balas 1 untuk minggu ini atau 2 untuk minggu depan. Ketik batal untuk keluar.', senderJid);
      return true;
    }
    active.tabMode = trimmed === '2' ? 'next' : 'this';
    try {
      const response = await getJadwalCrew(senderJid, active.tabMode);
      active.name = getScheduleOwnerName(response, active.name);
      active.shifts = getScheduleRows(response);
      if (active.shifts.length === 0) {
        clearSession(active);
        await sendText(socket, jid, 'Jadwal kamu belum ditemukan untuk periode tersebut.', senderJid);
        return true;
      }
      active.stage = 'PICK_SHIFT';
      const period = active.tabMode === 'next' ? 'minggu depan' : 'minggu ini';
      const lines = [`Pilih shift ${period} yang akan diubah:`, ...active.shifts.map((row, index) => `${index + 1}. ${describeShift(row)}`), '', 'Balas nomor shift atau ketik batal.'];
      await sendText(socket, jid, lines.join('\n'), senderJid);
    } catch (error) {
      console.error('[ROLE] Gagal mengambil jadwal crew:', error);
      clearSession(active);
      await sendText(socket, jid, 'Jadwal belum bisa diambil. Coba lagi nanti.', senderJid);
    }
    return true;
  }

  if (active.stage === 'PICK_SHIFT') {
    const choice = Number.parseInt(trimmed, 10);
    const shift = Number.isInteger(choice) ? active.shifts[choice - 1] : undefined;
    if (!shift) {
      await sendText(socket, jid, 'Nomor shift tidak ditemukan. Balas dengan nomor dalam daftar atau ketik batal.', senderJid);
      return true;
    }
    active.shift = shift;
    active.stage = 'PICK_ROLE';
    await sendText(socket, jid, ['Pilih kode role baru:', ...availableRoles.map((role, index) => `${index + 1}. ${role}`), '', 'Balas nomor role atau ketik batal.'].join('\n'), senderJid);
    return true;
  }

  if (active.stage === 'PICK_ROLE') {
    const choice = Number.parseInt(trimmed, 10);
    const newRole = Number.isInteger(choice) ? availableRoles[choice - 1] : undefined;
    if (!newRole) {
      await sendText(socket, jid, 'Pilihan role tidak valid. Balas nomor dari menu atau ketik batal.', senderJid);
      return true;
    }
    active.newRole = newRole;
    active.stage = 'WAIT_REASON';
    await sendText(socket, jid, `Ketik alasan singkat perubahan role ${newRole}. Contoh: backup sampai jam 18.00`, senderJid);
    return true;
  }

  if (active.stage === 'WAIT_REASON') {
    if (!trimmed) {
      await sendText(socket, jid, 'Alasan belum boleh kosong. Ketik alasan singkat, atau batal.', senderJid);
      return true;
    }
    active.reason = trimmed;
    await submitForApproval(socket, active);
    return true;
  }

  return true;
}

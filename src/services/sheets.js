/** Mengirim permintaan JSON terautentikasi ke Google Apps Script Web App. */
async function callSheets(action, data = {}) {
  const url = process.env.SHEETS_WEBAPP_URL;
  const apiKey = process.env.BOT_API_KEY;

  if (!url) throw new Error('SHEETS_WEBAPP_URL belum diatur di .env.');
  if (!apiKey) throw new Error('BOT_API_KEY belum diatur di .env.');

  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ apiKey, action, ...data }),
    signal: AbortSignal.timeout(15000),
  });

  const responseText = await response.text();
  let payload;
  try {
    payload = JSON.parse(responseText);
  } catch {
    throw new Error(`Respons Apps Script bukan JSON (HTTP ${response.status}).`);
  }

  if (!response.ok || payload.ok === false) {
    throw new Error(payload.error || `Apps Script mengembalikan HTTP ${response.status}.`);
  }

  return payload.data ?? payload;
}

/** Mengambil ringkasan stok ayam dari Apps Script. */
export function getStokAyam() {
  return callSheets('get_stok_ayam');
}

/** Mengambil rekap barang yang perlu direstok. */
export function getRekapRestok() {
  return callSheets('get_rekap_restok');
}

/** Meneruskan teks stok owner untuk diparse dan dicatat oleh Apps Script. */
export function kirimChatOwner(text, target) {
  return callSheets('input_chat_owner', { text, target });
}

/** Mendaftarkan crew dengan nama, JID WhatsApp, dan nomor telepon. */
export function registerCrew(nama, jid, phone) {
  return callSheets('register_crew', { nama, jid, phone });
}

/** Mengambil jadwal harian untuk hari ini atau besok. */
export function getJadwalHarian(mode) {
  return callSheets('get_jadwal_harian', { mode });
}

/** Mengambil crew yang belum absen pada kelompok jadwal tertentu. */
export function getBelumAbsen(kelompok) {
  return callSheets('cek_belum_absen', { kelompok });
}

/** Mengambil jadwal seluruh crew untuk tab saat ini atau berikutnya. */
export function getJadwalMingguan(tabMode) {
  return callSheets('get_jadwal_mingguan', { tabMode });
}

/** Mencatat absensi crew beserta foto opsional. */
export function catatAbsen(jid, keterangan, imageBase64, mimeType, metadata = {}) {
  return callSheets('catat_absen', {
    jid,
    senderJid: metadata.senderJid ?? jid,
    nama: metadata.nama ?? '',
    keterangan,
    imageBase64,
    mimeType,
    ...(metadata.waktuAbsen ? { waktuAbsen: metadata.waktuAbsen } : {}),
    ...(metadata.menggantikan ? { menggantikan: metadata.menggantikan } : {}),
    ...(metadata.shift ? { shift: metadata.shift } : {}),
    ...(metadata.role ? { role: metadata.role } : {}),
    ...(metadata.updateJadwal === true ? { updateJadwal: true } : {}),
    ...(metadata.override ? {
      override: {
        replaceForName: metadata.override.replaceForName ?? null,
        shift: metadata.override.shift ?? null,
        kodeRole: metadata.override.kodeRole ?? null,
        tanggal: metadata.override.tanggal ?? null,
        jam: metadata.override.jam ?? null,
      },
    } : {}),
  });
}

/** Mengambil jadwal crew pada tab bulan ini atau bulan berikutnya. */
export function getJadwalCrew(jid, tabMode) {
  return callSheets('get_jadwal_crew', { jid, tabMode });
}

/** Mengirim permintaan tukar jadwal yang sudah disetujui crew tujuan. */
export function tukarJadwal(payload) {
  return callSheets('tukar_jadwal', {
    tabName: payload.tabName,
    col: payload.col,
    hari: payload.hari,
    tanggal: payload.tanggal,
    shift: payload.shift,
    fromName: payload.fromName,
    toName: payload.toName,
  });
}

/** Menyimpan pertukaran jadwal dua arah antardua crew. */
export function tukarJadwalDuaArah(payload) {
  return callSheets('tukar_jadwal_dua_arah', {
    fromName: payload.fromName,
    toName: payload.toName,
    tabNameA: payload.tabNameA,
    colA: payload.colA,
    hariA: payload.hariA,
    tanggalA: payload.tanggalA,
    shiftA: payload.shiftA,
    tabNameB: payload.tabNameB,
    colB: payload.colB,
    hariB: payload.hariB,
    tanggalB: payload.tanggalB,
    shiftB: payload.shiftB,
  });
}

/** Memeriksa perubahan role dan pasangan divisi yang terdampak. */
export function previewUbahRole(payload) {
  return callSheets('preview_ubah_role', payload);
}

/** Menerapkan perubahan role yang telah diputuskan Kepala Toko. */
export function ubahRole(payload) {
  return callSheets('ubah_role', payload);
}
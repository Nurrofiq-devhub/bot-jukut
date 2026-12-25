/**
 * API bot WhatsApp. Salin file ini ke project Apps Script spreadsheet.
 * API key disimpan pada Script Properties dengan nama BOT_API_KEY.
 */
function doPost(e) {
  try {
    var request = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    var expectedKey = PropertiesService.getScriptProperties().getProperty('BOT_API_KEY');

    if (!expectedKey || request.apiKey !== expectedKey) {
      return botApiJson_({ ok: false, error: 'API key tidak valid.' });
    }

    var result;
    switch (String(request.action || '').toLowerCase()) {
      case 'get_stok_ayam':
        result = botApiGetStokAyam_();
        break;
      case 'input_chat_owner':
        result = botApiInputChatOwner_(request.text, request.target);
        break;
      case 'get_rekap_restok':
        result = botApiGetRekapRestok_();
        break;
      default:
        return botApiJson_({ ok: false, error: 'Aksi API tidak dikenal.' });
    }

    return botApiJson_({ ok: true, action: request.action, data: result });
  } catch (error) {
    return botApiJson_({ ok: false, error: error.message || 'Terjadi kesalahan pada API.' });
  }
}

/** Membuat respons JSON untuk Web App. */
function botApiJson_(value) {
  return ContentService
    .createTextOutput(JSON.stringify(value))
    .setMimeType(ContentService.MimeType.JSON);
}

/** Membaca ringkasan dari tab Stok Ayam. */
function botApiGetStokAyam_() {
  var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = spreadsheet && spreadsheet.getSheetByName('Stok Ayam');
  if (!sheet) throw new Error('Tab Stok Ayam tidak ditemukan.');

  var values = sheet.getRange(8, 1, 13, 19).getValues();
  var items = values.map(function(row) {
    return {
      item: String(row[1] || ''),
      totalStock: botApiNumber_(row[15]),
      terjualPos: botApiNumber_(row[16]),
      stokSeharusnya: botApiNumber_(row[17]),
      rusak: botApiNumber_(row[6]) + botApiNumber_(row[12]),
      akhirFisik: botApiNumber_(row[14]),
      selisih: botApiNumber_(row[18])
    };
  });

  return {
    tanggal: sheet.getRange('C4').getDisplayValue(),
    statusSync: sheet.getRange('L4').getDisplayValue(),
    items: items,
    paket: {
      siang: botApiNumber_(sheet.getRange('C25').getValue()),
      malam: botApiNumber_(sheet.getRange('D25').getValue()),
      total: botApiNumber_(sheet.getRange('C25').getValue()) + botApiNumber_(sheet.getRange('D25').getValue())
    },
    nonPaket: {
      siang: botApiNumber_(sheet.getRange('C26').getValue()),
      malam: botApiNumber_(sheet.getRange('D26').getValue()),
      total: botApiNumber_(sheet.getRange('C26').getValue()) + botApiNumber_(sheet.getRange('D26').getValue())
    }
  };
}

/** Menerima angka spreadsheet dengan aman, termasuk sel kosong. */
function botApiNumber_(value) {
  var number = Number(value);
  return isFinite(number) ? number : 0;
}

/** Memetakan variasi nama dan singkatan owner ke baris item. */
function botApiAliases_() {
  return [
    { aliases: ['paha atas', 'atas', 'pa'], row: 8, item: 'Ayam Paha Atas' },
    { aliases: ['paha bawah', 'bawah', 'pb'], row: 9, item: 'Ayam Paha Bawah' },
    { aliases: ['dada', 'dd'], row: 10, item: 'Ayam Dada' },
    { aliases: ['sayap', 'syp'], row: 11, item: 'Ayam Sayap' },
    { aliases: ['ati ampela', 'ampela', 'ati', 'aa'], row: 12, item: 'Ati Ampela' },
    { aliases: ['kulit', 'klt'], row: 13, item: 'Kulit' },
    { aliases: ['tahu', 'th'], row: 14, item: 'Tahu' },
    { aliases: ['tempe', 'tp'], row: 15, item: 'Tempe' },
    { aliases: ['usus', 'uss'], row: 16, item: 'Usus' },
    { aliases: ['cabe ijo', 'cabe', 'ijo', 'cb'], row: 17, item: 'Cabe Ijo' },
    { aliases: ['sambal bawang', 'sambel bawang', 'bawang', 'bwg'], row: 18, item: 'Sambal Bawang' },
    { aliases: ['sambal hitam', 'sambel hitam', 'hitam', 'item', 'htm'], row: 19, item: 'Sambal Hitam' },
    { aliases: ['jukut', 'jkt'], row: 20, item: 'Jukut' }
  ];
}

/** Menormalkan teks sebelum dicocokkan dengan kamus singkatan. */
function botApiNormalize_(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

/** Menguraikan baris berformat "pa 10", "pa: 10", atau "10 pa". */
function botApiParseLine_(line, aliases) {
  var normalized = botApiNormalize_(line).replace(/\s+/g, ' ');
  for (var i = 0; i < aliases.length; i += 1) {
    var choices = aliases[i].aliases.slice().sort(function(a, b) { return b.length - a.length; });
    for (var j = 0; j < choices.length; j += 1) {
      var alias = botApiNormalize_(choices[j]);
      var escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      var prefix = new RegExp('^' + escaped + '(?:\\s*[:=,-]?\\s*)(\\d+(?:[.,]\\d+)?)\\s*(?:pcs|bks|bungkus)?$');
      var suffix = new RegExp('^(\\d+(?:[.,]\\d+)?)(?:\\s*[:=,-]?\\s*)' + escaped + '$');
      var match = normalized.match(prefix) || normalized.match(suffix);
      if (match) {
        var quantity = Number(match[1].replace(',', '.'));
        if (isFinite(quantity) && quantity > 0) {
          return { entry: aliases[i], quantity: quantity };
        }
      }
    }
  }
  return null;
}

/** Menentukan kolom berdasarkan target dan penanda Tambahan. */
function botApiTargetColumn_(target, isAdditional) {
  var normalized = botApiNormalize_(target).replace(/\s+/g, ' ');
  if (normalized === 'awal s1' || normalized === 'awal shift 1' || normalized === 's1 awal') {
    return isAdditional ? 5 : 4;
  }
  if (normalized === 'tambah s1' || normalized === 'tambahan s1' || normalized === 's1') return 5;
  if (normalized === 'tambah s2' || normalized === 'tambahan s2' || normalized === 's2') return 11;
  if (normalized === 'rusak s1') return 7;
  if (normalized === 'rusak s2') return 13;
  if (normalized === 'akhir s1') return 9;
  if (normalized === 'akhir s2') return 15;
  throw new Error('Target input tidak dikenal.');
}

/** Menulis input owner, menyimpan riwayat penambahan di Note, dan merangkum hasil. */
function botApiInputChatOwner_(text, target) {
  if (!String(text || '').trim()) throw new Error('Teks stok masih kosong.');

  var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = spreadsheet && spreadsheet.getSheetByName('Stok Ayam');
  if (!sheet) throw new Error('Tab Stok Ayam tidak ditemukan.');

  var initialColumn = botApiTargetColumn_(target, false);
  var isAdditional = initialColumn !== 4;
  var aliases = botApiAliases_();
  var skipped = [];
  var changedByRow = {};
  var lines = String(text).split(/\r?\n/);
  var lock = LockService.getDocumentLock();
  lock.waitLock(15000);

  try {
    lines.forEach(function(line) {
      var trimmed = line.trim();
      if (!trimmed) return;
      if (/^tambahan\s*:?$/i.test(trimmed)) {
        isAdditional = true;
        return;
      }

      var parsed = botApiParseLine_(trimmed, aliases);
      if (!parsed) {
        skipped.push(trimmed);
        return;
      }

      var column = botApiTargetColumn_(target, isAdditional);
      var cell = sheet.getRange(parsed.entry.row, column);
      if (column === 4 || column === 9 || column === 15) {
        cell.setValue(parsed.quantity);
      } else {
        var total = botApiNumber_(cell.getValue()) + parsed.quantity;
        cell.setValue(total);
        var time = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'HH:mm');
        var historyLine = time + ': +' + parsed.quantity + ' (total ' + total + ')';
        var existingNote = cell.getNote();
        cell.setNote(existingNote ? existingNote + '\n' + historyLine : historyLine);
      }

      changedByRow[parsed.entry.row] = {
        item: parsed.entry.item,
        kolom: {
          4: 'Awal S1',
          5: 'Tambah S1',
          7: 'Rusak S1',
          9: 'Akhir S1',
          11: 'Tambah S2',
          13: 'Rusak S2',
          15: 'Akhir S2'
        }[column],
        nilai: botApiNumber_(cell.getValue())
      };
    });
  } finally {
    lock.releaseLock();
  }

  return {
    masuk: Object.keys(changedByRow).map(function(row) { return changedByRow[row]; }),
    dilewati: skipped
  };
}

/**
 * Stub rekap restok.
 * Implementasi final perlu mengembalikan days berurutan lama-ke-baru dengan
 * bentuk { sheetName, dateLabel, dateISO, complete, items, refillables }.
 * Pemetaan isi perlu disambungkan ke sumber data yang dipakai WebRestok.gs.
 */
function botApiGetRekapRestok_() {
  var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = spreadsheet && spreadsheet.getSheetByName('WebRestok');
  if (!sheet) {
    return { days: [], message: 'Integrasi rekap restok belum tersedia.' };
  }

  return { days: [], message: 'Tab WebRestok ditemukan; pemetaan data hari lengkap perlu disesuaikan.' };
}
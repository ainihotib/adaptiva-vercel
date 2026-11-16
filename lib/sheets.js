// ============================================================
// lib/sheets.js — Jembatan ke Google Sheets dari Vercel.
//
// Data ADAPTIVA TETAP di Google Spreadsheet yang sama seperti sekarang
// (tidak ada migrasi data). Yang berubah hanya CARA mengaksesnya:
// dulu lewat SpreadsheetApp (bawaan Apps Script), sekarang lewat
// Google Sheets API v4 pakai sebuah Service Account.
//
// Env var yang WAJIB diisi di pengaturan Vercel (lihat panduan setup):
//   GOOGLE_SERVICE_ACCOUNT_EMAIL   — email service account
//   GOOGLE_SERVICE_ACCOUNT_KEY     — private key service account (format PEM)
//   ADAPTIVA_SPREADSHEET_ID        — ID spreadsheet DB_ADAPTIVA (dari URL-nya)
// ============================================================

const { google } = require('googleapis');

let _sheetsClient = null;

function getAuthClient() {
  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  const rawKey = process.env.GOOGLE_SERVICE_ACCOUNT_KEY;
  if (!email || !rawKey) {
    throw new Error('GOOGLE_SERVICE_ACCOUNT_EMAIL / GOOGLE_SERVICE_ACCOUNT_KEY belum diatur di Environment Variables Vercel.');
  }
  // Private key yang ditempel di Vercel biasanya baris barunya jadi "\n" literal — dikembalikan jadi baris baru asli.
  const key = rawKey.replace(/\\n/g, '\n');
  return new google.auth.JWT(email, null, key, ['https://www.googleapis.com/auth/spreadsheets']);
}

function getSheetsClient() {
  if (_sheetsClient) return _sheetsClient;
  const auth = getAuthClient();
  _sheetsClient = google.sheets({ version: 'v4', auth });
  return _sheetsClient;
}

function getSpreadsheetId() {
  const id = process.env.ADAPTIVA_SPREADSHEET_ID;
  if (!id) throw new Error('ADAPTIVA_SPREADSHEET_ID belum diatur di Environment Variables Vercel.');
  return id;
}

// Definisi sheet & header — SAMA PERSIS dengan SHEET_DEFS di Kode.gs lama,
// supaya kompatibel dengan data yang sudah ada.
const SHEET_DEFS = {
  Users: ['ID', 'Email', 'Nama', 'Peran', 'Sekolah', 'Status', 'PeranPreview', 'Sapaan'],
  Kelas: ['ID', 'GuruEmail', 'NamaKelas', 'Fase', 'TahunAjaran'],
  Siswa: ['ID', 'KelasID', 'Nama', 'JenisKelamin', 'NoAbsen', 'NIS'],
  AsesmenDiagnostik: ['ID', 'KelasID', 'Judul', 'StatusAktif', 'Tanggal', 'Token'],
  SoalAsesmen: ['ID', 'AsesmenID', 'ButirSoal', 'JenisInstrumen', 'OpsiJSON', 'Bagian', 'Dimensi', 'KunciJawaban'],
  BankSoalAsesmen: ['ID', 'JenisInstrumen', 'Bagian', 'Dimensi', 'ButirSoal', 'OpsiJSON', 'KunciJawaban', 'Materi'],
  ResponAsesmen: ['ID', 'SiswaID', 'AsesmenID', 'JawabanJSON', 'Waktu'],
  ProfilSiswa: ['SiswaID', 'SkorKesiapan', 'KategoriKesiapan', 'BagianGap', 'SkorMinatTotal', 'KategoriMinat',
                'SubdimensiMinatJSON', 'GayaDominan', 'GayaPendukung', 'SubdimensiGayaJSON', 'Diperbarui'],
  KelompokBelajar: ['ID', 'KelasID', 'AsesmenID', 'NamaKelompok', 'AnggotaJSON', 'Karakteristik', 'StrategiUmum',
                    'OpsiDiferensiasiJSON', 'RekomendasiJSON'],
  CP_TP: ['ID', 'KelasID', 'Fase', 'TeksCP', 'TPJson'],
  Diferensiasi: ['ID', 'KelompokID', 'TPID', 'Konten', 'Proses', 'Produk'],
  ScaffoldingPlan: ['ID', 'KelompokID', 'TPID', 'Level1', 'Level2', 'Level3', 'Level4'],
  ModulAjar: ['ID', 'GuruEmail', 'KelasID', 'Mapel', 'Materi', 'JenisTemplate', 'TPIdsJson',
              'KontenJson', 'Status', 'FileDocUrl', 'FilePdfUrl', 'ValidatorEmail', 'CatatanValidasi', 'Tanggal'],
  LogValidasi: ['ID', 'ModulID', 'ValidatorEmail', 'Status', 'Catatan', 'Tanggal'],
  BankCPTP_IPAS: ['ID', 'Fase', 'TeksCP', 'TPJson'],
  BankStrategiDiferensiasi: ['ID', 'Dimensi', 'TingkatKesiapan', 'Deskripsi'],
  AppConfig: ['Key', 'Value'],
  // Modul Observasi & Jurnal Kelas (dibuat otomatis oleh ensureSheet bila belum ada)
  JadwalObservasi: ['ID', 'GuruEmail', 'GuruNama', 'KelasID', 'KelasNama', 'Tanggal', 'PertemuanKe', 'Materi',
                    'ObserverEmail', 'ObserverNama', 'Status', 'Dibuat'],
  Observasi: ['ID', 'JadwalID', 'ObserverEmail', 'IdentitasJson', 'ChecklistJson', 'RubrikJson', 'PerbandinganJson',
              'CatatanUmum', 'JurnalAJson', 'Status', 'Diperbarui'],
  PenilaianDiriGuru: ['ID', 'JadwalID', 'GuruEmail', 'ChecklistJson', 'RubrikJson', 'JurnalBJson', 'Status', 'Diperbarui', 'JurnalID'],
  // Jurnal harian guru (diisi mandiri setiap selesai pembelajaran, tanpa menunggu jadwal observasi)
  JurnalGuru: ['ID', 'GuruEmail', 'KelasID', 'KelasNama', 'Tanggal', 'PertemuanKe', 'Materi', 'CatatanPelaksanaan', 'JurnalBJson', 'Status', 'Dibuat', 'Diperbarui'],
  TargetObservasi: ['ID', 'GuruEmail', 'TotalPertemuan', 'Semester', 'Diperbarui']
};

// Cache ringan untuk sheet yang sama dalam waktu dekat. PENTING: variabel ini
// hidup selama satu "warm instance" Vercel, yang BISA dipakai ulang untuk
// beberapa permintaan HTTP yang berbeda (bukan cuma satu permintaan saja).
// Karena itu cache ini diberi batas waktu (TTL) singkat — supaya kalau ada
// permintaan tulis (addRecord/addRecords/dst) yang kebetulan diproses oleh
// instance server LAIN, instance ini tidak terus-menerus menyajikan data
// basi/kosong ke permintaan publik berikutnya (ini akar penyebab bug
// "Asesmen ini belum memiliki soal" padahal datanya sudah lengkap di Sheet).
const CACHE_TTL_MS = 5000;
// Data acuan yang jarang berubah (bank soal) boleh dicache lebih lama supaya halaman cepat.
// Users dibaca di hampir setiap permintaan (cek sesi/peran), jadi dicache lebih lama
// untuk menghemat kuota baca Google Sheets (batas default 60 baca/menit per akun layanan).
const CACHE_TTL_LONG = { BankSoalAsesmen: 60000, Users: 30000, AppConfig: 30000 };
let _rowsCache = {};
const _inflight = {};

function clearCache() { _rowsCache = {}; }

function _adalahGalatKuota(e) {
  const m = String((e && (e.message || e.code)) || '');
  return /quota|rate limit|RESOURCE_EXHAUSTED|429/i.test(m);
}

async function readSheetRaw(sheetName) {
  const cached = _rowsCache[sheetName];
  if (cached && (Date.now() - cached.ts) < (CACHE_TTL_LONG[sheetName] || CACHE_TTL_MS)) return cached.rows;
  // Permintaan baca yang sama dan sedang berjalan digabung (hemat kuota saat banyak pengguna serentak).
  if (_inflight[sheetName]) return _inflight[sheetName];
  _inflight[sheetName] = (async () => {
    const sheets = getSheetsClient();
    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await sheets.spreadsheets.values.get({ spreadsheetId: getSpreadsheetId(), range: sheetName });
        const rows = res.data.values || [];
        _rowsCache[sheetName] = { rows, ts: Date.now() };
        return rows;
      } catch (e) {
        lastErr = e;
        if (!_adalahGalatKuota(e)) throw e;
        // Kuota habis: pakai data lama bila ada (lebih baik sedikit basi daripada gagal login), atau coba lagi sebentar.
        if (cached) return cached.rows;
        await new Promise(r => setTimeout(r, 1200 * (attempt + 1)));
      }
    }
    throw lastErr;
  })().finally(() => { delete _inflight[sheetName]; });
  return _inflight[sheetName];
}

function rowsToObjects(rows) {
  if (!rows.length) return [];
  const headers = rows[0];
  return rows.slice(1).map(row => {
    const obj = {};
    headers.forEach((h, i) => { obj[h] = row[i] !== undefined ? row[i] : ''; });
    return obj;
  }).filter(o => Object.values(o).some(v => v !== ''));
}

// Membuat tab beserta baris judul bila belum ada (sekali per instance server).
const _ensured = {};
async function ensureSheet(sheetName) {
  if (_ensured[sheetName]) return;
  const headers = SHEET_DEFS[sheetName];
  if (!headers) throw new Error('Sheet tidak dikenal: ' + sheetName);
  const sheets = getSheetsClient();
  const meta = await sheets.spreadsheets.get({ spreadsheetId: getSpreadsheetId(), fields: 'sheets.properties.title' });
  const ada = meta.data.sheets.some(sh => sh.properties.title === sheetName);
  if (!ada) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: getSpreadsheetId(),
      requestBody: { requests: [{ addSheet: { properties: { title: sheetName } } }] }
    });
    await sheets.spreadsheets.values.update({
      spreadsheetId: getSpreadsheetId(), range: `${sheetName}!A1`, valueInputOption: 'RAW',
      requestBody: { values: [headers] }
    });
    clearCache();
  }
  else {
    // Migrasi aditif: tambahkan kolom baru di ujung header bila definisi sheet bertambah
    // (tidak menghapus atau menggeser kolom yang sudah ada).
    const h = await sheets.spreadsheets.values.get({ spreadsheetId: getSpreadsheetId(), range: `${sheetName}!1:1` });
    const ada = (h.data.values && h.data.values[0]) || [];
    if (ada.length && ada.length < headers.length && ada.every((v, i) => v === headers[i])) {
      await sheets.spreadsheets.values.update({
        spreadsheetId: getSpreadsheetId(), range: `${sheetName}!${_kolom(ada.length + 1)}1`, valueInputOption: 'RAW',
        requestBody: { values: [headers.slice(ada.length)] }
      });
      clearCache();
    }
  }
  _ensured[sheetName] = true;
}
// Tab modul Observasi/Jurnal ditulis apa adanya (RAW) agar tanggal "2026-11-17" tidak diubah
// Google Sheets menjadi format tanggal lokal dan teks tidak diperlakukan sebagai rumus.
const _TAB_RAW = { JadwalObservasi: 1, Observasi: 1, PenilaianDiriGuru: 1, TargetObservasi: 1, JurnalGuru: 1 };
function _modeTulis(sheetName) { return _TAB_RAW[sheetName] ? 'RAW' : 'USER_ENTERED'; }
function _kolom(n) { let s = ''; while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; }

async function getAllData(sheetName) {
  const rows = await readSheetRaw(sheetName);
  return rowsToObjects(rows);
}

async function findOne(sheetName, field, value) {
  const all = await getAllData(sheetName);
  return all.find(o => String(o[field]) === String(value)) || null;
}

async function findMany(sheetName, field, value) {
  const all = await getAllData(sheetName);
  return all.filter(o => String(o[field]) === String(value));
}

async function addRecord(sheetName, recordObj) {
  const headers = SHEET_DEFS[sheetName];
  if (!headers) throw new Error('Sheet tidak dikenal: ' + sheetName);
  const sheets = getSheetsClient();
  const row = headers.map(h => (recordObj[h] !== undefined ? recordObj[h] : ''));
  await sheets.spreadsheets.values.append({
    spreadsheetId: getSpreadsheetId(),
    range: sheetName,
    valueInputOption: _modeTulis(sheetName),
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [row] }
  });
  clearCache();
  return recordObj;
}

// Seperti addRecord, tapi menulis BANYAK baris sekaligus dalam SATU panggilan
// API (bukan satu-per-satu dalam loop) — lebih cepat dan tidak berisiko
// "terpotong di tengah jalan" kalau jumlah barisnya banyak (mis. import soal
// dari Bank Soal puluhan butir sekaligus).
async function addRecords(sheetName, recordObjs) {
  if (!recordObjs.length) return [];
  const headers = SHEET_DEFS[sheetName];
  if (!headers) throw new Error('Sheet tidak dikenal: ' + sheetName);
  const sheets = getSheetsClient();
  const rows = recordObjs.map(recordObj => headers.map(h => (recordObj[h] !== undefined ? recordObj[h] : '')));
  await sheets.spreadsheets.values.append({
    spreadsheetId: getSpreadsheetId(),
    range: sheetName,
    valueInputOption: _modeTulis(sheetName),
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: rows }
  });
  clearCache();
  return recordObjs;
}

async function _findRowIndexByField(sheetName, field, value) {
  const rows = await readSheetRaw(sheetName);
  const headers = rows[0] || SHEET_DEFS[sheetName];
  const col = headers.indexOf(field);
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][col]) === String(value)) return { rowNumber: i + 1, headers };
  }
  return null;
}

async function updateRecord(sheetName, recordObj) {
  const found = await _findRowIndexByField(sheetName, 'ID', recordObj.ID);
  if (!found) throw new Error('Data dengan ID ' + recordObj.ID + ' tidak ditemukan di ' + sheetName + '.');
  const headers = SHEET_DEFS[sheetName] || found.headers;
  const sheets = getSheetsClient();
  const row = headers.map(h => (recordObj[h] !== undefined ? recordObj[h] : ''));
  await sheets.spreadsheets.values.update({
    spreadsheetId: getSpreadsheetId(),
    range: `${sheetName}!A${found.rowNumber}`,
    valueInputOption: _modeTulis(sheetName),
    requestBody: { values: [row] }
  });
  clearCache();
  return recordObj;
}

// Untuk sheet yang kunci barisnya BUKAN kolom 'ID' (mis. ProfilSiswa pakai 'SiswaID') —
// update baris yang cocok bila sudah ada, atau tambah baris baru bila belum ada.
async function upsertByField(sheetName, keyField, recordObj) {
  const found = await _findRowIndexByField(sheetName, keyField, recordObj[keyField]);
  const headers = SHEET_DEFS[sheetName];
  const sheets = getSheetsClient();
  const row = headers.map(h => (recordObj[h] !== undefined ? recordObj[h] : ''));
  if (found) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: getSpreadsheetId(),
      range: `${sheetName}!A${found.rowNumber}`,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [row] }
    });
  } else {
    await sheets.spreadsheets.values.append({
      spreadsheetId: getSpreadsheetId(),
      range: sheetName,
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values: [row] }
    });
  }
  clearCache();
  return recordObj;
}

// Seperti upsertByField, tapi untuk BANYAK baris sekaligus dalam SATU-DUA
// panggilan API (bukan satu baca+satu tulis per baris dalam loop) — dipakai
// oleh "Hitung Ulang Semua Profil" supaya tetap aman dari limit kuota Google
// Sheets walau jumlah siswanya banyak (mis. 30-35 siswa per kelas).
async function upsertManyByField(sheetName, keyField, recordObjs) {
  if (!recordObjs.length) return [];
  const headers = SHEET_DEFS[sheetName];
  if (!headers) throw new Error('Sheet tidak dikenal: ' + sheetName);
  const sheets = getSheetsClient();
  const rows = await readSheetRaw(sheetName);
  const existingHeaders = rows[0] || headers;
  const col = existingHeaders.indexOf(keyField);
  const rowNumberByKey = {};
  for (let i = 1; i < rows.length; i++) {
    rowNumberByKey[String(rows[i][col])] = i + 1;
  }

  const updateData = [];
  const toAppend = [];
  recordObjs.forEach(recordObj => {
    const key = String(recordObj[keyField]);
    const row = headers.map(h => (recordObj[h] !== undefined ? recordObj[h] : ''));
    if (rowNumberByKey[key]) {
      updateData.push({ range: `${sheetName}!A${rowNumberByKey[key]}`, values: [row] });
    } else {
      toAppend.push(row);
    }
  });

  if (updateData.length) {
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: getSpreadsheetId(),
      requestBody: { valueInputOption: 'USER_ENTERED', data: updateData }
    });
  }
  if (toAppend.length) {
    await sheets.spreadsheets.values.append({
      spreadsheetId: getSpreadsheetId(),
      range: sheetName,
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values: toAppend }
    });
  }
  clearCache();
  return recordObjs;
}

async function deleteRecord(sheetName, id) {
  const found = await _findRowIndexByField(sheetName, 'ID', id);
  if (!found) return false;
  const sheets = getSheetsClient();
  // Butuh sheetId numerik (bukan nama) untuk batchUpdate deleteDimension.
  const meta = await sheets.spreadsheets.get({ spreadsheetId: getSpreadsheetId() });
  const sheetMeta = meta.data.sheets.find(s => s.properties.title === sheetName);
  if (!sheetMeta) throw new Error('Sheet tidak ditemukan: ' + sheetName);
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: getSpreadsheetId(),
    requestBody: {
      requests: [{
        deleteDimension: {
          range: {
            sheetId: sheetMeta.properties.sheetId,
            dimension: 'ROWS',
            startIndex: found.rowNumber - 1,
            endIndex: found.rowNumber
          }
        }
      }]
    }
  });
  clearCache();
  return true;
}

async function getConfig(key) {
  const row = await findOne('AppConfig', 'Key', key);
  return row ? row.Value : null;
}

async function setConfig(key, value) {
  // AppConfig tidak punya kolom ID: kuncinya adalah 'Key'
  return upsertByField('AppConfig', 'Key', { Key: key, Value: value });
}

// Hapus banyak baris sekaligus berdasarkan satu field (mis. semua SoalAsesmen
// milik satu AsesmenID) — menulis ulang sheet dalam satu kali operasi, setara
// dengan hapusSemuaSoalAsesmen() versi GAS lama.
async function deleteManyByField(sheetName, field, value) {
  const sheets = getSheetsClient();
  const rows = await readSheetRaw(sheetName);
  if (!rows.length) return 0;
  const headers = rows[0];
  const col = headers.indexOf(field);
  const sisa = rows.slice(1).filter(r => String(r[col]) !== String(value));
  const dihapus = (rows.length - 1) - sisa.length;
  if (dihapus === 0) return 0;
  await sheets.spreadsheets.values.clear({ spreadsheetId: getSpreadsheetId(), range: sheetName });
  await sheets.spreadsheets.values.update({
    spreadsheetId: getSpreadsheetId(),
    range: `${sheetName}!A1`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [headers, ...sisa] }
  });
  clearCache();
  return dihapus;
}

module.exports = {
  SHEET_DEFS, clearCache, ensureSheet, getAllData, findOne, findMany,
  addRecord, addRecords, updateRecord, upsertByField, upsertManyByField, deleteRecord, deleteManyByField,
  getConfig, setConfig
};

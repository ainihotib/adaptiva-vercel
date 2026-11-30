// ============================================================
// lib/modulajar.js — Generator Modul Ajar (AI/Gemini) + alur Validasi.
// CATATAN ARSITEKTUR: isi/konten Modul Ajar (teks hasil AI) dibuat & disimpan
// di SINI (Vercel). Tombol "Download Word/PDF" (eksporModulAjarKeDokumen)
// SENGAJA TETAP di Google Apps Script (lihat lib/README atau catatan di
// api/rpc.js) karena memakai DocumentApp yang hanya ada di Apps Script.
//
// PERUBAHAN PERILAKU KECIL vs versi lama: dulu saat Kepsek "Setuju"-kan
// validasi, dokumen Word/PDF langsung otomatis ter-generate di baliknya.
// Sekarang (karena pembuatan dokumen ada di sistem terpisah/GAS), proses
// itu TIDAK lagi otomatis — guru tinggal klik tombol "Download Word/PDF"
// seperti biasa setelah modul tervalidasi. Fungsinya tetap sama, cuma
// waktunya jadi manual satu klik, bukan otomatis.
// ============================================================

const { randomUUID } = require('crypto');
const sheets = require('./sheets');
const auth = require('./auth');
const { getCPTPByKelas } = require('./kelompok');
const { getKelompokBelajar, getDiferensiasiByKelas: _getDif, getScaffoldingByKelas: _getScaf } = require('./kelompok');

function ok(data, message) { return { success: true, data, message: message || 'OK' }; }
function fail(message) { return { success: false, data: null, message }; }
function safeParseJSON(str, fallback) { try { return str ? JSON.parse(str) : fallback; } catch (e) { return fallback; } }
function nowStr() { return new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Jakarta' }).replace('T', ' '); }

const TEMPLATE_JENIS = { PEMBELAJARAN_MENDALAM: 'Pembelajaran Mendalam', KURIKULUM_CINTA: 'Kurikulum Berbasis Cinta' };
const MODUL_STATUS = { DRAFT: 'Draft', DIAJUKAN: 'Diajukan', TERVALIDASI: 'Tervalidasi', DIKEMBALIKAN: 'Dikembalikan' };
const TIER_JSON_KEY_ = { Mahir: 'mahir', Berkembang: 'berkembang', PerluPendampingan: 'perluPendampingan' };
const INTI_KELOMPOK_STAGES_ = ['tahapIntiMemahami', 'tahapIntiMengaplikasi', 'tahapIntiMerefleksi'];

function splitKalimat_(teks) {
  if (!teks) return [];
  return String(teks).split(/\r?\n+|(?<=[.;])\s+/).map(s => s.trim()).filter(Boolean);
}

// Jaring pengaman: AI kadang melewatkan/mengosongkan field "kelompok" pada
// salah satu sub-tahap Inti, ATAU menyalin kegiatan yang SAMA PERSIS ke
// beberapa sub-tahap (temuan validator: Memahami = Mengaplikasi =
// Merefleksi). Setelah hasil AI diterima, sub-tahap Inti yang kelompoknya
// kosong ATAU identik dengan sub-tahap sebelumnya untuk kelompok yang sama
// dibangun ulang dari data diferensiasi & scaffolding ASLI milik guru,
// dengan sumber BERBEDA per sub-tahap (bukan disalin sama ke ketiganya):
//   Memahami    <- diferensiasi KONTEN  + scaffolding Modeling/Prompting
//   Mengaplikasi<- diferensiasi PROSES  + scaffolding Prompting/GuidedPractice
//   Merefleksi  <- diferensiasi PRODUK  + scaffolding GuidedPractice/IndependentPractice
const STAGE_FALLBACK_ = {
  tahapIntiMemahami: {
    difUtama: 'diferensiasiKonten', difCadangan: ['diferensiasiProses', 'diferensiasiProduk'],
    scaf: ['scaffoldingModeling', 'scaffoldingPrompting'],
    pembuka: m => 'Siswa mengeksplorasi dan membangun pemahaman awal tentang ' + m + '.'
  },
  tahapIntiMengaplikasi: {
    difUtama: 'diferensiasiProses', difCadangan: ['diferensiasiKonten', 'diferensiasiProduk'],
    scaf: ['scaffoldingPrompting', 'scaffoldingGuidedPractice'],
    pembuka: m => 'Siswa menerapkan pemahamannya melalui praktik/latihan inti tentang ' + m + '.'
  },
  tahapIntiMerefleksi: {
    difUtama: 'diferensiasiProduk', difCadangan: ['diferensiasiProses', 'diferensiasiKonten'],
    scaf: ['scaffoldingGuidedPractice', 'scaffoldingIndependentPractice'],
    pembuka: m => 'Siswa merefleksikan dan menguatkan pemahaman tentang ' + m + '.'
  }
};

function dipakaiGuru_(t) { return t && String(t).indexOf('belum diisi guru') === -1; }

function bangunKegiatanTahap_(stageKey, k, materi) {
  const cfg = STAGE_FALLBACK_[stageKey];
  let sumber = dipakaiGuru_(k[cfg.difUtama]) ? splitKalimat_(k[cfg.difUtama]) : [];
  if (!sumber.length) {
    for (const f of cfg.difCadangan) { if (dipakaiGuru_(k[f])) { sumber = splitKalimat_(k[f]); break; } }
  }
  const kegiatan = [cfg.pembuka(materi || 'materi ini')].concat(sumber);
  if (!sumber.length) kegiatan.push('Kegiatan menyesuaikan karakteristik kelompok ' + k.nama + ': ' + (k.karakteristik || '-') + '.');
  const scaffolding = cfg.scaf.map(f => k[f]).filter(Boolean)
    .reduce((acc, t) => acc.concat(splitKalimat_(t)), []);
  return { kegiatan, scaffolding };
}

function sigKegiatan_(obj) {
  return ((obj && Array.isArray(obj.kegiatan)) ? obj.kegiatan : [])
    .map(t => String(t).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()).filter(Boolean).join('|');
}

function ensureKelompokTerisi_(pertemuanList, kelompokData, materi) {
  (pertemuanList || []).forEach(p => {
    (kelompokData || []).forEach(k => {
      const key = TIER_JSON_KEY_[k.nama] || k.nama.toLowerCase();
      const sudahAda = [];
      INTI_KELOMPOK_STAGES_.forEach(stageKey => {
        p[stageKey] = p[stageKey] || {};
        const tahap = p[stageKey];
        tahap.kelompok = (tahap.kelompok && typeof tahap.kelompok === 'object') ? tahap.kelompok : {};
        const existing = tahap.kelompok[key];
        const kosong = !existing || !Array.isArray(existing.kegiatan) || existing.kegiatan.filter(Boolean).length === 0;
        const duplikat = !kosong && sudahAda.indexOf(sigKegiatan_(existing)) !== -1;
        if (kosong || duplikat) {
          tahap.kelompok[key] = bangunKegiatanTahap_(stageKey, k, materi);
        }
        sudahAda.push(sigKegiatan_(tahap.kelompok[key]));
      });
    });
  });
}

// ============================================================
// CATATAN PERFORMA: dulu buildModulAjarPrompt() generate SEMUA pertemuan +
// semua bagian lain (rubrik, instrumen, dst) dalam SATU panggilan Gemini.
// Untuk materi dengan banyak kelompok/pertemuan, responsnya jadi besar dan
// makin sering melebihi batas waktu function Vercel (60 detik di paket
// Hobby) — klien menerima "Failed to fetch" karena koneksi diputus paksa.
// Supaya tetap muat di bawah 60 detik TANPA perlu upgrade paket Vercel,
// permintaan dipecah jadi beberapa panggilan Gemini yang lebih kecil dan
// dijalankan PARALEL (Promise.all): satu panggilan untuk "meta" (identitas,
// rubrik, instrumen, dst — tidak bergantung pertemuan), dan satu panggilan
// terpisah PER PERTEMUAN (bagian Awal/Inti/Penutup). Hasilnya digabung lagi
// di generateModulAjar(). Lihat buildMetaPrompt_ & buildPertemuanPrompt_.
// ============================================================

function buildMetaPrompt_(d) {
  const judulTemplate = d.jenisTemplate === TEMPLATE_JENIS.KURIKULUM_CINTA
    ? 'MODUL AJAR PEMBELAJARAN MENDALAM (KURIKULUM BERBASIS CINTA)'
    : 'MODUL AJAR PEMBELAJARAN MENDALAM';
  return [
    'Anda adalah perancang kurikulum sekaligus guru ahli IPAS SD/MI di Indonesia, yang biasa menulis Modul Ajar/RPP yang RAPI, KONKRET, DAN SPESIFIK pada materi — bukan kalimat umum yang bisa dipakai untuk topik apa saja.',
    'Susun BAGIAN IDENTITAS & PENUNJANG dari sebuah ' + judulTemplate + ' (BUKAN langkah-langkah pembelajaran per pertemuan — itu dibuat terpisah) berdasarkan data berikut, dan kembalikan HASIL HANYA dalam format JSON (tanpa markdown, tanpa penjelasan tambahan) dengan struktur persis seperti contoh di bawah.',
    '',
    'DATA:',
    'Jenjang: ' + (d.jenjang || 'SD/MI'),
    'Sekolah: ' + d.sekolah, 'Kepala Sekolah: ' + (d.namaKepsek || '-') + ' (NIP: ' + (d.nipKepsek || '-') + ')',
    'Guru Mapel: ' + d.guru + ' (NIP: ' + (d.nipGuru || '-') + ')', 'Tahun Pelajaran: ' + (d.tahunPelajaran || '-') + ', Semester: ' + (d.semester || '-'),
    'Kelas/Fase: ' + d.kelas + ' / ' + d.fase,
    'Mapel: ' + d.mapel, 'Materi: ' + d.materi,
    'Model Pembelajaran: ' + (d.modelPembelajaran || '-'),
    'Alokasi Waktu: ' + (d.alokasiWaktu || '-') + ', Jumlah Pertemuan: ' + d.jumlahPertemuan + ', Jumlah Sesi per pertemuan: ' + d.jumlahSesi,
    (d.dimensiProfilLulusan && d.dimensiProfilLulusan.length ? 'Dimensi Profil Lulusan yang disasar: ' + d.dimensiProfilLulusan.join(', ') : ''),
    'Tujuan Pembelajaran (TP) yang dipilih (SELURUHNYA, lintas semua pertemuan): ' + JSON.stringify(d.tp),
    (d.jenisTemplate === TEMPLATE_JENIS.KURIKULUM_CINTA && d.kurikulumCintaTopik && d.kurikulumCintaTopik.length
      ? 'Topik Kurikulum Cinta yang dipilih guru untuk diinsersikan: ' + d.kurikulumCintaTopik.join(', ') : ''),
    '',
    'KETENTUAN PENTING:',
    '1. Gunakan bahasa Indonesia baku, konkret, dan sesuai konteks ' + (d.jenjang || 'SD/MI') + ' serta nama sekolah/guru di atas.',
    (d.jenisTemplate === TEMPLATE_JENIS.KURIKULUM_CINTA ? '2. Sisipkan nilai adab dan penguatan karakter Islami secara wajar pada Pemahaman Bermakna dan Refleksi, khususnya merujuk topik Kurikulum Cinta yang dipilih di atas.' : '2. Ikuti prinsip Pembelajaran Mendalam (mindful, meaningful, joyful) secara konsisten.'),
    '3. Isi "informasiUmum" persis dengan data identitas dokumen di atas (jangan dikosongkan/dikarang). Jika Kurikulum Berbasis Cinta, isi juga "topikKurikulumCinta" dengan menyalin ulang PERSIS daftar "Topik Kurikulum Cinta yang dipilih guru" di atas (jangan diubah/ditambah).',
    '4. "lintasDisiplinIlmu", "kemitraanPembelajaran", "lingkunganPembelajaran", "pemanfaatanDigital" HARUS berisi 2-3 poin KONKRET dan relevan dengan Materi "' + d.materi + '" (sebutkan mapel lain yang relevan, pihak/tempat spesifik, media digital yang masuk akal dipakai di ' + (d.jenjang || 'SD/MI') + ') — jangan diisi tanda "-".',
    '5. "asesmenDiagnostikNonKognitif" WAJIB 5 pertanyaan Ya/Tidak yang relevan dengan Materi "' + d.materi + '" (bukan pertanyaan umum seperti "apa kabar hari ini").',
    (d.dimensiProfilLulusan && d.dimensiProfilLulusan.length
      ? '6. "instrumenKarakter" WAJIB berisi SATU entri untuk SETIAP Dimensi Profil Lulusan yang disasar di atas (urutan sama), masing-masing dengan 2 "indikator" perilaku KONKRET dan teramati terkait Materi "' + d.materi + '" (bukan indikator umum).'
      : '6. "instrumenKarakter" boleh dikosongkan ([]) karena tidak ada Dimensi Profil Lulusan yang disasar.'),
    (d.dimensiProfilLulusan && d.dimensiProfilLulusan.length
      ? '6b. "alasanDimensiProfilLulusan" WAJIB satu paragraf (3-5 kalimat) menjelaskan alasan pemilihan SETIAP Dimensi Profil Lulusan di atas, dikaitkan KONKRET dengan Materi "' + d.materi + '" (format seperti: "Dimensi ... dipilih karena ...; Dimensi ... dipilih karena ...").'
      : '6b. "alasanDimensiProfilLulusan" boleh dikosongkan ("") karena tidak ada Dimensi Profil Lulusan yang disasar.'),
    (d.jenisTemplate === TEMPLATE_JENIS.KURIKULUM_CINTA && d.kurikulumCintaTopik && d.kurikulumCintaTopik.length
      ? '6c. "nilaiCintaDitanamkan" WAJIB berisi SATU entri untuk SETIAP Topik Kurikulum Cinta yang dipilih guru di atas (urutan sama), masing-masing dengan "penjelasan" KONKRET bagaimana nilai cinta itu ditanamkan/ditumbuhkan lewat pembelajaran Materi "' + d.materi + '" ini.'
      : '6c. "nilaiCintaDitanamkan" boleh dikosongkan ([]).'),
    (d.jenisTemplate === TEMPLATE_JENIS.KURIKULUM_CINTA && d.kurikulumCintaTopik && d.kurikulumCintaTopik.length
      ? '6d. "instrumenPancaCinta" WAJIB berisi SATU entri untuk SETIAP Topik Kurikulum Cinta yang dipilih guru di atas (urutan sama, field "topik" disalin persis), masing-masing dengan 2 "indikator" perilaku KONKRET dan teramati pada murid terkait Materi "' + d.materi + '" (bukan indikator umum).'
      : '6d. "instrumenPancaCinta" boleh dikosongkan ([]).'),
    '7. "rubrikPengetahuan" dan "rubrikKeterampilan" WAJIB masing-masing punya 3-4 "aspek" penilaian yang SPESIFIK untuk Materi "' + d.materi + '" (bukan aspek generik seperti "Pemahaman Konsep" tanpa konteks — tulis mis. "Identifikasi Fungsi Panca Indra"), dan "pedomanSkor" berisi deskriptor konkret berjenjang skor4 (Sangat Baik) → skor1 (Kurang) untuk tiap aspek tersebut.',
    '8. "refleksiSiswa" berisi 3 pertanyaan reflektif yang ramah anak dan terkait langsung dengan Materi "' + d.materi + '". "refleksiGuru" berisi 2-3 pertanyaan reflektif untuk guru sendiri terkait pelaksanaan pembelajaran Materi "' + d.materi + '".',
    '9. "topikPembelajaran" adalah judul menarik & konkret untuk keseluruhan rangkaian pembelajaran Materi "' + d.materi + '" (bukan generik). "pemahamanBermakna" satu paragraf. "pertanyaanPemantik" 2-3 pertanyaan pemantik konkret terkait Materi. "asesmen" berisi {"awal","proses","akhir"} — masing-masing 1 kalimat teknik asesmen yang relevan dengan Materi.',
    '',
    'FORMAT JSON OUTPUT (ikuti struktur ini persis):',
    '{',
    '  "informasiUmum": {"sekolah":"...","kepalaSekolah":"...","nipKepalaSekolah":"...","guru":"...","nipGuru":"...","tahunPelajaran":"...","semester":"...","kelas":"...","fase":"...","mapel":"IPAS","materi":"...","modelPembelajaran":"...","alokasiWaktu":"...","dimensiProfilLulusan":["..."],"topikKurikulumCinta":["..."]},',
    '  "alasanDimensiProfilLulusan": "...",',
    '  "nilaiCintaDitanamkan": [ {"topik":"...", "penjelasan":"..."} ],',
    '  "lintasDisiplinIlmu": ["..."], "kemitraanPembelajaran": ["..."], "lingkunganPembelajaran": ["..."], "pemanfaatanDigital": ["..."],',
    '  "topikPembelajaran": "...",',
    '  "pemahamanBermakna": "...",',
    '  "pertanyaanPemantik": ["..."],',
    '  "asesmen": {"awal":"...","proses":"...","akhir":"..."},',
    '  "asesmenDiagnostikNonKognitif": ["...","...","...","...","..."],',
    '  "instrumenKarakter": [ {"dimensi":"...", "indikator": ["...","..."]} ],',
    '  "instrumenPancaCinta": [ {"topik":"...", "indikator": ["...","..."]} ],',
    '  "rubrikPengetahuan": {"aspek":["..."], "pedomanSkor":[{"aspek":"...","skor4":"...","skor3":"...","skor2":"...","skor1":"..."}]},',
    '  "rubrikKeterampilan": {"aspek":["..."], "pedomanSkor":[{"aspek":"...","skor4":"...","skor3":"...","skor2":"...","skor1":"..."}]},',
    '  "refleksiGuru": ["..."],',
    '  "refleksiSiswa": ["...","...","..."]',
    '}'
  ].join('\n');
}

function buildPertemuanPrompt_(d, nomor, tpFokus) {
  const kelompokKeysAda = d.kelompok.map(k => TIER_JSON_KEY_[k.nama] || k.nama.toLowerCase());
  return [
    'Anda adalah perancang kurikulum sekaligus guru ahli IPAS SD/MI di Indonesia, yang biasa menulis langkah-langkah pembelajaran yang RAPI, KONKRET, DAN SPESIFIK pada materi — bukan kalimat umum yang bisa dipakai untuk topik apa saja.',
    'Susun langkah-langkah pembelajaran untuk SATU pertemuan (Pertemuan ke-' + nomor + ' dari total ' + d.jumlahPertemuan + ' pertemuan) sebuah Modul Ajar Pembelajaran Mendalam, dan kembalikan HASIL HANYA dalam format JSON (tanpa markdown, tanpa penjelasan tambahan) dengan struktur persis seperti contoh di bawah.',
    '',
    'DATA:',
    'Jenjang: ' + (d.jenjang || 'SD/MI') + ', Mapel: ' + d.mapel + ', Materi: ' + d.materi,
    'Model Pembelajaran: ' + (d.modelPembelajaran || '-'),
    'Alokasi Waktu per pertemuan: ' + (d.alokasiWaktu || '-') + ', Jumlah Sesi: ' + d.jumlahSesi,
    'Tujuan Pembelajaran (TP) yang menjadi FOKUS/PENGUATAN pada pertemuan ke-' + nomor + ' ini: ' + JSON.stringify(tpFokus),
    'Kelompok Belajar yang ADA (hasil pengelompokan berdasarkan kesiapan — HANYA kelompok ini yang boleh dipakai, jangan menambah kelompok lain), beserta rencana Diferensiasi (Konten/Proses/Produk) dan Scaffolding Planner (4 langkah) yang SUDAH DIRANCANG SENDIRI OLEH GURU untuk tiap kelompok — JADIKAN DASAR (jangan mengarang strategi baru di luar rencana guru), tetapi JANGAN disalin utuh ke ketiga sub-tahap — sebar dan jabarkan sesuai peran tiap sub-tahap (lihat ketentuan 3): ' + JSON.stringify(d.kelompok),
    'Key JSON untuk kelompok di atas (urutan sama): ' + JSON.stringify(kelompokKeysAda),
    (d.jenisTemplate === TEMPLATE_JENIS.KURIKULUM_CINTA && d.kurikulumCintaTopik && d.kurikulumCintaTopik.length
      ? 'Topik Kurikulum Cinta yang dipilih guru untuk diinsersikan: ' + d.kurikulumCintaTopik.join(', ') : ''),
    '',
    'KETENTUAN PENTING:',
    '1. "judul" pertemuan menarik & konkret (bukan generik), dan "fokus" menyebutkan TP mana yang menjadi fokus/penguatan pada pertemuan ini (boleh ada penguatan TP dari pertemuan sebelumnya + fokus TP baru di atas, sesuai konteks pertemuan ke-' + nomor + ' dari ' + d.jumlahPertemuan + ').',
    '2. WAJIB punya 5 tahap: tahapAwal, tahapIntiMemahami, tahapIntiMengaplikasi, tahapIntiMerefleksi, tahapPenutup — persis mengikuti kerangka resmi AWAL / INTI (Memahami→Mengaplikasi→Merefleksi) / PENUTUP. Pada tahapIntiMemahami, tahapIntiMengaplikasi, dan tahapIntiMerefleksi, isi field "sintaks" dengan nomor+nama sintaks Model Pembelajaran "' + (d.modelPembelajaran || '-') + '" yang paling sesuai tahap itu (map sintaks modelnya ke 3 sub-tahap ini secara logis — boleh satu sintaks mencakup lebih dari satu sub-tahap). tahapAwal dan tahapPenutup TIDAK perlu field sintaks.',
    '3. DIFERENSIASI & SCAFFOLDING WAJIB MUNCUL DI SELURUH 3 SUB-TAHAP INTI (tahapIntiMemahami, tahapIntiMengaplikasi, tahapIntiMerefleksi) — masing-masing lewat field "kelompok": berisi SATU key untuk SETIAP key pada daftar "Key JSON untuk kelompok di atas" (tidak lebih, tidak kurang — WAJIB diisi, TIDAK BOLEH kosong/hilang). Untuk tiap key, isi {"kegiatan":["...","..."], "scaffolding":["...","..."]}: "kegiatan" adalah ARRAY 3-5 POIN kegiatan konkret berurutan (bukan satu paragraf), diturunkan/dijabarkan langsung dari diferensiasiKonten/diferensiasiProses/diferensiasiProduk kelompok tersebut, disesuaikan dengan fokus sub-tahap itu (Memahami = eksplorasi/membangun pemahaman konsep awal, Mengaplikasi = penerapan/latihan inti, Merefleksi = penguatan/refleksi akhir — jangan mengarang strategi di luar rencana diferensiasi guru), dan "scaffolding" adalah ARRAY 2-4 POIN yang mengikuti urutan scaffoldingModeling, scaffoldingPrompting, scaffoldingGuidedPractice, scaffoldingIndependentPractice milik kelompok itu (lewati level yang kosong, variasikan level yang ditekankan antar sub-tahap). PEMETAAN SUMBER PER SUB-TAHAP: tahapIntiMemahami → jabarkan terutama dari diferensiasiKonten (+ scaffolding Modeling/Prompting); tahapIntiMengaplikasi → terutama dari diferensiasiProses (+ scaffolding Prompting/GuidedPractice); tahapIntiMerefleksi → terutama dari diferensiasiProduk (+ scaffolding GuidedPractice/IndependentPractice). DILARANG KERAS menulis kegiatan yang sama atau hampir sama untuk satu kelompok pada dua sub-tahap berbeda, dan DILARANG menyalin kalimat diferensiasi guru apa adanya: tiap poin harus berupa aktivitas konkret siswa/guru yang khas untuk sub-tahap itu dan menyebut materi "' + d.materi + '" secara spesifik (mis. alat, benda, pertanyaan, atau langkah yang berbeda). Walau begitu tetap konsisten dengan rencana diferensiasi guru. HANYA tahapAwal dan tahapPenutup yang TIDAK dipisah per kelompok (satu kegiatan yang sama untuk seluruh kelas).',
    '4. tahapAwal dan tahapPenutup masing-masing WAJIB punya field "kegiatan" berupa ARRAY 3-5 POIN kegiatan KONKRET berurutan (bukan satu paragraf) sesuai konteks sekolah & materi — sebutkan media/alat spesifik, pertanyaan pemantik, dsb — jangan kalimat umum (field "kegiatan" TIDAK dipakai di tahapIntiMemahami/Mengaplikasi/Merefleksi — ketiganya pakai field "kelompok", lihat poin 3). JANGAN PERNAH menyebut nama guru secara spesifik (mis. "Guru Budi" atau "Bu Siti") — gunakan kata generik "Guru" saja. Setiap tahap (kelimanya) WAJIB punya "prinsip" (satu kalimat, kaitkan dengan prinsip Pembelajaran Mendalam: berkesadaran/bermakna/menggembirakan, DAN kaitkan dengan nilai Panca Cinta yang relevan jika Kurikulum Berbasis Cinta), dan "waktu" (estimasi menit realistis dari Alokasi Waktu di atas, format singkat seperti "10\'"). Ketiga sub-tahap Inti juga wajib punya "sintaks", "prinsip", dan "waktu" di level tahap (selain field "kelompok").',
    '5. Gunakan bahasa Indonesia baku, konkret, dan sesuai konteks ' + (d.jenjang || 'SD/MI') + '.',
    (d.jenisTemplate === TEMPLATE_JENIS.KURIKULUM_CINTA ? '6. Sisipkan nilai adab dan penguatan karakter Islami secara wajar pada "prinsip" tiap tahap, khususnya merujuk topik Kurikulum Cinta yang dipilih di atas.' : '6. Ikuti prinsip Pembelajaran Mendalam (mindful, meaningful, joyful) secara konsisten.'),
    '',
    'FORMAT JSON OUTPUT (ikuti struktur ini persis):',
    '{',
    '  "nomor": ' + nomor + ', "judul": "...", "fokus": "...",',
    '  "tahapAwal": {"kegiatan":["...","..."],"prinsip":"...","waktu":"10\'"},',
    '  "tahapIntiMemahami": {"sintaks":"...","prinsip":"...","waktu":"15\'","kelompok": { "<key_kelompok>": {"kegiatan":["...","..."],"scaffolding":["...","..."]} } },',
    '  "tahapIntiMengaplikasi": {"sintaks":"...","prinsip":"...","waktu":"15\'","kelompok": { "<key_kelompok>": {"kegiatan":["...","..."],"scaffolding":["...","..."]} } },',
    '  "tahapIntiMerefleksi": {"sintaks":"...","prinsip":"...","waktu":"15\'","kelompok": { "<key_kelompok>": {"kegiatan":["...","..."],"scaffolding":["...","..."]} } },',
    '  "tahapPenutup": {"kegiatan":["...","..."],"prinsip":"...","waktu":"10\'"}',
    '}'
  ].join('\n');
}

// Daftar model dicoba berurutan sama seperti versi GAS lama.
const GEMINI_MODEL_FALLBACK = ['gemini-flash-latest', 'gemini-flash-lite-latest'];

// label_ dipakai HANYA untuk penanda di console.log (debug performa di
// Vercel Runtime Logs) — tidak memengaruhi hasil. Lihat PERF_LOG_ di bawah.
function PERF_LOG_(label_, msg) { console.log('[modulajar:' + label_ + '] +' + (Date.now() - PERF_T0_) + 'ms ' + msg); }
let PERF_T0_ = Date.now();

// CATATAN PERFORMA (lanjutan): dari log jejak waktu, ternyata bottleneck
// SEBENARNYA bukan di kode ADAPTIVA, tapi di Gemini API sendiri — model
// "gemini-flash-latest" kadang butuh 40+ detik HANYA untuk membalas error
// 503 (server Gemini sedang kelebihan beban). Logika lama mencoba model
// yang sama sampai 3x berturut-turut (dengan jeda) sebelum pindah ke model
// cadangan — ini membuang waktu yang seharusnya dipakai untuk mencoba
// model lain. Sekarang: SEMUA model di GEMINI_MODEL_FALLBACK dicoba
// BERSAMAAN (paralel) dan dipakai siapa pun yang berhasil duluan
// (Promise.any), dengan batas waktu per percobaan (ABORT_MS) supaya satu
// model yang macet tidak menghabiskan seluruh sisa waktu — kalau ronde
// pertama gagal semua, dicoba lagi (maksimal 2 ronde) selama anggaran
// waktu Vercel (60 detik) masih cukup.
const GEMINI_ABORT_MS = 22000;
const GEMINI_MAX_ROUNDS = 2;

async function geminiFetchOnce_(model, url, body, label_) {
  const tReq0 = Date.now();
  PERF_LOG_(label_, 'mulai fetch ke ' + model);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GEMINI_ABORT_MS);
  let resp;
  try {
    resp = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: controller.signal });
  } catch (err) {
    PERF_LOG_(label_, 'fetch ' + model + ' GAGAL/abort (' + (Date.now() - tReq0) + 'ms): ' + err.message);
    throw Object.assign(new Error('Gemini API (' + model + ') tidak merespons dalam ' + (GEMINI_ABORT_MS / 1000) + ' detik.'), { isQuota: false });
  } finally {
    clearTimeout(timer);
  }
  const code = resp.status;
  PERF_LOG_(label_, 'fetch ' + model + ' selesai, status ' + code + ' (' + (Date.now() - tReq0) + 'ms)');
  if (code === 200) {
    const json = await resp.json();
    const text = json.candidates && json.candidates[0] && json.candidates[0].content.parts[0].text;
    if (!text) throw Object.assign(new Error('Respons AI kosong.'), { isQuota: false });
    PERF_LOG_(label_, 'selesai, panjang respons: ' + text.length + ' karakter');
    return JSON.parse(text);
  }
  const bodyText = await resp.text();
  const isQuota = code === 429 || bodyText.indexOf('RESOURCE_EXHAUSTED') !== -1;
  throw Object.assign(new Error('Gemini API (' + model + ') error (' + code + '): ' + bodyText), { isQuota });
}

async function callGeminiAPI(prompt, label_) {
  label_ = label_ || '?';
  const tKey0 = Date.now();
  const apiKey = await sheets.getConfig('geminiApiKey');
  PERF_LOG_(label_, 'ambil apiKey selesai (' + (Date.now() - tKey0) + 'ms)');
  if (!apiKey) return fail('Gemini API Key belum diatur di menu Pengaturan.');

  const body = JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0.7, responseMimeType: 'application/json' } });
  PERF_LOG_(label_, 'panjang prompt: ' + prompt.length + ' karakter');

  let lastErrors = [];
  for (let round = 1; round <= GEMINI_MAX_ROUNDS; round++) {
    PERF_LOG_(label_, 'mulai ronde ' + round + ' — ' + GEMINI_MODEL_FALLBACK.length + ' model paralel');
    const attempts = GEMINI_MODEL_FALLBACK.map(model => {
      const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent?key=' + apiKey;
      return geminiFetchOnce_(model, url, body, label_);
    });
    try {
      const data = await Promise.any(attempts);
      PERF_LOG_(label_, 'ronde ' + round + ' berhasil, total (' + (Date.now() - tKey0) + 'ms)');
      return ok(data);
    } catch (aggErr) {
      lastErrors = (aggErr.errors || [aggErr]).map(e => e.message);
      const quotaErr = (aggErr.errors || []).find(e => e.isQuota);
      if (quotaErr) {
        return fail('Kuota gratis Gemini API untuk hari ini sudah habis. Tunggu sampai kuota reset (biasanya harian), atau aktifkan billing/upgrade plan di Google AI Studio untuk kuota lebih besar. Detail: ' + quotaErr.message);
      }
      PERF_LOG_(label_, 'ronde ' + round + ' gagal semua: ' + lastErrors.join(' | '));
    }
  }
  return fail('Server Gemini sedang sibuk/lambat merespons (sudah dicoba ' + GEMINI_MAX_ROUNDS + ' kali di semua model). Coba lagi beberapa saat lagi. Detail: ' + lastErrors.join(' | '));
}

async function generateModulAjar(sessionToken, [params]) {
  PERF_T0_ = Date.now();
  PERF_LOG_('main', 'mulai generateModulAjar');
  const user = await auth.requireRole(sessionToken, [auth.ROLE.GURU]);
  PERF_LOG_('main', 'requireRole selesai');
  const kelas = await sheets.findOne('Kelas', 'ID', params.kelasId);
  PERF_LOG_('main', 'findOne Kelas selesai');
  const cptpRes = await getCPTPByKelas(sessionToken, [params.kelasId]);
  PERF_LOG_('main', 'getCPTPByKelas selesai');
  const cptpList = cptpRes.data || [];
  const tpTerpilih = [];
  cptpList.forEach(c => c.TPJson.forEach(tp => { if (params.tpIds.indexOf(tp.id) !== -1) tpTerpilih.push(Object.assign({}, tp, { cp: c.TeksCP, fase: c.Fase })); }));
  if (tpTerpilih.length === 0) return fail('Pilih minimal satu Tujuan Pembelajaran (TP).');

  const kelompokRes = await getKelompokBelajar(sessionToken, [params.kelasId, params.asesmenId]);
  PERF_LOG_('main', 'getKelompokBelajar selesai');
  const diferensiasiRes = await _getDif(sessionToken, [params.kelasId]);
  PERF_LOG_('main', 'getDiferensiasiByKelas selesai');
  const scaffoldingRes = await _getScaf(sessionToken, [params.kelasId]);
  PERF_LOG_('main', 'getScaffoldingByKelas selesai');
  const kelompokList = kelompokRes.data || [];
  const diferensiasi = diferensiasiRes.data || [];
  const scaffolding = scaffoldingRes.data || [];

  const dataUntukAI = {
    sekolah: params.namaSekolah || user.Sekolah, guru: params.namaGuru || user.Nama,
    nipGuru: params.nipGuru || '', namaKepsek: params.namaKepsek || '', nipKepsek: params.nipKepsek || '',
    tahunPelajaran: params.tahunPelajaran || '', semester: (new Date().getMonth() + 1) >= 7 ? 'Ganjil' : 'Genap',
    kelas: kelas.NamaKelas, fase: kelas.Fase, jenjang: params.jenjang || 'SD/MI',
    mapel: 'IPAS', materi: params.materi, jumlahPertemuan: params.jumlahPertemuan, jumlahSesi: params.jumlahSesi,
    alokasiWaktu: params.alokasiWaktu || '', modelPembelajaran: params.modelPembelajaran || '',
    dimensiProfilLulusan: params.dimensiProfilLulusan || [], tp: tpTerpilih,
    kelompok: kelompokList.map(k => {
      const dif = diferensiasi.find(d => d.KelompokID === k.ID) || {};
      const scaf = scaffolding.find(s => s.KelompokID === k.ID) || {};
      return {
        nama: k.NamaKelompok, jumlahSiswa: k.anggota.length, karakteristik: k.Karakteristik,
        diferensiasiKonten: dif.Konten || '(belum diisi guru — gunakan strategi umum sesuai karakteristik kelompok)',
        diferensiasiProses: dif.Proses || '(belum diisi guru — gunakan strategi umum sesuai karakteristik kelompok)',
        diferensiasiProduk: dif.Produk || '(belum diisi guru — gunakan strategi umum sesuai karakteristik kelompok)',
        scaffoldingModeling: scaf.Level1 || '', scaffoldingPrompting: scaf.Level2 || '',
        scaffoldingGuidedPractice: scaf.Level3 || '', scaffoldingIndependentPractice: scaf.Level4 || ''
      };
    }),
    jenisTemplate: params.jenisTemplate, kurikulumCintaTopik: params.kurikulumCintaTopik || []
  };

  // Pecah TP ke tiap pertemuan (round-robin sederhana) supaya tiap panggilan
  // AI per-pertemuan tahu TP mana yang jadi fokusnya — tanpa ini, memecah
  // panggilan jadi paralel akan membuat AI tidak tahu pembagian TP antar
  // pertemuan (lihat catatan performa di atas buildMetaPrompt_).
  const totalPertemuan = Number(dataUntukAI.jumlahPertemuan) || 1;
  const tpPerPertemuan = [];
  for (let i = 0; i < totalPertemuan; i++) {
    let fokus = tpTerpilih.filter((_, idx) => idx % totalPertemuan === i);
    if (!fokus.length) fokus = [tpTerpilih[i % tpTerpilih.length]];
    tpPerPertemuan.push(fokus);
  }

  // Jalankan panggilan AI "meta" (identitas, rubrik, instrumen, dst) dan
  // satu panggilan AI PER PERTEMUAN secara PARALEL (bukan satu panggilan
  // raksasa berurutan) — lihat catatan performa di atas buildMetaPrompt_.
  PERF_LOG_('main', 'mulai ' + (1 + tpPerPertemuan.length) + ' panggilan Gemini paralel (1 meta + ' + tpPerPertemuan.length + ' pertemuan)');
  const metaPromise = callGeminiAPI(buildMetaPrompt_(dataUntukAI), 'meta');
  const pertemuanPromises = tpPerPertemuan.map((fokus, idx) =>
    callGeminiAPI(buildPertemuanPrompt_(dataUntukAI, idx + 1, fokus), 'pertemuan' + (idx + 1)));
  const [metaResult, ...pertemuanResults] = await Promise.all([metaPromise, ...pertemuanPromises]);
  PERF_LOG_('main', 'semua panggilan Gemini paralel selesai');

  if (!metaResult.success) return fail('Generate gagal (bagian identitas/rubrik): ' + metaResult.message);
  const gagalPertemuan = pertemuanResults.find(r => !r.success);
  if (gagalPertemuan) return fail('Generate gagal (bagian pertemuan): ' + gagalPertemuan.message);

  const aiResult = { success: true, data: Object.assign({}, metaResult.data, {
    pertemuan: pertemuanResults.map(r => r.data)
  }) };

  // PENTING: Dimensi Profil Lulusan, Topik Kurikulum Cinta, dan Tujuan
  // Pembelajaran adalah pilihan guru sendiri di form — JANGAN dipercayakan
  // ke hasil salinan ulang AI (bisa beda jumlah/isi). Timpa (force-override)
  // dengan nilai asli dari guru supaya pratinjau & dokumen SELALU sama
  // persis dengan yang dipilih guru.
  aiResult.data.informasiUmum = aiResult.data.informasiUmum || {};
  aiResult.data.informasiUmum.dimensiProfilLulusan = dataUntukAI.dimensiProfilLulusan;
  aiResult.data.informasiUmum.topikKurikulumCinta =
    (dataUntukAI.jenisTemplate === TEMPLATE_JENIS.KURIKULUM_CINTA) ? dataUntukAI.kurikulumCintaTopik : [];
  aiResult.data.tujuanPembelajaran = tpTerpilih.map(t => t.teks);
  if (!dataUntukAI.dimensiProfilLulusan.length) aiResult.data.alasanDimensiProfilLulusan = '';
  if (!(dataUntukAI.jenisTemplate === TEMPLATE_JENIS.KURIKULUM_CINTA && dataUntukAI.kurikulumCintaTopik.length)) {
    aiResult.data.nilaiCintaDitanamkan = [];
    aiResult.data.instrumenPancaCinta = [];
  }

  // Jaring pengaman diferensiasi/scaffolding di seluruh sub-tahap Inti —
  // lihat catatan di ensureKelompokTerisi_ di atas.
  ensureKelompokTerisi_(aiResult.data.pertemuan, dataUntukAI.kelompok, dataUntukAI.materi);

  const totalSiswaSemua = dataUntukAI.kelompok.reduce((s, k) => s + (k.jumlahSiswa || 0), 0);
  const kelompokRingkasan = dataUntukAI.kelompok.map(k => ({
    nama: k.nama, jumlahSiswa: k.jumlahSiswa,
    persentase: totalSiswaSemua ? Math.round((k.jumlahSiswa / totalSiswaSemua) * 100) : 0
  }));
  const kontenFinal = Object.assign({}, aiResult.data, { kelompokRingkasan });

  const record = {
    ID: randomUUID(), GuruEmail: user.Email, KelasID: params.kelasId, Mapel: 'IPAS', Materi: params.materi,
    JenisTemplate: params.jenisTemplate, TPIdsJson: JSON.stringify(params.tpIds),
    KontenJson: JSON.stringify(kontenFinal), Status: MODUL_STATUS.DRAFT,
    FileDocUrl: '', FilePdfUrl: '', ValidatorEmail: '', CatatanValidasi: '', Tanggal: nowStr()
  };
  await sheets.addRecord('ModulAjar', record);
  return ok(record, 'Draf Modul Ajar berhasil digenerate. Silakan sunting sebelum diajukan.');
}

async function simpanEditModulAjar(sessionToken, [modulId, kontenObj]) {
  await auth.requireRole(sessionToken, [auth.ROLE.GURU]);
  const existing = await sheets.findOne('ModulAjar', 'ID', modulId);
  if (!existing) return fail('Modul tidak ditemukan.');
  const rec = await sheets.updateRecord('ModulAjar', Object.assign({}, existing, { KontenJson: JSON.stringify(kontenObj) }));
  return ok(rec);
}

async function getModulAjarSaya(sessionToken) {
  const user = await auth.requireRole(sessionToken, [auth.ROLE.GURU]);
  const list = (await sheets.findMany('ModulAjar', 'GuruEmail', user.Email)).map(m => Object.assign({}, m, {
    KontenJson: safeParseJSON(m.KontenJson, {}), TPIdsJson: safeParseJSON(m.TPIdsJson, [])
  }));
  return ok(list);
}

// Hapus satu Modul Ajar milik guru yang sedang login sendiri (mis. draf
// percobaan/duplikat yang tidak terpakai) — hanya pemiliknya yang boleh.
async function hapusModulAjar(sessionToken, [modulId]) {
  const user = await auth.requireRole(sessionToken, [auth.ROLE.GURU]);
  if (!modulId) return fail('ID Modul Ajar wajib diisi.');
  const existing = await sheets.findOne('ModulAjar', 'ID', modulId);
  if (!existing) return fail('Modul Ajar tidak ditemukan.');
  if (existing.GuruEmail !== user.Email) return fail('Anda tidak berwenang menghapus Modul Ajar ini.');
  await sheets.deleteRecord('ModulAjar', modulId);
  return ok(true, 'Modul Ajar berhasil dihapus.');
}

async function getCapaianPembelajaranTeks_(sessionToken, kelasId, tpIds) {
  const res = await getCPTPByKelas(sessionToken, [kelasId]);
  const cptpList = res.data || [];
  const cpTerkait = [];
  cptpList.forEach(c => (c.TPJson || []).forEach(tp => {
    if (tpIds.indexOf(tp.id) !== -1 && cpTerkait.indexOf(c.TeksCP) === -1) cpTerkait.push(c.TeksCP);
  }));
  return cpTerkait.join(' ');
}

async function getModulAjarDetail(sessionToken, [modulId]) {
  const m = await sheets.findOne('ModulAjar', 'ID', modulId);
  if (!m) return fail('Modul tidak ditemukan.');
  m.KontenJson = safeParseJSON(m.KontenJson, {});
  m.TPIdsJson = safeParseJSON(m.TPIdsJson, []);
  m.CapaianPembelajaranText = await getCapaianPembelajaranTeks_(sessionToken, m.KelasID, m.TPIdsJson);
  return ok(m);
}

async function ajukanValidasi(sessionToken, [modulId, validatorEmail]) {
  await auth.requireRole(sessionToken, [auth.ROLE.GURU]);
  const validator = await sheets.findOne('Users', 'Email', validatorEmail);
  if (!validator || validator.Peran !== auth.ROLE.KEPSEK) return fail('Validator harus terdaftar sebagai Kepala Sekolah/Pengawas.');
  const existing = await sheets.findOne('ModulAjar', 'ID', modulId);
  await sheets.updateRecord('ModulAjar', Object.assign({}, existing, { Status: MODUL_STATUS.DIAJUKAN, ValidatorEmail: validatorEmail }));
  await sheets.addRecord('LogValidasi', { ID: randomUUID(), ModulID: modulId, ValidatorEmail: validatorEmail, Status: MODUL_STATUS.DIAJUKAN, Catatan: '', Tanggal: nowStr() });
  return ok(null, 'Modul Ajar berhasil diajukan untuk validasi.');
}

async function getModulUntukValidasi(sessionToken) {
  const user = await auth.requireRole(sessionToken, [auth.ROLE.KEPSEK]);
  const list = (await sheets.findMany('ModulAjar', 'ValidatorEmail', user.Email)).filter(m => m.Status === MODUL_STATUS.DIAJUKAN);
  return ok(list.map(m => Object.assign({}, m, { KontenJson: safeParseJSON(m.KontenJson, {}) })));
}

async function prosesValidasi(sessionToken, [modulId, keputusan, catatan]) {
  const user = await auth.requireRole(sessionToken, [auth.ROLE.KEPSEK]);
  const status = keputusan === 'setuju' ? MODUL_STATUS.TERVALIDASI : MODUL_STATUS.DIKEMBALIKAN;
  const existing = await sheets.findOne('ModulAjar', 'ID', modulId);
  await sheets.updateRecord('ModulAjar', Object.assign({}, existing, { Status: status, CatatanValidasi: catatan || '' }));
  await sheets.addRecord('LogValidasi', { ID: randomUUID(), ModulID: modulId, ValidatorEmail: user.Email, Status: status, Catatan: catatan || '', Tanggal: nowStr() });
  return ok(null, status === MODUL_STATUS.TERVALIDASI
    ? 'Modul Ajar disetujui & tervalidasi. Guru dapat mengunduh Word/PDF-nya dari menu Modul Ajar Saya.'
    : 'Modul Ajar dikembalikan ke guru dengan catatan.');
}

async function getBankStrategi(sessionToken) {
  await auth.requireRole(sessionToken, [auth.ROLE.ADMIN, auth.ROLE.SUPERADMIN]);
  return ok(await sheets.getAllData('BankStrategiDiferensiasi'));
}

async function kelolaBankStrategi(sessionToken, [bankObj]) {
  await auth.requireRole(sessionToken, [auth.ROLE.ADMIN, auth.ROLE.SUPERADMIN]);
  const rec = bankObj.ID ? await sheets.updateRecord('BankStrategiDiferensiasi', bankObj) : await sheets.addRecord('BankStrategiDiferensiasi', Object.assign({ ID: randomUUID() }, bankObj));
  return ok(rec);
}

async function hapusBankStrategi(sessionToken, [id]) {
  await auth.requireRole(sessionToken, [auth.ROLE.ADMIN, auth.ROLE.SUPERADMIN]);
  await sheets.deleteRecord('BankStrategiDiferensiasi', id);
  return ok(true);
}

module.exports = {
  generateModulAjar, simpanEditModulAjar, getModulAjarSaya, getModulAjarDetail, hapusModulAjar,
  ajukanValidasi, getModulUntukValidasi, prosesValidasi,
  kelolaBankStrategi, hapusBankStrategi, getBankStrategi
};

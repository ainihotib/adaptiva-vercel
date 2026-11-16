// ============================================================
// lib/bankBawaan.js — Soal kognitif (Readiness) bawaan yang otomatis masuk ke
// sheet BankSoalAsesmen bila materinya belum ada. Aman dipanggil berulang
// (idempoten: dicek per Materi + ButirSoal).
// Format sama dengan soal buatan guru: opsi A–D, kunci jawaban = huruf opsi.
// Bagian: A = Materi Baru, B = Prasyarat, C = Dasar/Umum.
// ============================================================

const { randomUUID } = require('crypto');

function soal(bagian, butir, opsi, kunci) {
  const huruf = ['A', 'B', 'C', 'D'];
  return {
    Bagian: bagian, ButirSoal: butir, KunciJawaban: kunci,
    OpsiJSON: JSON.stringify(opsi.map((t, i) => ({ label: huruf[i] + '. ' + t, value: huruf[i] })))
  };
}

const MATERI_PEREDARAN_DARAH = 'Sistem Peredaran Darah';

const BANK_BAWAAN = {
  [MATERI_PEREDARAN_DARAH]: [
    // A — Materi baru
    soal('A', 'Organ yang bekerja memompa darah ke seluruh tubuh adalah ....',
      ['Paru-paru', 'Jantung', 'Ginjal', 'Lambung'], 'B'),
    soal('A', 'Pembuluh yang membawa darah dari jantung ke seluruh tubuh disebut ....',
      ['Vena (pembuluh balik)', 'Kapiler', 'Arteri (pembuluh nadi)', 'Bronkus'], 'C'),
    // B — Prasyarat
    soal('B', 'Gas dari udara yang kita hirup dan sangat diperlukan tubuh untuk hidup adalah ....',
      ['Karbon dioksida', 'Nitrogen', 'Oksigen', 'Uap air'], 'C'),
    soal('B', 'Organ utama yang digunakan manusia untuk bernapas adalah ....',
      ['Paru-paru', 'Jantung', 'Usus', 'Ginjal'], 'A'),
    soal('B', 'Sari-sari makanan diserap oleh tubuh terutama di ....',
      ['Lambung', 'Kerongkongan', 'Mulut', 'Usus halus'], 'D'),
    soal('B', 'Getaran yang dapat kita rasakan di pergelangan tangan sesuai denyut jantung disebut ....',
      ['Batuk', 'Denyut nadi', 'Keringat', 'Sendawa'], 'B'),
    soal('B', 'Setelah berlari beberapa menit, denyut jantung kita biasanya menjadi ....',
      ['Lebih lambat', 'Berhenti', 'Lebih cepat', 'Tidak berubah sama sekali'], 'C'),
    soal('B', 'Kumpulan organ yang bekerja sama untuk menjalankan satu tugas di dalam tubuh disebut ....',
      ['Sel', 'Jaringan', 'Tulang', 'Sistem organ'], 'D'),
    // C — Dasar/umum
    soal('C', 'Kebiasaan yang baik untuk menjaga kesehatan jantung adalah ....',
      ['Berolahraga secara teratur', 'Sering begadang', 'Sering makan gorengan berlebihan', 'Jarang bergerak'], 'A'),
    soal('C', 'Makhluk hidup memerlukan makanan terutama untuk ....',
      ['Menghentikan pertumbuhan', 'Mendapatkan tenaga untuk beraktivitas dan tumbuh', 'Membuat tubuh tidak pernah sakit', 'Mengurangi tinggi badan'], 'B')
  ]
};

async function pastikanBankBawaan(sheets) {
  const bank = await sheets.getAllData('BankSoalAsesmen');
  const ada = {};
  bank.forEach(b => { if (b.JenisInstrumen === 'kognitif') ada[b.Materi + '||' + b.ButirSoal] = true; });
  const baru = [];
  Object.keys(BANK_BAWAAN).forEach(materi => {
    BANK_BAWAAN[materi].forEach(s => {
      if (ada[materi + '||' + s.ButirSoal]) return;
      baru.push({ ID: randomUUID(), JenisInstrumen: 'kognitif', Bagian: s.Bagian, Dimensi: '', ButirSoal: s.ButirSoal, OpsiJSON: s.OpsiJSON, KunciJawaban: s.KunciJawaban, Materi: materi });
    });
  });
  if (baru.length) await sheets.addRecords('BankSoalAsesmen', baru);
  return baru.length;
}

module.exports = { BANK_BAWAAN, MATERI_PEREDARAN_DARAH, pastikanBankBawaan };

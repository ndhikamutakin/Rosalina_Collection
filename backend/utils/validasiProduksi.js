// Validasi urutan dan jumlah produksi: QC <= Jahit <= Potong (DF-04, DF-10, DF-11)
const supabase = require('../config/supabase');

async function ambil(table, idCol, id) {
  const { data, error } = await supabase.from(table).select('*').eq(idCol, id).maybeSingle();
  if (error) throw error;
  return data;
}

// Jumlahkan kolom "jumlah"; baris yang sedang diubah/dihapus bisa dikecualikan
async function total(table, col, value, idCol, kecualiId) {
  let query = supabase.from(table).select('jumlah').eq(col, value);
  if (kecualiId) query = query.neq(idCol, kecualiId);
  const { data, error } = await query;
  if (error) throw error;
  return data.reduce((sum, row) => sum + row.jumlah, 0);
}

// Error database tidak boleh membuat request menggantung
const aman = (fn) => async (...args) => {
  try {
    return await fn(...args);
  } catch (err) {
    console.error('[VALIDASI]', err.message);
    return 'Gagal memeriksa data produksi, silakan coba lagi';
  }
};

const cekJahit = aman(async (clean, id) => {
  const lama = id ? await ambil('hasil_jahit', 'id_jahit', id) : null;
  if (id && !lama) return null; // biar crud.js membalas 404
  const baru = { ...lama, ...clean };

  if (!baru.id_potong) return 'Hasil potong wajib dipilih';
  const potong = await ambil('hasil_potong', 'id_potong', baru.id_potong);
  if (!potong) return 'Hasil potong tidak ditemukan';
  if (potong.id_wo !== baru.id_wo) return 'Hasil potong tidak sesuai dengan work order yang dipilih';

  // Jumlah tidak boleh melebihi sisa hasil potong
  const naik = !lama || lama.id_potong !== baru.id_potong || baru.jumlah > lama.jumlah;
  if (naik) {
    const terpakai = await total('hasil_jahit', 'id_potong', baru.id_potong, 'id_jahit', id);
    if (terpakai + baru.jumlah > potong.jumlah) {
      return `Jumlah jahit melebihi hasil potong. Sisa yang bisa dijahit: ${Math.max(potong.jumlah - terpakai, 0)} pcs`;
    }
  }

  // Mengurangi/memindahkan jahit tidak boleh membuat QC melebihi jahit
  if (lama && (lama.id_wo !== baru.id_wo || baru.jumlah < lama.jumlah)) {
    const sisaJahit = (await total('hasil_jahit', 'id_wo', lama.id_wo, 'id_jahit', id))
      + (lama.id_wo === baru.id_wo ? baru.jumlah : 0);
    const qc = await total('hasil_qc', 'id_wo', lama.id_wo);
    if (qc > sisaJahit) return `Tidak bisa diubah, sudah ${qc} pcs yang di-QC`;
  }
  return null;
});

const cekHapusJahit = aman(async (id) => {
  const lama = await ambil('hasil_jahit', 'id_jahit', id);
  if (!lama) return null;
  const sisaJahit = await total('hasil_jahit', 'id_wo', lama.id_wo, 'id_jahit', id);
  const qc = await total('hasil_qc', 'id_wo', lama.id_wo);
  return qc > sisaJahit ? `Tidak bisa dihapus, sudah ${qc} pcs yang di-QC` : null;
});

const cekQc = aman(async (clean, id) => {
  const lama = id ? await ambil('hasil_qc', 'id_qc', id) : null;
  if (id && !lama) return null;
  const baru = { ...lama, ...clean };

  const naik = !lama || lama.id_wo !== baru.id_wo || baru.jumlah > lama.jumlah;
  if (!naik) return null;

  const jahit = await total('hasil_jahit', 'id_wo', baru.id_wo);
  if (jahit === 0) return 'Belum ada hasil jahit untuk work order ini';
  const qc = await total('hasil_qc', 'id_wo', baru.id_wo, 'id_qc', id);
  if (qc + baru.jumlah > jahit) {
    return `Total lolos + reject melebihi hasil jahit. Sisa yang bisa di-QC: ${Math.max(jahit - qc, 0)} pcs`;
  }
  return null;
});

// Hasil potong: tambah/ubah (DF-08, DF-09) + jaga hasil jahit yang sudah ada
const cekUbahPotong = aman(async (clean, id) => {
  const lama = id ? await ambil('hasil_potong', 'id_potong', id) : null;
  if (id && !lama) return null; // biar crud.js membalas 404
  const baru = { ...lama, ...clean };

  const wo = await ambil('work_order', 'id_wo', baru.id_wo);
  if (!wo) return 'Work order tidak ditemukan';

  // Kalau jumlah dinaikkan atau dipindah ke WO lain, WO harus masih berjalan dan tidak melebihi target
  const naik = !lama || lama.id_wo !== baru.id_wo || baru.jumlah > lama.jumlah;
  if (naik) {
    if (String(wo.status).toLowerCase() === 'selesai') {
      return 'Work order sudah selesai, tidak bisa menambah hasil potong';
    }
    const terpotong = await total('hasil_potong', 'id_wo', baru.id_wo, 'id_potong', id);
    if (terpotong + baru.jumlah > wo.jumlah_produksi) {
      return `Jumlah potong melebihi target work order (${wo.jumlah_produksi} pcs). Sisa yang bisa dipotong: ${Math.max(wo.jumlah_produksi - terpotong, 0)} pcs`;
    }
  }

  // Jangan sampai potong lebih kecil dari yang sudah dijahit
  if (lama) {
    const jahit = await total('hasil_jahit', 'id_potong', id);
    if (jahit > 0) {
      if (baru.id_wo !== lama.id_wo) return 'Work order tidak bisa diganti, sudah ada hasil jahit';
      if (baru.jumlah < lama.jumlah && baru.jumlah < jahit) {
        return `Jumlah potong tidak boleh kurang dari ${jahit} pcs yang sudah dijahit`;
      }
    }
  }
  return null;
});

const cekHapusPotong = aman(async (id) => {
  const jahit = await total('hasil_jahit', 'id_potong', id);
  return jahit > 0 ? 'Tidak bisa dihapus, sudah ada hasil jahit dari data potong ini' : null;
});

module.exports = { cekJahit, cekHapusJahit, cekQc, cekUbahPotong, cekHapusPotong };
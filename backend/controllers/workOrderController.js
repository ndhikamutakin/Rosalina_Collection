const supabase = require('../config/supabase');
const { ok, created, fail } = require('../utils/response');
const { validate } = require('../utils/validate');
const { handleDbError } = require('../utils/dbError');
const { applyStock, rollbackStock } = require('../utils/stok');
const { sinkronStatusWO } = require('../utils/statusWO');

const SELECT =
  '*, model:model_produksi(id_model, nama_model), tim:tim_produksi(id_karyawan, nama_karyawan, jenis_tim),'
  + ' pemakaian:pemakaian_bahan(id_pemakaian, jenis_bahan, id_kain, id_bahan, jumlah_per_pcs, jumlah,'
  + ' kain(nama_kain, satuan), bahan_pendukung(nama_bahan, satuan))';

const MAKS_INT = 2147483647; // batas kolom integer PostgreSQL

const createRules = {
  tanggal: { label: 'Tanggal', type: 'date' },
  jumlah_produksi: { label: 'Jumlah produksi', required: true, type: 'int', min: 1 },
  id_model: { label: 'Model produksi', required: true, type: 'int', min: 1 },
  id_tim: { label: 'Tim produksi', type: 'int', min: 1 },
};

const bahanRules = {
  jenis_bahan: { label: 'Jenis bahan', required: true, type: 'enum', values: ['kain', 'bahan_pendukung'] },
  id_kain: { label: 'Kain', type: 'int', min: 1 },
  id_bahan: { label: 'Bahan pendukung', type: 'int', min: 1 },
  jumlah_per_pcs: { label: 'Pemakaian per pcs', required: true, type: 'int', min: 1 },
};

const angka = (n) => Number(n).toLocaleString('id-ID');
const kunciBahan = (it) => `${it.jenis_bahan}:${it.jenis_bahan === 'kain' ? it.id_kain : it.id_bahan}`;

// Bahan yang dipakai (opsional): pemakaian per pcs, baris dengan bahan yang sama digabung.
function bacaBahan(raw, errors) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) { errors.push('Daftar bahan tidak valid'); return []; }

  const gabung = new Map();
  raw.forEach((row, i) => {
    const r = validate(row, bahanRules);
    r.errors.forEach((e) => errors.push(`Bahan ${i + 1}: ${e}`));
    if (r.errors.length) return;
    const it = { ...r.clean };
    if (it.jenis_bahan === 'kain') {
      if (!it.id_kain) { errors.push(`Bahan ${i + 1}: Kain wajib dipilih`); return; }
      delete it.id_bahan;
    } else {
      if (!it.id_bahan) { errors.push(`Bahan ${i + 1}: Bahan pendukung wajib dipilih`); return; }
      delete it.id_kain;
    }
    const kunci = kunciBahan(it);
    if (gabung.has(kunci)) gabung.get(kunci).jumlah_per_pcs += it.jumlah_per_pcs;
    else gabung.set(kunci, it);
  });
  return [...gabung.values()];
}

// Total pemakaian = pemakaian per pcs x target produksi
function hitungTotal(bahan, target, errors) {
  return bahan.map((b) => {
    const jumlah = b.jumlah_per_pcs * target;
    if (jumlah > MAKS_INT) errors.push('Total pemakaian bahan terlalu besar');
    return { ...b, jumlah };
  });
}

// Pastikan bahan ada dan stoknya cukup. `bahan[].jumlah` = kebutuhan (atau tambahan kebutuhan).
// Stok boleh habis tepat 0.
async function cekStok(bahan, istilah = 'dibutuhkan') {
  const perJenis = {
    kain: { tabel: 'kain', idCol: 'id_kain', namaCol: 'nama_kain', label: 'Kain' },
    bahan_pendukung: { tabel: 'bahan_pendukung', idCol: 'id_bahan', namaCol: 'nama_bahan', label: 'Bahan pendukung' },
  };
  for (const jenis of Object.keys(perJenis)) {
    const cfg = perJenis[jenis];
    const dipakai = bahan.filter((b) => b.jenis_bahan === jenis);
    if (dipakai.length === 0) continue;

    const { data, error } = await supabase
      .from(cfg.tabel).select(`${cfg.idCol}, ${cfg.namaCol}, stok, satuan`).in(cfg.idCol, dipakai.map((b) => b[cfg.idCol]));
    if (error) return { pesan: 'Gagal memeriksa stok bahan', error };

    for (const b of dipakai) {
      const baris = (data || []).find((d) => d[cfg.idCol] === b[cfg.idCol]);
      if (!baris) return { pesan: `${cfg.label} tidak ditemukan` };
      if (b.jumlah > baris.stok) {
        const s = baris.satuan;
        return {
          pesan: `Stok ${baris[cfg.namaCol]} tidak cukup (tersedia ${angka(baris.stok)} ${s}, ${istilah} ${angka(b.jumlah)} ${s})`,
        };
      }
    }
  }
  return null;
}

const balasCek = (res, cek) =>
  (cek.error ? handleDbError(res, cek.error, 'memeriksa stok bahan') : fail(res, cek.pesan, 400));

async function cekModelTim(res, clean) {
  if (clean.id_model) {
    const { data: model, error } = await supabase
      .from('model_produksi').select('id_model').eq('id_model', clean.id_model).maybeSingle();
    if (error) return handleDbError(res, error, 'memeriksa model produksi');
    if (!model) return fail(res, 'Model produksi tidak ditemukan', 400);
  }
  if (clean.id_tim) {
    const { data: tim, error } = await supabase
      .from('tim_produksi').select('id_karyawan').eq('id_karyawan', clean.id_tim).maybeSingle();
    if (error) return handleDbError(res, error, 'memeriksa tim produksi');
    if (!tim) return fail(res, 'Tim produksi tidak ditemukan', 400);
  }
  return null;
}

const ambilWo = (id) => supabase.from('work_order').select(SELECT).eq('id_wo', id).maybeSingle();

// Owner membuat work order (BuatWorkOrder); total bahan = per pcs x target, langsung mengurangi stok
async function create(req, res) {
  const { errors, clean } = validate(req.body, createRules);
  const perPcs = bacaBahan(req.body && req.body.bahan, errors);
  const bahan = clean.jumlah_produksi ? hitungTotal(perPcs, clean.jumlah_produksi, errors) : [];
  if (errors.length) return fail(res, 'Input tidak valid', 400, errors);

  const gagal = await cekModelTim(res, clean);
  if (gagal) return gagal;

  const cek = await cekStok(bahan);
  if (cek) return balasCek(res, cek);

  const { data: wo, error } = await supabase
    .from('work_order')
    .insert({ ...clean, status: 'proses', dibuat_oleh: req.user.id })
    .select(SELECT)
    .single();
  if (error) return handleDbError(res, error, 'menyimpan work order');

  if (bahan.length === 0) return created(res, wo, 'Work order berhasil dibuat');

  const batalkanWo = async () => {
    await supabase.from('pemakaian_bahan').delete().eq('id_wo', wo.id_wo);
    await supabase.from('work_order').delete().eq('id_wo', wo.id_wo);
  };

  const { error: errPakai } = await supabase
    .from('pemakaian_bahan').insert(bahan.map((b) => ({ ...b, id_wo: wo.id_wo })));
  if (errPakai) {
    await batalkanWo();
    return handleDbError(res, errPakai, 'menyimpan pemakaian bahan');
  }

  const { error: errStok, applied } = await applyStock(bahan, -1);
  if (errStok) {
    await rollbackStock(applied, -1);
    await batalkanWo();
    if (errStok.code === '23514') return fail(res, 'Stok bahan tidak cukup', 409);
    return handleDbError(res, errStok, 'mengurangi stok bahan');
  }

  const { data: lengkap, error: errAmbil } = await ambilWo(wo.id_wo);
  if (errAmbil) return handleDbError(res, errAmbil, 'mengambil work order');
  return created(res, lengkap, 'Work order berhasil dibuat, stok bahan berkurang');
}

// Selisih pemakaian bahan: jumlah baru dikurangi jumlah lama per bahan (hanya yang berubah)
function hitungSelisih(lama, baru) {
  const peta = new Map();
  const tambah = (it, tanda) => {
    const k = kunciBahan(it);
    const cur = peta.get(k) || { jenis_bahan: it.jenis_bahan, id_kain: it.id_kain, id_bahan: it.id_bahan, jumlah: 0 };
    cur.jumlah += tanda * Number(it.jumlah);
    peta.set(k, cur);
  };
  lama.forEach((it) => tambah(it, -1));
  baru.forEach((it) => tambah(it, +1));
  return [...peta.values()].filter((it) => it.jumlah !== 0);
}

async function totalHasilPotong(idWo) {
  const { data, error } = await supabase.from('hasil_potong').select('jumlah').eq('id_wo', idWo);
  if (error) throw error;
  return (data || []).reduce((t, r) => t + (Number(r.jumlah) || 0), 0);
}

// Inti ubah work order: header (opsional) + bahan per pcs (opsional). Stok disesuaikan sebesar selisih.
// `bahanBaru` = null berarti bahan tidak dikirim; totalnya tetap dihitung ulang bila target berubah.
async function simpanPerubahan(res, id, header, bahanBaru) {
  const { data: wo, error: errWo } = await supabase
    .from('work_order').select('id_wo, status, tanggal, jumlah_produksi, id_model, id_tim').eq('id_wo', id).maybeSingle();
  if (errWo) return handleDbError(res, errWo, 'mengambil work order');
  if (!wo) return fail(res, 'Work order tidak ditemukan', 404);
  if (wo.status !== 'proses') {
    return fail(res, 'Work order hanya dapat diubah saat berstatus proses', 409);
  }

  const target = header.jumlah_produksi || wo.jumlah_produksi;
  const targetBerubah = target !== wo.jumlah_produksi;

  // Target tidak boleh lebih kecil dari hasil potong yang sudah tercatat
  if (target < wo.jumlah_produksi) {
    try {
      const potong = await totalHasilPotong(id);
      if (target < potong) {
        return fail(res, `Jumlah produksi tidak boleh kurang dari ${angka(potong)} pcs yang sudah dipotong`, 400);
      }
    } catch (e) {
      return handleDbError(res, e, 'memeriksa hasil potong');
    }
  }

  const gagal = await cekModelTim(res, header);
  if (gagal) return gagal;

  const { data: lama, error: errLama } = await supabase
    .from('pemakaian_bahan').select('id_pemakaian, jenis_bahan, id_kain, id_bahan, jumlah_per_pcs, jumlah').eq('id_wo', id);
  if (errLama) return handleDbError(res, errLama, 'mengambil pemakaian bahan');

  const bahanBerubah = bahanBaru !== null || targetBerubah;
  let perPcs = bahanBaru;
  if (perPcs === null) {
    // Bahan tidak dikirim: pakai pemakaian per pcs yang tersimpan
    if (targetBerubah && (lama || []).some((p) => !p.jumlah_per_pcs)) {
      return fail(res, 'Isi pemakaian per pcs untuk semua bahan work order ini sebelum mengubah jumlah produksi', 400);
    }
    perPcs = (lama || []).map((p) => (p.jenis_bahan === 'kain'
      ? { jenis_bahan: 'kain', id_kain: p.id_kain, jumlah_per_pcs: p.jumlah_per_pcs }
      : { jenis_bahan: 'bahan_pendukung', id_bahan: p.id_bahan, jumlah_per_pcs: p.jumlah_per_pcs }));
  }
  const errors = [];
  const baru = bahanBerubah ? hitungTotal(perPcs, target, errors) : [];
  if (errors.length) return fail(res, 'Input tidak valid', 400, errors);
  const selisih = bahanBerubah ? hitungSelisih(lama || [], baru) : [];

  // Pemakaian tambahan harus tercukupi stok
  const cek = await cekStok(selisih.filter((s) => s.jumlah > 0), 'tambahan dibutuhkan');
  if (cek) return balasCek(res, cek);

  // 1. Sesuaikan stok sebesar selisih
  const { error: errStok, applied } = await applyStock(selisih, -1);
  if (errStok) {
    await rollbackStock(applied, -1);
    if (errStok.code === '23514') return fail(res, 'Stok bahan tidak cukup', 409);
    return handleDbError(res, errStok, 'menyesuaikan stok bahan');
  }
  const batalkanStok = () => rollbackStock(applied, -1);

  // 2. Perbarui header work order
  const adaHeader = Object.keys(header).length > 0;
  const headerLama = {
    tanggal: wo.tanggal, jumlah_produksi: wo.jumlah_produksi, id_model: wo.id_model, id_tim: wo.id_tim,
  };
  if (adaHeader) {
    const { error: errHeader } = await supabase.from('work_order').update(header).eq('id_wo', id);
    if (errHeader) {
      await batalkanStok();
      return handleDbError(res, errHeader, 'memperbarui work order');
    }
  }
  const batalkanHeader = async () => {
    if (adaHeader) await supabase.from('work_order').update(headerLama).eq('id_wo', id);
  };

  if (bahanBerubah) {
    // 3. Simpan pemakaian baru
    let idBaru = [];
    if (baru.length) {
      const { data: ins, error: errIns } = await supabase
        .from('pemakaian_bahan').insert(baru.map((b) => ({ ...b, id_wo: id }))).select('id_pemakaian');
      if (errIns) {
        await batalkanHeader();
        await batalkanStok();
        return handleDbError(res, errIns, 'menyimpan pemakaian bahan');
      }
      idBaru = ins.map((r) => r.id_pemakaian);
    }

    // 4. Hapus pemakaian lama
    if (lama && lama.length) {
      const { error: errHapus } = await supabase
        .from('pemakaian_bahan').delete().in('id_pemakaian', lama.map((r) => r.id_pemakaian));
      if (errHapus) {
        if (idBaru.length) await supabase.from('pemakaian_bahan').delete().in('id_pemakaian', idBaru);
        await batalkanHeader();
        await batalkanStok();
        return handleDbError(res, errHapus, 'mengganti pemakaian bahan');
      }
    }
  }

  // Target turun bisa membuat QC sudah memenuhi target (DF-06)
  if (targetBerubah) {
    try { await sinkronStatusWO(id); } catch (e) { console.error('[STATUS WO]', e.message); }
  }

  const { data, error } = await ambilWo(id);
  if (error) return handleDbError(res, error, 'mengambil work order');
  return ok(res, data, 'Work order berhasil diperbarui, stok disesuaikan');
}

// Owner mengubah work order (tanggal, target, model, tim, dan/atau bahan per pcs), hanya saat proses
async function update(req, res) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return fail(res, 'ID tidak valid', 400);

  const body = req.body || {};
  const { errors, clean } = validate(body, createRules, { partial: true });
  const adaBahan = body.bahan !== undefined;
  if (adaBahan && !Array.isArray(body.bahan)) errors.push('Daftar bahan tidak valid');
  const bahan = adaBahan && Array.isArray(body.bahan) ? bacaBahan(body.bahan, errors) : null;
  if (errors.length) return fail(res, 'Input tidak valid', 400, errors);
  if (Object.keys(clean).length === 0 && !adaBahan) return fail(res, 'Tidak ada data yang diubah', 400);

  return simpanPerubahan(res, id, clean, bahan);
}

// Owner mengubah bahan saja (endpoint lama, tetap didukung)
async function ubahBahan(req, res) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return fail(res, 'ID tidak valid', 400);

  const body = req.body || {};
  const errors = [];
  if (!Array.isArray(body.bahan)) errors.push('Daftar bahan wajib diisi (boleh kosong)');
  const bahan = Array.isArray(body.bahan) ? bacaBahan(body.bahan, errors) : [];
  if (errors.length) return fail(res, 'Input tidak valid', 400, errors);

  return simpanPerubahan(res, id, {}, bahan);
}

// Owner menghapus work order: stok bahan dikembalikan.
// Ditolak bila sudah ada hasil potong / jahit / QC agar data hasil produksi tidak ikut terhapus.
async function remove(req, res) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return fail(res, 'ID tidak valid', 400);

  const { data: wo, error: errWo } = await ambilWo(id);
  if (errWo) return handleDbError(res, errWo, 'mengambil work order');
  if (!wo) return fail(res, 'Work order tidak ditemukan', 404);

  for (const [tabel, nama] of [['hasil_potong', 'potong'], ['hasil_jahit', 'jahit'], ['hasil_qc', 'QC']]) {
    const { count, error } = await supabase.from(tabel).select('id_wo', { count: 'exact', head: true }).eq('id_wo', id);
    if (error) return handleDbError(res, error, 'memeriksa hasil produksi');
    if (count > 0) {
      return fail(res, `Work order tidak dapat dihapus karena sudah ada hasil ${nama}`, 409);
    }
  }

  const pemakaian = (wo.pemakaian || []).map((p) => ({
    jenis_bahan: p.jenis_bahan, id_kain: p.id_kain, id_bahan: p.id_bahan,
    jumlah_per_pcs: p.jumlah_per_pcs, jumlah: p.jumlah,
  }));

  // 1. Kembalikan stok
  const { error: errStok, applied } = await applyStock(pemakaian, +1);
  if (errStok) {
    await rollbackStock(applied, +1);
    return handleDbError(res, errStok, 'mengembalikan stok bahan');
  }

  // 2. Hapus pemakaian lalu work order
  const { error: errPakai } = await supabase.from('pemakaian_bahan').delete().eq('id_wo', id);
  if (errPakai) {
    await rollbackStock(applied, +1);
    return handleDbError(res, errPakai, 'menghapus pemakaian bahan');
  }
  const { error } = await supabase.from('work_order').delete().eq('id_wo', id);
  if (error) {
    if (pemakaian.length) {
      await supabase.from('pemakaian_bahan').insert(pemakaian.map((p) => ({ ...p, id_wo: id })));
    }
    await rollbackStock(applied, +1);
    return handleDbError(res, error, 'menghapus work order');
  }
  return ok(res, wo, 'Work order berhasil dihapus, stok bahan dikembalikan');
}

async function list(req, res) {
  let query = supabase.from('work_order').select(SELECT).order('tanggal', { ascending: false });
  if (req.query.status) {
    if (!['proses', 'selesai'].includes(req.query.status)) {
      return fail(res, 'Status harus proses atau selesai', 400);
    }
    query = query.eq('status', req.query.status);
  }
  const { data, error } = await query;
  if (error) return handleDbError(res, error, 'mengambil data work order');
  return ok(res, data, 'Data work order berhasil diambil');
}

async function detail(req, res) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return fail(res, 'ID tidak valid', 400);
  const { data, error } = await ambilWo(id);
  if (error) return handleDbError(res, error, 'mengambil work order');
  if (!data) return fail(res, 'Work order tidak ditemukan', 404);
  return ok(res, data, 'Data work order berhasil diambil');
}

// MulaiProduksi() / SelesaiProduksi(): ubah status work order
async function updateStatus(req, res) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return fail(res, 'ID tidak valid', 400);

  const { errors, clean } = validate(req.body, {
    status: { label: 'Status', required: true, type: 'enum', values: ['proses', 'selesai'] },
  });
  if (errors.length) return fail(res, 'Input tidak valid', 400, errors);

  const { data, error } = await supabase
    .from('work_order').update({ status: clean.status }).eq('id_wo', id).select(SELECT);
  if (error) return handleDbError(res, error, 'memperbarui status work order');
  if (!data || data.length === 0) return fail(res, 'Work order tidak ditemukan', 404);
  return ok(res, data[0], 'Status work order berhasil diperbarui');
}

module.exports = { create, list, detail, updateStatus, ubahBahan, update, remove };

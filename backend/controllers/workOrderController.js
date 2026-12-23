const supabase = require('../config/supabase');
const { ok, created, fail } = require('../utils/response');
const { validate } = require('../utils/validate');
const { handleDbError } = require('../utils/dbError');
const { applyStock, rollbackStock } = require('../utils/stok');

const SELECT =
  '*, model:model_produksi(id_model, nama_model), tim:tim_produksi(id_karyawan, nama_karyawan, jenis_tim),'
  + ' pemakaian:pemakaian_bahan(id_pemakaian, jenis_bahan, id_kain, id_bahan, jumlah, kain(nama_kain), bahan_pendukung(nama_bahan))';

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
  jumlah: { label: 'Jumlah bahan', required: true, type: 'int', min: 1 },
};

// Bahan yang dipakai (opsional). Baris dengan bahan yang sama digabung.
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
    const kunci = `${it.jenis_bahan}:${it.id_kain || it.id_bahan}`;
    if (gabung.has(kunci)) gabung.get(kunci).jumlah += it.jumlah;
    else gabung.set(kunci, it);
  });
  return [...gabung.values()];
}

// Pastikan bahan ada dan stoknya cukup sebelum work order disimpan
async function cekStok(bahan, istilah = 'dipakai') {
  const perJenis = {
    kain: { tabel: 'kain', idCol: 'id_kain', namaCol: 'nama_kain', label: 'Kain' },
    bahan_pendukung: { tabel: 'bahan_pendukung', idCol: 'id_bahan', namaCol: 'nama_bahan', label: 'Bahan pendukung' },
  };
  for (const jenis of Object.keys(perJenis)) {
    const cfg = perJenis[jenis];
    const dipakai = bahan.filter((b) => b.jenis_bahan === jenis);
    if (dipakai.length === 0) continue;

    const { data, error } = await supabase
      .from(cfg.tabel).select(`${cfg.idCol}, ${cfg.namaCol}, stok`).in(cfg.idCol, dipakai.map((b) => b[cfg.idCol]));
    if (error) return { pesan: 'Gagal memeriksa stok bahan', error };

    for (const b of dipakai) {
      const baris = (data || []).find((d) => d[cfg.idCol] === b[cfg.idCol]);
      if (!baris) return { pesan: `${cfg.label} tidak ditemukan` };
      if (b.jumlah > baris.stok) {
        return { pesan: `Stok ${baris[cfg.namaCol]} tidak cukup (tersedia ${baris.stok}, ${istilah} ${b.jumlah})` };
      }
    }
  }
  return null;
}

// Owner membuat work order (BuatWorkOrder); bahan yang dipakai langsung mengurangi stok
async function create(req, res) {
  const { errors, clean } = validate(req.body, createRules);
  const bahan = bacaBahan(req.body && req.body.bahan, errors);
  if (errors.length) return fail(res, 'Input tidak valid', 400, errors);

  const { data: model, error: errModel } = await supabase
    .from('model_produksi').select('id_model').eq('id_model', clean.id_model).maybeSingle();
  if (errModel) return handleDbError(res, errModel, 'memeriksa model produksi');
  if (!model) return fail(res, 'Model produksi tidak ditemukan', 400);

  if (clean.id_tim) {
    const { data: tim, error: errTim } = await supabase
      .from('tim_produksi').select('id_karyawan').eq('id_karyawan', clean.id_tim).maybeSingle();
    if (errTim) return handleDbError(res, errTim, 'memeriksa tim produksi');
    if (!tim) return fail(res, 'Tim produksi tidak ditemukan', 400);
  }

  const cek = await cekStok(bahan);
  if (cek) return cek.error ? handleDbError(res, cek.error, 'memeriksa stok bahan') : fail(res, cek.pesan, 400);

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

  const { data: lengkap, error: errAmbil } = await supabase
    .from('work_order').select(SELECT).eq('id_wo', wo.id_wo).single();
  if (errAmbil) return handleDbError(res, errAmbil, 'mengambil work order');
  return created(res, lengkap, 'Work order berhasil dibuat, stok bahan berkurang');
}

// Selisih pemakaian bahan: jumlah baru dikurangi jumlah lama per bahan (hanya yang berubah)
function hitungSelisih(lama, baru) {
  const peta = new Map();
  const tambah = (it, tanda) => {
    const k = `${it.jenis_bahan}:${it.id_kain || it.id_bahan}`;
    const cur = peta.get(k) || { jenis_bahan: it.jenis_bahan, id_kain: it.id_kain, id_bahan: it.id_bahan, jumlah: 0 };
    cur.jumlah += tanda * Number(it.jumlah);
    peta.set(k, cur);
  };
  lama.forEach((it) => tambah(it, -1));
  baru.forEach((it) => tambah(it, +1));
  return [...peta.values()].filter((it) => it.jumlah !== 0);
}

// Owner mengubah bahan yang dipakai pada work order (hanya saat status proses).
// Stok disesuaikan dengan selisih: berkurang bila pemakaian naik, kembali bila pemakaian turun.
async function ubahBahan(req, res) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return fail(res, 'ID tidak valid', 400);

  const body = req.body || {};
  const errors = [];
  if (!Array.isArray(body.bahan)) errors.push('Daftar bahan wajib diisi (boleh kosong)');
  const baru = Array.isArray(body.bahan) ? bacaBahan(body.bahan, errors) : [];
  if (errors.length) return fail(res, 'Input tidak valid', 400, errors);

  const { data: wo, error: errWo } = await supabase
    .from('work_order').select('id_wo, status').eq('id_wo', id).maybeSingle();
  if (errWo) return handleDbError(res, errWo, 'mengambil work order');
  if (!wo) return fail(res, 'Work order tidak ditemukan', 404);
  if (wo.status !== 'proses') {
    return fail(res, 'Bahan hanya dapat diubah pada work order berstatus proses', 409);
  }

  const { data: lama, error: errLama } = await supabase
    .from('pemakaian_bahan').select('id_pemakaian, jenis_bahan, id_kain, id_bahan, jumlah').eq('id_wo', id);
  if (errLama) return handleDbError(res, errLama, 'mengambil pemakaian bahan');

  const selisih = hitungSelisih(lama || [], baru);

  // Pemakaian tambahan harus tercukupi stok
  const cek = await cekStok(selisih.filter((s) => s.jumlah > 0), 'tambahan dipakai');
  if (cek) return cek.error ? handleDbError(res, cek.error, 'memeriksa stok bahan') : fail(res, cek.pesan, 400);

  // 1. Sesuaikan stok sebesar selisih
  const { error: errStok, applied } = await applyStock(selisih, -1);
  if (errStok) {
    await rollbackStock(applied, -1);
    if (errStok.code === '23514') return fail(res, 'Stok bahan tidak cukup', 409);
    return handleDbError(res, errStok, 'menyesuaikan stok bahan');
  }
  const batalkanStok = () => rollbackStock(applied, -1);

  // 2. Simpan pemakaian baru
  let idBaru = [];
  if (baru.length) {
    const { data: ins, error: errIns } = await supabase
      .from('pemakaian_bahan').insert(baru.map((b) => ({ ...b, id_wo: id }))).select('id_pemakaian');
    if (errIns) {
      await batalkanStok();
      return handleDbError(res, errIns, 'menyimpan pemakaian bahan');
    }
    idBaru = ins.map((r) => r.id_pemakaian);
  }

  // 3. Hapus pemakaian lama
  if (lama && lama.length) {
    const { error: errHapus } = await supabase
      .from('pemakaian_bahan').delete().in('id_pemakaian', lama.map((r) => r.id_pemakaian));
    if (errHapus) {
      if (idBaru.length) await supabase.from('pemakaian_bahan').delete().in('id_pemakaian', idBaru);
      await batalkanStok();
      return handleDbError(res, errHapus, 'mengganti pemakaian bahan');
    }
  }

  const { data, error } = await supabase.from('work_order').select(SELECT).eq('id_wo', id).single();
  if (error) return handleDbError(res, error, 'mengambil work order');
  return ok(res, data, 'Bahan work order berhasil diperbarui, stok disesuaikan');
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
  const { data, error } = await supabase.from('work_order').select(SELECT).eq('id_wo', id).maybeSingle();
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

<<<<<<< Updated upstream
module.exports = { create, list, detail, updateStatus, ubahBahan };
=======
module.exports = { create, list, detail, updateStatus, ubahBahan };
>>>>>>> Stashed changes

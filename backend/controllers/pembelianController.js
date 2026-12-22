const supabase = require('../config/supabase');
const { ok, created, fail } = require('../utils/response');
const { validate, isBlank, isDate } = require('../utils/validate');
const { handleDbError } = require('../utils/dbError');

const SELECT = '*, items:pembelian_detail(*)';

const itemRules = {
  jenis_bahan: { label: 'Jenis bahan', required: true, type: 'enum', values: ['kain', 'bahan_pendukung'] },
  id_kain: { label: 'Kain', type: 'int', min: 1 },
  id_bahan: { label: 'Bahan pendukung', type: 'int', min: 1 },
  jumlah: { label: 'Jumlah', required: true, type: 'int', min: 1 },
  harga_satuan: { label: 'Harga satuan', required: true, type: 'number', min: 0 },
};

const headerRules = {
  tanggal: { label: 'Tanggal', type: 'date' },
  keterangan: { label: 'Keterangan', type: 'string' },
  total_biaya: { label: 'Total biaya', type: 'number', min: 0 },
};

// Memanggil fungsi SQL ubah_stok (atomik) untuk tiap item. sign: +1 tambah stok, -1 kurangi stok.
// Nilai `jumlah` boleh negatif (dipakai untuk selisih saat rincian pembelian diubah).
async function applyStock(items, sign) {
  const applied = [];
  for (const it of items) {
    const jenis = it.jenis_bahan;
    const id = jenis === 'kain' ? it.id_kain : it.id_bahan;
    const { error } = await supabase.rpc('ubah_stok', {
      p_jenis: jenis, p_id: id, p_delta: sign * it.jumlah,
    });
    if (error) return { error, applied };
    applied.push(it);
  }
  return { error: null, applied };
}

const rollbackStock = (applied, sign) => (applied.length ? applyStock(applied, -sign) : null);

// Validasi daftar rincian item (dipakai saat tambah dan ubah). Mengembalikan item yang sudah bersih.
function bacaItems(rawItems, errors) {
  const items = [];
  rawItems.forEach((raw, i) => {
    const r = validate(raw, itemRules);
    r.errors.forEach((e) => errors.push(`Item ${i + 1}: ${e}`));
    if (r.errors.length) return;
    if (r.clean.jenis_bahan === 'kain' && !r.clean.id_kain) errors.push(`Item ${i + 1}: Kain wajib dipilih`);
    if (r.clean.jenis_bahan === 'bahan_pendukung' && !r.clean.id_bahan) errors.push(`Item ${i + 1}: Bahan pendukung wajib dipilih`);
    const item = { ...r.clean };
    if (item.jenis_bahan === 'kain') delete item.id_bahan; else delete item.id_kain;
    items.push(item);
  });
  return items;
}

const hitungTotalItems = (items) => items.reduce((t, it) => t + it.jumlah * it.harga_satuan, 0);

const kunciItem = (it) => `${it.jenis_bahan}:${it.jenis_bahan === 'kain' ? it.id_kain : it.id_bahan}`;

// Selisih stok antara rincian lama dan rincian baru (hanya item yang jumlahnya berubah)
function hitungSelisihStok(lama, baru) {
  const peta = new Map();
  const tambah = (it, tanda) => {
    const k = kunciItem(it);
    const cur = peta.get(k) || { jenis_bahan: it.jenis_bahan, id_kain: it.id_kain, id_bahan: it.id_bahan, jumlah: 0 };
    cur.jumlah += tanda * Number(it.jumlah);
    peta.set(k, cur);
  };
  lama.forEach((it) => tambah(it, -1));
  baru.forEach((it) => tambah(it, +1));
  return [...peta.values()].filter((it) => it.jumlah !== 0);
}

// Sequence Tambah Pembelian Bahan: form -> simpan_Pembelian_bahan() -> sukses
async function create(req, res) {
  const body = req.body || {};
  const errors = [];

  const header = validate(body, headerRules);
  errors.push(...header.errors);

  const rawItems = Array.isArray(body.items) ? body.items : [];
  const items = bacaItems(rawItems, errors);

  if (items.length === 0 && isBlank(body.total_biaya)) {
    errors.push('Isi rincian item pembelian atau total biaya');
  }
  if (errors.length) return fail(res, 'Input tidak valid', 400, errors);

  // Total biaya dihitung dari rincian bila ada
  const total = items.length ? hitungTotalItems(items) : header.clean.total_biaya;

  const { data: pembelian, error: errHeader } = await supabase
    .from('pembelian_bahan')
    .insert({ ...header.clean, total_biaya: total })
    .select()
    .single();
  if (errHeader) return handleDbError(res, errHeader, 'menyimpan pembelian bahan');

  if (items.length) {
    const rows = items.map((it) => ({ ...it, id_pembelian: pembelian.id_pembelian }));
    const { error: errDetail } = await supabase.from('pembelian_detail').insert(rows);
    if (errDetail) {
      await supabase.from('pembelian_bahan').delete().eq('id_pembelian', pembelian.id_pembelian);
      return handleDbError(res, errDetail, 'menyimpan rincian pembelian');
    }

    const { error: errStok, applied } = await applyStock(items, +1);
    if (errStok) {
      await rollbackStock(applied, +1);
      await supabase.from('pembelian_bahan').delete().eq('id_pembelian', pembelian.id_pembelian);
      return handleDbError(res, errStok, 'memperbarui stok bahan');
    }
  }

  const { data, error } = await supabase
    .from('pembelian_bahan').select(SELECT).eq('id_pembelian', pembelian.id_pembelian).single();
  if (error) return handleDbError(res, error, 'mengambil pembelian bahan');
  return created(res, data, 'Pembelian bahan berhasil ditambahkan');
}

async function list(req, res) {
  const { mulai, selesai } = req.query;
  if ((mulai && !isDate(mulai)) || (selesai && !isDate(selesai))) {
    return fail(res, 'Tanggal harus berformat YYYY-MM-DD', 400);
  }
  let query = supabase.from('pembelian_bahan').select(SELECT).order('tanggal', { ascending: false });
  if (mulai) query = query.gte('tanggal', mulai);
  if (selesai) query = query.lte('tanggal', selesai);
  const { data, error } = await query;
  if (error) return handleDbError(res, error, 'mengambil data pembelian bahan');
  return ok(res, data, 'Data pembelian bahan berhasil diambil');
}

async function detail(req, res) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return fail(res, 'ID tidak valid', 400);
  const { data, error } = await supabase
    .from('pembelian_bahan').select(SELECT).eq('id_pembelian', id).maybeSingle();
  if (error) return handleDbError(res, error, 'mengambil pembelian bahan');
  if (!data) return fail(res, 'Pembelian bahan tidak ditemukan', 404);
  return ok(res, data, 'Data pembelian bahan berhasil diambil');
}

// DF-17: ubah rincian item. Rincian lama diganti rincian baru, total biaya dihitung ulang,
// dan stok disesuaikan dengan selisihnya. Bila ada langkah yang gagal, perubahan sebelumnya dibatalkan.
async function ubahDenganRincian(res, id, clean, items) {
  const { data: lama, error: errGet } = await supabase
    .from('pembelian_bahan').select(SELECT).eq('id_pembelian', id).maybeSingle();
  if (errGet) return handleDbError(res, errGet, 'mengambil pembelian bahan');
  if (!lama) return fail(res, 'Pembelian bahan tidak ditemukan', 404);

  const itemsLama = lama.items || [];
  const selisih = hitungSelisihStok(itemsLama, items);

  // 1. Sesuaikan stok sebesar selisih
  const { error: errStok, applied } = await applyStock(selisih, +1);
  if (errStok) {
    await rollbackStock(applied, +1);
    if (errStok.code === '23514') {
      return fail(res, 'Perubahan tidak dapat disimpan karena stok bahan sudah terpakai', 409);
    }
    return handleDbError(res, errStok, 'memperbarui stok bahan');
  }
  const batalkanStok = () => rollbackStock(applied, +1);

  // 2. Simpan rincian baru
  const baris = items.map((it) => ({ ...it, id_pembelian: id }));
  const { data: baru, error: errInsert } = await supabase
    .from('pembelian_detail').insert(baris).select('id_detail');
  if (errInsert) {
    await batalkanStok();
    return handleDbError(res, errInsert, 'menyimpan rincian pembelian');
  }
  const hapusRincianBaru = () => supabase
    .from('pembelian_detail').delete().in('id_detail', baru.map((r) => r.id_detail));

  // 3. Perbarui header dengan total biaya hasil hitung ulang
  const { error: errHeader } = await supabase
    .from('pembelian_bahan').update({ ...clean, total_biaya: hitungTotalItems(items) }).eq('id_pembelian', id);
  if (errHeader) {
    await hapusRincianBaru();
    await batalkanStok();
    return handleDbError(res, errHeader, 'memperbarui pembelian bahan');
  }

  // 4. Hapus rincian lama
  if (itemsLama.length) {
    const { error: errHapus } = await supabase
      .from('pembelian_detail').delete().in('id_detail', itemsLama.map((r) => r.id_detail));
    if (errHapus) {
      await supabase.from('pembelian_bahan')
        .update({ tanggal: lama.tanggal, keterangan: lama.keterangan, total_biaya: lama.total_biaya })
        .eq('id_pembelian', id);
      await hapusRincianBaru();
      await batalkanStok();
      return handleDbError(res, errHapus, 'mengganti rincian pembelian');
    }
  }

  const { data, error } = await supabase
    .from('pembelian_bahan').select(SELECT).eq('id_pembelian', id).single();
  if (error) return handleDbError(res, error, 'mengambil pembelian bahan');
  return ok(res, data, 'Pembelian bahan berhasil diperbarui');
}

// Sequence Update Pembelian Bahan:
//  - dengan `items`: ubah rincian, total dihitung ulang, stok disesuaikan (DF-17)
//  - tanpa `items`: ubah tanggal/keterangan (dan total biaya bila pembelian tanpa rincian)
async function update(req, res) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return fail(res, 'ID tidak valid', 400);

  const body = req.body || {};
  const { errors, clean } = validate(body, headerRules, { partial: true });

  const adaItems = body.items !== undefined;
  let items = [];
  if (adaItems) {
    if (!Array.isArray(body.items) || body.items.length === 0) errors.push('Rincian item minimal 1');
    else items = bacaItems(body.items, errors);
  }
  if (errors.length) return fail(res, 'Input tidak valid', 400, errors);

  if (adaItems) {
    delete clean.total_biaya; // total selalu dihitung dari rincian
    return ubahDenganRincian(res, id, clean, items);
  }

  if (Object.keys(clean).length === 0) return fail(res, 'Tidak ada data yang diubah', 400);

  if (clean.total_biaya !== undefined) {
    const { count, error: errCount } = await supabase
      .from('pembelian_detail').select('id_detail', { count: 'exact', head: true }).eq('id_pembelian', id);
    if (errCount) return handleDbError(res, errCount, 'memeriksa rincian pembelian');
    if (count > 0) {
      return fail(res, 'Total biaya dihitung otomatis dari rincian item dan tidak dapat diubah langsung', 400);
    }
  }

  const { data, error } = await supabase
    .from('pembelian_bahan').update(clean).eq('id_pembelian', id).select(SELECT);
  if (error) return handleDbError(res, error, 'memperbarui pembelian bahan');
  if (!data || data.length === 0) return fail(res, 'Pembelian bahan tidak ditemukan', 404);
  return ok(res, data[0], 'Pembelian bahan berhasil diperbarui');
}

// Sequence Hapus Pembelian: stok dikembalikan (dikurangi) sebelum data dihapus
async function remove(req, res) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return fail(res, 'ID tidak valid', 400);

  const { data: pembelian, error: errGet } = await supabase
    .from('pembelian_bahan').select(SELECT).eq('id_pembelian', id).maybeSingle();
  if (errGet) return handleDbError(res, errGet, 'mengambil pembelian bahan');
  if (!pembelian) return fail(res, 'Pembelian bahan tidak ditemukan', 404);

  const items = pembelian.items || [];
  const { error: errStok, applied } = await applyStock(items, -1);
  if (errStok) {
    await rollbackStock(applied, -1);
    if (errStok.code === '23514') {
      return fail(res, 'Pembelian tidak dapat dihapus karena stok bahan sudah terpakai', 409);
    }
    return handleDbError(res, errStok, 'mengembalikan stok bahan');
  }

  const { error } = await supabase.from('pembelian_bahan').delete().eq('id_pembelian', id);
  if (error) {
    await rollbackStock(applied, -1);
    return handleDbError(res, error, 'menghapus pembelian bahan');
  }
  return ok(res, pembelian, 'Pembelian bahan berhasil dihapus');
}

// Sequence Hitung Total Pembelian Bahan: Hitung_Total() -> ambil_data_pembelian() -> total biaya
async function hitungTotal(req, res) {
  const { mulai, selesai } = req.query;
  if ((mulai && !isDate(mulai)) || (selesai && !isDate(selesai))) {
    return fail(res, 'Tanggal harus berformat YYYY-MM-DD', 400);
  }
  let query = supabase.from('pembelian_bahan').select('total_biaya');
  if (mulai) query = query.gte('tanggal', mulai);
  if (selesai) query = query.lte('tanggal', selesai);
  const { data, error } = await query;
  if (error) return handleDbError(res, error, 'menghitung total pembelian');

  const totalBiaya = (data || []).reduce((t, r) => t + Number(r.total_biaya || 0), 0);
  return ok(
    res,
    { mulai: mulai || null, selesai: selesai || null, jumlah_transaksi: data.length, total_biaya: totalBiaya },
    'Total pembelian bahan berhasil dihitung'
  );
}

module.exports = { create, list, detail, update, remove, hitungTotal };

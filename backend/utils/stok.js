const supabase = require('../config/supabase');

// Memanggil fungsi SQL ubah_stok (atomik) untuk tiap item. sign: +1 tambah stok, -1 kurangi stok.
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

module.exports = { applyStock, rollbackStock };

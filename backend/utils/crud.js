const supabase = require('../config/supabase');
const { ok, created, fail } = require('./response');
const { validate } = require('./validate');
const { handleDbError } = require('./dbError');

/**
 * Pabrik controller CRUD untuk satu tabel.
 * opts: { table, idCol, label, rules, orderBy, select, beforeSave, beforeDelete, afterChange }
 *   beforeSave(clean, id)        -> pesan error (string) atau null, dipanggil sebelum simpan
 *   beforeDelete(id)             -> pesan error (string) atau null, dipanggil sebelum hapus
 *   afterChange({ before, after }) -> dipanggil setelah tambah / ubah / hapus berhasil
 */
function makeCrud({
  table, idCol, label, rules, orderBy, select = '*', beforeSave, beforeDelete, afterChange,
}) {
  const parseId = (req) => {
    const id = Number(req.params.id);
    return Number.isInteger(id) && id > 0 ? id : null;
  };

  // Kegagalan hook tidak boleh menggagalkan respons yang sudah berhasil
  const jalankanAfter = async (perubahan) => {
    if (!afterChange) return;
    try {
      await afterChange(perubahan);
    } catch (err) {
      console.error(`[${table}] afterChange gagal:`, err.message);
    }
  };

  return {
    // lihat daftar (sequence "Lihat ...")
    async list(req, res) {
      const { data, error } = await supabase
        .from(table)
        .select(select)
        .order(orderBy || idCol, { ascending: true });
      if (error) return handleDbError(res, error, `mengambil data ${label}`);
      return ok(res, data, `Data ${label} berhasil diambil`);
    },

    async detail(req, res) {
      const id = parseId(req);
      if (!id) return fail(res, 'ID tidak valid', 400);
      const { data, error } = await supabase.from(table).select(select).eq(idCol, id).maybeSingle();
      if (error) return handleDbError(res, error, `mengambil data ${label}`);
      if (!data) return fail(res, `${label} tidak ditemukan`, 404);
      return ok(res, data, `Data ${label} berhasil diambil`);
    },

    // tambah (sequence "Tambah ...")
    async create(req, res) {
      const { errors, clean } = validate(req.body, rules);
      if (errors.length) return fail(res, 'Input tidak valid', 400, errors);
      if (beforeSave) {
        const msg = await beforeSave(clean, null);
        if (msg) return fail(res, msg, 400);
      }
      const { data, error } = await supabase.from(table).insert(clean).select().single();
      if (error) return handleDbError(res, error, `menyimpan ${label}`);
      await jalankanAfter({ before: null, after: data });
      return created(res, data, `${label} berhasil ditambahkan`);
    },

    // ubah (sequence "Update ...")
    async update(req, res) {
      const id = parseId(req);
      if (!id) return fail(res, 'ID tidak valid', 400);
      const { errors, clean } = validate(req.body, rules, { partial: true });
      if (errors.length) return fail(res, 'Input tidak valid', 400, errors);
      if (Object.keys(clean).length === 0) return fail(res, 'Tidak ada data yang diubah', 400);
      if (beforeSave) {
        const msg = await beforeSave(clean, id);
        if (msg) return fail(res, msg, 400);
      }

      let before = null;
      if (afterChange) {
        const lama = await supabase.from(table).select('*').eq(idCol, id).maybeSingle();
        before = lama.data || null;
      }

      const { data, error } = await supabase.from(table).update(clean).eq(idCol, id).select();
      if (error) return handleDbError(res, error, `memperbarui ${label}`);
      if (!data || data.length === 0) return fail(res, `${label} tidak ditemukan`, 404);
      await jalankanAfter({ before, after: data[0] });
      return ok(res, data[0], `${label} berhasil diperbarui`);
    },

    // hapus (sequence "Hapus ...")
    async remove(req, res) {
      const id = parseId(req);
      if (!id) return fail(res, 'ID tidak valid', 400);
      if (beforeDelete) {
        const msg = await beforeDelete(id);
        if (msg) return fail(res, msg, 400);
      }
      const { data, error } = await supabase.from(table).delete().eq(idCol, id).select();
      if (error) return handleDbError(res, error, `menghapus ${label}`);
      if (!data || data.length === 0) return fail(res, `${label} tidak ditemukan`, 404);
      await jalankanAfter({ before: data[0], after: null });
      return ok(res, data[0], `${label} berhasil dihapus`);
    },
  };
}

module.exports = { makeCrud };

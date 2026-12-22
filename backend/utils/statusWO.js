// DF-06: status work order mengikuti progres QC.
// Selesai bila total QC (lolos + reject) >= jumlah produksi, selain itu proses.
const supabase = require('../config/supabase');

async function sinkronStatusWO(idWo) {
  const { data: wo, error: errWo } = await supabase
    .from('work_order').select('id_wo, jumlah_produksi, status').eq('id_wo', idWo).maybeSingle();
  if (errWo || !wo) return;

  const { data: qc, error: errQc } = await supabase
    .from('hasil_qc').select('jumlah_lolos, jumlah_reject').eq('id_wo', idWo);
  if (errQc) return;

  const totalQc = (qc || []).reduce(
    (t, r) => t + (Number(r.jumlah_lolos) || 0) + (Number(r.jumlah_reject) || 0), 0,
  );
  const status = totalQc >= wo.jumlah_produksi ? 'selesai' : 'proses';
  if (status !== wo.status) {
    await supabase.from('work_order').update({ status }).eq('id_wo', idWo);
  }
}

// Dipakai sebagai hook afterChange pada CRUD Hasil QC: sinkronkan WO sebelum dan sesudah perubahan
async function sinkronDariPerubahanQc({ before, after }) {
  const ids = [...new Set([before && before.id_wo, after && after.id_wo].filter(Boolean))];
  for (const id of ids) {
    try {
      await sinkronStatusWO(id);
    } catch (err) {
      console.error('[STATUS WO]', err.message);
    }
  }
}

module.exports = { sinkronStatusWO, sinkronDariPerubahanQc };

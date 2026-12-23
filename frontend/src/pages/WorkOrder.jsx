import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { Confirm, Modal } from '../components/Modal';
import { Empty, FormErrors, Loading, LoadError, PageHeader, StatusBadge } from '../components/ui';
import { angka, hariIni, tgl } from '../utils/format';

const bahanKosong = () => ({ jenis_bahan: 'kain', id: '', jumlah: '' });

// Owner: BuatWorkOrder (POST /work-order), termasuk bahan yang dipakai (stok berkurang otomatis),
// dan ubah bahan selama status proses (PUT /work-order/:id/bahan, stok disesuaikan dengan selisih).
// Owner & Admin: lihat daftar dan ubah status
// (MulaiProduksi / SelesaiProduksi -> PATCH /work-order/:id/status).
export default function WorkOrder() {
  const { isOwner } = useAuth();
  const toast = useToast();

  const [rows, setRows] = useState([]);
  const [status, setStatus] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  const [modal, setModal] = useState(false);
  const [form, setForm] = useState({});
  const [formError, setFormError] = useState(null);
  const [pesanJumlah, setPesanJumlah] = useState(''); // pesan validasi jumlah produksi
  const [models, setModels] = useState([]);
  const [tims, setTims] = useState([]);
  const [kainList, setKainList] = useState([]);       // stok kain (untuk bahan yang dipakai)
  const [bahanList, setBahanList] = useState([]);     // stok bahan pendukung
  const [bahanRows, setBahanRows] = useState([]);     // bahan yang dipakai pada work order ini
  const [pesanBahan, setPesanBahan] = useState('');
  const [bahanLama, setBahanLama] = useState({});     // jumlah bahan lama per bahan (saat ubah bahan)
  const [editBahan, setEditBahan] = useState(null);   // work order yang bahannya sedang diubah
  const [saving, setSaving] = useState(false);
  const [confirm, setConfirm] = useState(null); // { row, next }

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      setRows(await api.get('/work-order', { status }));
    } catch (e) {
      setLoadError(e.message);
    } finally {
      setLoading(false);
    }
  }, [status]);

  useEffect(() => { load(); }, [load]);

  const openCreate = async () => {
    setForm({ tanggal: hariIni(), jumlah_produksi: '', id_model: '', id_tim: '' });
    setFormError(null);
    setPesanJumlah('');
    setPesanBahan('');
    setBahanRows([]);
    setBahanLama({});
    setModal(true);
    try {
      const [m, t, k, b] = await Promise.all([
        api.get('/model-produksi'), api.get('/tim-produksi'), api.get('/kain'), api.get('/bahan-pendukung'),
      ]);
      setModels(m);
      setTims(t);
      setKainList(k);
      setBahanList(b);
    } catch (e) {
      setFormError(e);
    }
  };

  // Data bahan (nama + stok) untuk satu baris pemakaian
  const infoBahan = (r) => {
    if (!r.id) return null;
    if (r.jenis_bahan === 'kain') {
      const k = kainList.find((x) => String(x.id_kain) === String(r.id));
      return k ? { nama: k.nama_kain, stok: Number(k.stok) || 0 } : null;
    }
    const b = bahanList.find((x) => String(x.id_bahan) === String(r.id));
    return b ? { nama: b.nama_bahan, stok: Number(b.stok) || 0 } : null;
  };

  const setBahan = (i, patch) => setBahanRows((l) => l.map((r, idx) => (idx === i ? { ...r, ...patch } : r)));

  // Validasi bahan yang dipakai (baris yang sama sekali kosong diabaikan).
  // Pemakaian tambahan (jumlah baru dikurangi jumlah lama) tidak boleh melebihi stok saat ini.
  const validasiBahan = () => {
    const dipakai = bahanRows.filter((r) => r.id !== '' || r.jumlah !== '');
    const total = {};
    for (const r of dipakai) {
      const info = infoBahan(r);
      const n = Number(r.jumlah);
      if (!info) return { pesan: 'Pilih bahan pada setiap baris bahan yang dipakai.' };
      if (!Number.isInteger(n) || n < 1) return { pesan: `Jumlah ${info.nama} harus berupa bilangan bulat minimal 1.` };
      const kunci = `${r.jenis_bahan}:${r.id}`;
      total[kunci] = (total[kunci] || 0) + n;
      const tambahan = total[kunci] - (bahanLama[kunci] || 0);
      if (tambahan > info.stok) return { pesan: `Stok ${info.nama} tidak cukup (tersedia ${angka(info.stok)}).` };
    }
    return { dipakai };
  };

  const bentukBahan = (dipakai) => dipakai.map((r) => ({
    jenis_bahan: r.jenis_bahan,
    [r.jenis_bahan === 'kain' ? 'id_kain' : 'id_bahan']: Number(r.id),
    jumlah: Number(r.jumlah),
  }));

  const openEditBahan = (w) => {
    setFormError(null);
    setPesanBahan('');
    const lama = {};
    const awal = (w.pemakaian || []).map((p) => {
      const idBahan = p.jenis_bahan === 'kain' ? p.id_kain : p.id_bahan;
      const kunci = `${p.jenis_bahan}:${idBahan}`;
      lama[kunci] = (lama[kunci] || 0) + p.jumlah;
      return { jenis_bahan: p.jenis_bahan, id: String(idBahan), jumlah: String(p.jumlah) };
    });
    setBahanLama(lama);
    setBahanRows(awal);
    setEditBahan(w);
    Promise.all([api.get('/kain'), api.get('/bahan-pendukung')])
      .then(([k, b]) => { setKainList(k); setBahanList(b); })
      .catch((e) => setFormError(e));
  };

  const simpanBahan = async (e) => {
    e.preventDefault();
    const v = validasiBahan();
    if (v.pesan) { setPesanBahan(v.pesan); return; }
    setPesanBahan('');
    setSaving(true);
    setFormError(null);
    try {
      await api.put(`/work-order/${editBahan.id_wo}/bahan`, { bahan: bentukBahan(v.dipakai) });
      toast(`Bahan WO #${editBahan.id_wo} berhasil diperbarui, stok disesuaikan`);
      setEditBahan(null);
      load();
    } catch (err) {
      setFormError(err);
    } finally {
      setSaving(false);
    }
  };

  const create = async (e) => {
    e.preventDefault();

    // domain check, jumlah produksi minimal 1
    if (Number(form.jumlah_produksi) < 1) {
      setPesanJumlah('Jumlah produksi minimal 1.');
      return;
    }

    const v = validasiBahan();
    if (v.pesan) { setPesanBahan(v.pesan); return; }
    const dipakai = v.dipakai;
    setPesanBahan('');

    setSaving(true);
    setFormError(null);
    try {
      const body = { tanggal: form.tanggal, jumlah_produksi: Number(form.jumlah_produksi), id_model: Number(form.id_model) };
      if (form.id_tim) body.id_tim = Number(form.id_tim);
      if (dipakai.length) {
        body.bahan = bentukBahan(dipakai);
      }
      await api.post('/work-order', body);
      toast(dipakai.length ? 'Work order berhasil dibuat, stok bahan berkurang' : 'Work order berhasil dibuat');
      setModal(false);
      load();
    } catch (err) {
      setFormError(err);
    } finally {
      setSaving(false);
    }
  };

  const ubahStatus = async () => {
    setSaving(true);
    try {
      await api.patch(`/work-order/${confirm.row.id_wo}/status`, { status: confirm.next });
      toast(`Status WO #${confirm.row.id_wo} menjadi "${confirm.next}"`);
      load();
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      setSaving(false);
      setConfirm(null);
    }
  };

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  // data-type check, karakter non-angka ditolak dan muncul pesan singkat
  const setJumlah = (e) => {
    const nilai = e.target.value;
    const bersih = nilai.replace(/\D/g, ''); // buang semua karakter non-angka
    setPesanJumlah(nilai !== bersih ? 'Jumlah produksi hanya boleh berisi angka.' : '');
    setForm((f) => ({ ...f, jumlah_produksi: bersih }));
  };

  const renderBahanEditor = () => (
    <div className="items">
      <label>Bahan yang dipakai (opsional, stok berkurang otomatis)</label>
      {bahanRows.map((r, i) => {
        const info = infoBahan(r);
        const n = Number(r.jumlah) || 0;
        const delta = n - (bahanLama[`${r.jenis_bahan}:${r.id}`] || 0);
        const sisa = info ? info.stok - delta : null;
        return (
          <div className="item-row" key={i}>
            <select value={r.jenis_bahan} onChange={(e) => setBahan(i, { jenis_bahan: e.target.value, id: '' })}>
              <option value="kain">Kain</option>
              <option value="bahan_pendukung">Bahan pendukung</option>
            </select>
            <select value={r.id} onChange={(e) => setBahan(i, { id: e.target.value })}>
              <option value="">Pilih...</option>
              {r.jenis_bahan === 'kain'
                ? kainList.map((k) => <option key={k.id_kain} value={k.id_kain}>{k.nama_kain}</option>)
                : bahanList.map((b) => <option key={b.id_bahan} value={b.id_bahan}>{b.nama_bahan}</option>)}
            </select>
            <input type="number" min="1" placeholder="Jumlah dipakai" value={r.jumlah} onChange={(e) => setBahan(i, { jumlah: e.target.value })} />
            <span className="muted">{info ? `Stok: ${angka(info.stok)}` : 'Stok: -'}</span>
            <span className="subtotal" style={sisa !== null && sisa < 0 ? { color: '#c0392b' } : undefined}>
              {info && r.jumlah !== '' ? `Sisa: ${angka(sisa)}` : ''}
            </span>
            <button type="button" className="icon-btn" onClick={() => setBahanRows((l) => l.filter((_, idx) => idx !== i))} aria-label="Hapus bahan">x</button>
          </div>
        );
      })}
      <div className="items-foot">
        <button type="button" className="btn ghost sm" onClick={() => setBahanRows((l) => [...l, bahanKosong()])}>+ Tambah bahan</button>
      </div>
      {pesanBahan && <small style={{ color: '#c0392b' }}>{pesanBahan}</small>}
    </div>
  );

  const namaPakai = (p) => (p.jenis_bahan === 'kain' ? p.kain?.nama_kain : p.bahan_pendukung?.nama_bahan) || '-';

  return (
    <>
      <PageHeader title="Work Order" subtitle="Perintah produksi: dibuat Owner, status diperbarui saat produksi berjalan">
        <select className="inline-select" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">Semua status</option>
          <option value="proses">Proses</option>
          <option value="selesai">Selesai</option>
        </select>
        {isOwner && <button className="btn primary" onClick={openCreate}>+ Buat Work Order</button>}
      </PageHeader>

      <div className="card">
        {loading ? <Loading />
          : loadError ? <LoadError message={loadError} onRetry={load} />
          : rows.length === 0 ? <Empty>Belum ada work order.</Empty>
          : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr><th>ID</th><th>Tanggal</th><th>Model</th><th>Tim</th><th>Bahan Dipakai</th><th className="right">Jumlah</th><th>Status</th><th className="right">Aksi</th></tr>
                </thead>
                <tbody>
                  {rows.map((w) => (
                    <tr key={w.id_wo}>
                      <td>#{w.id_wo}</td>
                      <td>{tgl(w.tanggal)}</td>
                      <td>{w.model?.nama_model || '-'}</td>
                      <td>{w.tim ? `${w.tim.nama_karyawan} (${w.tim.jenis_tim})` : '-'}</td>
                      <td>
                        {w.pemakaian?.length ? (
                          <ul className="mini-list">
                            {w.pemakaian.map((p) => <li key={p.id_pemakaian}>{namaPakai(p)}: {angka(p.jumlah)}</li>)}
                          </ul>
                        ) : <span className="muted">-</span>}
                      </td>
                      <td className="right">{angka(w.jumlah_produksi)}</td>
                      <td><StatusBadge status={w.status} /></td>
                      <td className="right nowrap">
                        {isOwner && w.status === 'proses' && (
                          <><button className="btn ghost sm" onClick={() => openEditBahan(w)}>Ubah bahan</button>{' '}</>
                        )}
                        {w.status === 'proses'
                          ? <button className="btn ok sm" onClick={() => setConfirm({ row: w, next: 'selesai' })}>Tandai selesai</button>
                          : <button className="btn ghost sm" onClick={() => setConfirm({ row: w, next: 'proses' })}>Kembalikan ke proses</button>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
      </div>

      {modal && (
        <Modal title="Buat Work Order" onClose={() => !saving && setModal(false)} wide>
          <form onSubmit={create}>
            <FormErrors error={formError} />
            <div className="form-grid">
              <div className="field">
                <label>Tanggal</label>
                <input type="date" value={form.tanggal} onChange={set('tanggal')} required />
              </div>
              <div className="field">
                <label>Jumlah produksi <span className="req">*</span></label>
                <input
                  type="text"
                  inputMode="numeric"
                  value={form.jumlah_produksi}
                  onChange={setJumlah}
                  required
                />
                {pesanJumlah && <small style={{ color: '#c0392b' }}>{pesanJumlah}</small>}
              </div>
              <div className="field full">
                <label>Model produksi <span className="req">*</span></label>
                <select value={form.id_model} onChange={set('id_model')} required>
                  <option value="">Pilih model...</option>
                  {models.map((m) => <option key={m.id_model} value={m.id_model}>{m.nama_model}</option>)}
                </select>
              </div>
              <div className="field full">
                <label>Tim produksi (opsional)</label>
                <select value={form.id_tim} onChange={set('id_tim')}>
                  <option value="">Tanpa tim</option>
                  {tims.map((t) => <option key={t.id_karyawan} value={t.id_karyawan}>{t.nama_karyawan} ({t.jenis_tim})</option>)}
                </select>
              </div>
            </div>

            {renderBahanEditor()}

            <div className="modal-actions">
              <button type="button" className="btn ghost" onClick={() => setModal(false)} disabled={saving}>Batal</button>
              <button className="btn primary" disabled={saving}>{saving ? 'Menyimpan...' : 'Buat Work Order'}</button>
            </div>
          </form>
        </Modal>
      )}

      {editBahan && (
        <Modal title={`Ubah Bahan WO #${editBahan.id_wo}`} onClose={() => !saving && setEditBahan(null)} wide>
          <form onSubmit={simpanBahan}>
            <FormErrors error={formError} />
            <p className="muted">
              {editBahan.model?.nama_model || '-'} - {angka(editBahan.jumlah_produksi)} pcs.
              Stok disesuaikan otomatis: berkurang bila pemakaian naik, kembali bila pemakaian turun.
            </p>
            {renderBahanEditor()}
            <div className="modal-actions">
              <button type="button" className="btn ghost" onClick={() => setEditBahan(null)} disabled={saving}>Batal</button>
              <button className="btn primary" disabled={saving}>{saving ? 'Menyimpan...' : 'Simpan'}</button>
            </div>
          </form>
        </Modal>
      )}

      {confirm && (
        <Confirm
          title="Ubah status work order"
          message={`Ubah status WO #${confirm.row.id_wo} menjadi "${confirm.next}"?`}
          confirmText="Ya, ubah"
          busy={saving}
          onConfirm={ubahStatus}
          onCancel={() => setConfirm(null)}
        />
      )}
    </>
  );
}

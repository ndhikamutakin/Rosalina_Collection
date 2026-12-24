import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { useToast } from '../context/ToastContext';
import { Empty, Loading, LoadError, PageHeader, StatusBadge } from '../components/ui';
import { angka, hariIni, tgl } from '../utils/format';

// Sequence Lihat Laporan Produksi : GET /laporan/produksi?mulai=&selesai=
// Sequence Unduh Laporan Produksi : GET /laporan/produksi/unduh?format=pdf|xlsx&mulai=&selesai=
// DF-07: tanggal awal dan tanggal akhir dipisah, data baru dimuat setelah tombol "Terapkan Filter" ditekan.
export default function Laporan() {
  const toast = useToast();
  const [awal, setAwal] = useState(hariIni());   // isi kolom (belum diterapkan)
  const [akhir, setAkhir] = useState(hariIni());
  const [filter, setFilter] = useState({ mulai: hariIni(), selesai: hariIni() }); // filter yang sedang diterapkan
  const [pesan, setPesan] = useState('');
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [unduhan, setUnduhan] = useState('');

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError('');
    api.get('/laporan/produksi', { mulai: filter.mulai, selesai: filter.selesai })
      .then((d) => alive && setData(d))
      .catch((e) => alive && setError(e.message))
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [filter]);

  const terapkan = () => {
    if (!awal || !akhir) {
      setPesan('Tanggal awal dan tanggal akhir wajib diisi.');
      return;
    }
    if (akhir < awal) { // format YYYY-MM-DD bisa dibandingkan langsung sebagai teks
      setPesan('Tanggal akhir tidak boleh sebelum tanggal awal.');
      return;
    }
    setPesan('');
    setFilter({ mulai: awal, selesai: akhir });
  };

  const unduh = async (format) => {
    setUnduhan(format);
    try {
      const { blob, filename } = await api.download('/laporan/produksi/unduh', {
        format, mulai: filter.mulai, selesai: filter.selesai,
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename || `laporan-produksi-${filter.mulai}-sd-${filter.selesai}.${format}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast('Laporan berhasil diunduh');
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      setUnduhan('');
    }
  };

  return (
    <>
      <PageHeader title="Laporan Produksi" subtitle="Rekap total produksi, produk selesai (lolos QC), dan gagal QC">
        <button className="btn ghost" disabled={!!unduhan} onClick={() => unduh('pdf')}>{unduhan === 'pdf' ? 'Mengunduh...' : 'Unduh PDF'}</button>
        <button className="btn primary" disabled={!!unduhan} onClick={() => unduh('xlsx')}>{unduhan === 'xlsx' ? 'Mengunduh...' : 'Unduh Excel'}</button>
      </PageHeader>

      <div className="card filter-bar">
        <div className="field">
          <label htmlFor="tanggal_awal">Tanggal Awal</label>
          <input id="tanggal_awal" type="date" value={awal} onChange={(e) => setAwal(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="tanggal_akhir">Tanggal Akhir</label>
          <input id="tanggal_akhir" type="date" value={akhir} onChange={(e) => setAkhir(e.target.value)} />
        </div>
        <div className="field">
          <label>&nbsp;</label>
          <button type="button" className="btn primary" onClick={terapkan} disabled={loading}>Terapkan Filter</button>
        </div>
        {pesan && <small style={{ color: '#c0392b' }}>{pesan}</small>}
        {data && !pesan && <div className="range muted">Rentang: <strong>{tgl(data.mulai)}</strong> s.d. <strong>{tgl(data.selesai)}</strong></div>}
      </div>

      {loading ? <Loading /> : error ? <LoadError message={error} /> : data && (
        <>
          <div className="stat-grid three">
            <div className="stat"><span>Total Produksi</span><strong>{angka(data.total_produksi)}</strong></div>
            <div className="stat ok"><span>Produk Selesai (lolos QC)</span><strong>{angka(data.produk_selesai)}</strong></div>
            <div className="stat danger"><span>Gagal QC (reject)</span><strong>{angka(data.gagal_qc)}</strong></div>
          </div>
          <div className="card">
            <h3 className="card-title">Work Order pada Periode</h3>
            {data.work_order.length === 0 ? <Empty>Tidak ada work order pada periode ini.</Empty> : (
              <div className="table-wrap">
                <table>
                  <thead><tr><th>No</th><th>Tanggal</th><th>ID WO</th><th>Model</th><th className="right">Jumlah</th><th>Status</th></tr></thead>
                  <tbody>
                    {data.work_order.map((w, i) => (
                      <tr key={w.id_wo}>
                        <td>{i + 1}</td><td>{tgl(w.tanggal)}</td><td>#{w.id_wo}</td>
                        <td>{w.model?.nama_model || '-'}</td>
                        <td className="right">{angka(w.jumlah_produksi)}</td>
                        <td><StatusBadge status={w.status} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}
    </>
  );
}

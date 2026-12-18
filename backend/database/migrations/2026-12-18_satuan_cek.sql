-- 00_cek_sebelum_migrasi.sql  (HANYA MEMBACA, tidak mengubah apa pun)
-- Jalankan di Supabase SQL Editor, lalu kirim hasilnya. Dipakai untuk memastikan
-- skema nyata (kolom satuan, tabel pemakaian_bahan) dan data yang akan dikonversi.

-- 1. Kolom tabel yang terlibat
select table_name, column_name, data_type, numeric_precision, numeric_scale, is_nullable, column_default
from information_schema.columns
where table_schema = 'public'
  and table_name in ('kain', 'bahan_pendukung', 'pemakaian_bahan', 'pembelian_detail', 'work_order')
order by table_name, ordinal_position;

-- 2. Constraint pada tabel tersebut
select conrelid::regclass as tabel, conname, pg_get_constraintdef(oid) as definisi
from pg_constraint
where conrelid::regclass::text in ('kain', 'bahan_pendukung', 'pemakaian_bahan', 'pembelian_detail')
order by 1, 2;

-- 3. Data master
select id_kain, nama_kain, jenis, stok from kain order by id_kain;
select id_bahan, nama_bahan, stok from bahan_pendukung order by id_bahan;

-- 4. Pemakaian bahan per work order: apakah total habis dibagi target produksi?
select p.id_pemakaian, p.id_wo, w.jumlah_produksi, p.jenis_bahan,
       coalesce(k.nama_kain, b.nama_bahan) as nama,
       p.jumlah as total_lama,
       case when p.jenis_bahan = 'kain' then p.jumlah * 100 else p.jumlah end as total_baru,
       (case when p.jenis_bahan = 'kain' then p.jumlah * 100 else p.jumlah end) % w.jumlah_produksi = 0 as habis_dibagi
from pemakaian_bahan p
join work_order w on w.id_wo = p.id_wo
left join kain k on k.id_kain = p.id_kain
left join bahan_pendukung b on b.id_bahan = p.id_bahan
order by p.id_wo, p.id_pemakaian;

-- 5. Rincian pembelian kain + cek total biaya
select d.id_detail, d.id_pembelian, d.jenis_bahan, d.jumlah, d.harga_satuan,
       d.jumlah * d.harga_satuan as subtotal, pb.total_biaya
from pembelian_detail d join pembelian_bahan pb using (id_pembelian)
order by d.id_pembelian, d.id_detail;

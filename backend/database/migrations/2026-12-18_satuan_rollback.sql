-- 02_rollback_satuan.sql
-- Mengembalikan kondisi sebelum 01_migrasi_satuan.sql dari schema backup_satuan.
-- Catatan: data yang DIBUAT setelah migrasi (bahan baru, WO baru, pembelian baru) tidak ada di backup;
-- baris itu tetap ada, tapi nilai kainnya dalam cm. Jalankan rollback sesegera mungkin bila perlu.

begin;

-- 1. Kembalikan nilai lama dari backup (cocok per id)
update public.kain k set stok = b.stok from backup_satuan.kain b where b.id_kain = k.id_kain;
update public.bahan_pendukung t set stok = b.stok from backup_satuan.bahan_pendukung b where b.id_bahan = t.id_bahan;
update public.pemakaian_bahan p set jumlah = b.jumlah from backup_satuan.pemakaian_bahan b where b.id_pemakaian = p.id_pemakaian;
update public.pembelian_detail d set jumlah = b.jumlah, harga_satuan = b.harga_satuan
  from backup_satuan.pembelian_detail b where b.id_detail = d.id_detail;

-- 2. Hapus constraint baru
alter table public.kain            drop constraint if exists kain_satuan_check;
alter table public.bahan_pendukung drop constraint if exists bahan_pendukung_satuan_check;

-- 3. Hapus kolom yang dibuat oleh migrasi (kolom yang sudah ada sebelumnya dikembalikan nilainya)
do $$
declare i record;
begin
  select * into i from backup_satuan.info;
  if not i.kain_satuan_sudah_ada then
    alter table public.kain drop column satuan;
  else
    alter table public.kain alter column satuan drop not null, alter column satuan drop default;
    update public.kain k set satuan = b.satuan from backup_satuan.kain b where b.id_kain = k.id_kain;
  end if;
  if not i.bahan_satuan_sudah_ada then
    alter table public.bahan_pendukung drop column satuan;
  else
    alter table public.bahan_pendukung alter column satuan drop not null;
    update public.bahan_pendukung t set satuan = b.satuan from backup_satuan.bahan_pendukung b where b.id_bahan = t.id_bahan;
  end if;
  if not i.per_pcs_sudah_ada then
    alter table public.pemakaian_bahan drop column jumlah_per_pcs;
  end if;
end $$;

-- 4. Kembalikan presisi harga satuan
alter table public.pembelian_detail alter column harga_satuan type numeric(14,2);

-- 5. Hapus penanda migrasi. Backup TIDAK dihapus, hanya diganti nama
--    (mis. backup_satuan_rollback_20261218_1530) agar migrasi bisa dijalankan ulang.
delete from public.riwayat_migrasi where nama = '2026_12_18_satuan_kain_bahan';
do $$
begin
  execute format('alter schema backup_satuan rename to %I',
                 'backup_satuan_rollback_' || to_char(now(), 'YYYYMMDD_HH24MISS'));
end $$;

commit;

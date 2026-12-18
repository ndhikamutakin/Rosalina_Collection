-- 01_migrasi_satuan.sql
-- Fitur satuan Kain & Bahan Pendukung + konversi data kain lama dari meter ke cm.
-- Satu transaksi: bila ada satu langkah gagal, semuanya batal (tidak ada perubahan).
-- Tidak bisa dijalankan dua kali (dijaga tabel riwayat_migrasi).

begin;

-- 0. Penanda migrasi (mencegah konversi x100 terjadi dua kali)
create table if not exists public.riwayat_migrasi (
  nama        text primary key,
  dijalankan  timestamptz not null default now()
);
alter table public.riwayat_migrasi enable row level security;
insert into public.riwayat_migrasi (nama) values ('2026_12_18_satuan_kain_bahan');

-- 1. BACKUP: salinan penuh tabel yang diubah, di schema terpisah (tidak diekspos API)
create schema if not exists backup_satuan;
revoke all on schema backup_satuan from public, anon, authenticated;
create table backup_satuan.kain             as table public.kain;
create table backup_satuan.bahan_pendukung  as table public.bahan_pendukung;
create table backup_satuan.pemakaian_bahan  as table public.pemakaian_bahan;
create table backup_satuan.pembelian_detail as table public.pembelian_detail;
create table backup_satuan.pembelian_bahan  as table public.pembelian_bahan;
create table backup_satuan.info as
  select now() as dibuat,
         exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'kain' and column_name = 'satuan') as kain_satuan_sudah_ada,
         exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'bahan_pendukung' and column_name = 'satuan') as bahan_satuan_sudah_ada,
         exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'pemakaian_bahan' and column_name = 'jumlah_per_pcs') as per_pcs_sudah_ada;

-- 2. Kolom satuan (dipakai bila sudah ada)
alter table public.kain            add column if not exists satuan text;
alter table public.bahan_pendukung add column if not exists satuan text;

-- 3. Harga satuan butuh 4 desimal agar harga/100 tetap persis (total biaya tidak berubah)
alter table public.pembelian_detail alter column harga_satuan type numeric(16,4);

-- 4. Konversi kain: meter -> cm
update public.kain set stok = stok * 100, satuan = 'cm';
update public.pemakaian_bahan set jumlah = jumlah * 100 where jenis_bahan = 'kain';
update public.pembelian_detail
   set jumlah = jumlah * 100, harga_satuan = harga_satuan / 100
 where jenis_bahan = 'kain';

-- 5. Satuan bahan pendukung lama sesuai jenis barang (bisa dikoreksi sebelum dijalankan)
update public.bahan_pendukung set satuan = case
    when nama_bahan ~* 'benang'                                                     then 'cone'
    when nama_bahan ~* 'renda|pita|karet|elastis|tali|bisban|list|kain keras|vlieselin|vliselin|furing|rib' then 'cm'
    else 'pcs'   -- kancing, resleting, label, kait, gesper, payet, mata ayam, hangtag, dll.
  end
 where satuan is null or satuan not in ('pcs', 'cm', 'cone');

-- 6. Satuan wajib diisi + hanya nilai yang diizinkan
alter table public.kain alter column satuan set default 'cm';
alter table public.kain alter column satuan set not null;
alter table public.kain add constraint kain_satuan_check check (satuan in ('cm'));

alter table public.bahan_pendukung alter column satuan set not null;
alter table public.bahan_pendukung add constraint bahan_pendukung_satuan_check
  check (satuan in ('pcs', 'cm', 'cone'));

-- 7. Pemakaian per pcs pada work order: total = per pcs x target produksi
alter table public.pemakaian_bahan add column if not exists jumlah_per_pcs integer
  check (jumlah_per_pcs is null or jumlah_per_pcs > 0);
update public.pemakaian_bahan p
   set jumlah_per_pcs = p.jumlah / w.jumlah_produksi
  from public.work_order w
 where w.id_wo = p.id_wo and p.jumlah % w.jumlah_produksi = 0;
-- Baris yang tidak habis dibagi dibiarkan NULL (data lama, total tetap). Lihat catatan di rencana.

-- 8. Verifikasi: total biaya setiap pembelian harus sama persis dengan sebelum migrasi
do $$
declare v_beda integer;
begin
  select count(*) into v_beda
  from (
    select id_pembelian, sum(jumlah * harga_satuan) as t from public.pembelian_detail group by id_pembelian
  ) baru
  join (
    select id_pembelian, sum(jumlah * harga_satuan) as t from backup_satuan.pembelian_detail group by id_pembelian
  ) lama using (id_pembelian)
  where baru.t <> lama.t;
  if v_beda > 0 then
    raise exception 'Total biaya berubah pada % pembelian, migrasi dibatalkan', v_beda;
  end if;
end $$;

commit;

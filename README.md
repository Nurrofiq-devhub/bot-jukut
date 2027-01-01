# Bot WhatsApp Ayam Jukut Cabe Ijo

Bot internal outlet berbasis Node.js 20+ dan Baileys. Proyek ini tidak memakai Docker.

## Menjalankan di Windows

1. Pasang Node.js 20 atau lebih baru.
2. Buka terminal di folder proyek, lalu jalankan `npm install`.
3. Salin `.env.example` menjadi `.env`. Isi `ALLOWED_GROUP_ID` jika bot hanya boleh membaca grup tertentu; beberapa JID dipisahkan koma. Biarkan kosong untuk mencatat JID grup ke terminal. Crew tetap dapat memakai command operasional grup dan command stok yang tersedia pada grup whitelist. Isi `OWNER_JIDS` dengan JID owner dipisahkan koma untuk notifikasi stok/restok, command lama `!input`, dan akses `!id` di grup. Isi `KEPALA_TOKO_JIDS` dengan JID Kepala Toko dipisahkan koma untuk approval `/ubahrole`, `/umum`, `/umumtag`, `!testjadwal`, notifikasi operasional crew, dan akses `!id` di grup; jika kosong, daftar ini memakai `OWNER_JIDS`. JID dicocokkan apa adanya, termasuk format `@s.whatsapp.net` atau `@lid`. Satu nomor yang ada di dua daftar mendapat kedua akses. `OWNER_JID` tunggal dipakai sebagai fallback `!input` hanya jika `OWNER_JIDS` kosong.
4. Jalankan `npm start`.
5. Untuk menautkan tanpa QR, isi `PAIRING_PHONE` dengan nomor internasional tanpa `+` (misalnya `6281234567890`); ambil pairing code dari terminal dan masukkan melalui menu Perangkat tertaut di WhatsApp. Jika kosong, pindai QR seperti biasa.
6. Kirim `!ping`, `!id`, atau `!help` ke chat bot untuk tes.

Sesi tersimpan di folder `auth_info/`; jangan dibagikan atau dimasukkan ke Git. Semua balasan keluar memakai antrean FIFO tunggal dengan jeda baca/ketik dan presence. Atur jeda cooldown perintah melalui `COMMAND_COOLDOWN_MS`, jeda minimum per pengirim lewat `USER_COOLDOWN_MS`, dan batas global lewat `MAX_MESSAGES_PER_MIN`.

`!help` menampilkan command sesuai role pengirim. `!id` di DM hanya menampilkan JID pribadi pengirim; di grup hanya Owner atau Kepala Toko yang mendapat JID grup. Crew non-Owner yang memakai command khusus Owner/Kepala Toko tidak menerima balasan.

## Integrasi Google Apps Script

Isi `SHEETS_WEBAPP_URL` dan `BOT_API_KEY` di `.env`. Salin `BotApi.gs` ke project Apps Script spreadsheet tanpa mengubah file lain. Tambahkan `BOT_API_KEY` pada Project Settings → Script Properties. Deploy sebagai Web App yang dapat diakses akun bot, lalu gunakan URL deployment di `.env`.

Perintah `!stok` membaca ringkasan tab Stok Ayam. Perintah `/stok` membuka menu angka `1` (Stok Pagi/Awal) atau `2` (Tambahan); setelah memilih, kirim item per baris, misalnya `Pa 10` dan `Dd 10`. Tambahan otomatis masuk ke S1 sebelum pukul 16.00 WIB dan S2 mulai pukul 16.00 WIB. Sesi berlaku 5 menit, terpisah per chat dan pengirim, dan dapat dibatalkan dengan `batal` atau `/batal`. Perintah input lama juga tersedia: `!input Awal S1`, `!input Tambah S1`, atau `!input Tambah S2`, lalu daftar item. Baris `Tambahan` mengubah sisa input `Awal S1` menjadi penambahan.

Perintah `/rusak` mencatat jumlah rusak ke shift aktif, sedangkan `/akhir` mengganti jumlah akhir fisik shift aktif. Keduanya menerima daftar item per baris dan memakai sesi input yang sama selama 5 menit.

Manajemen crew: `/daftar Nama Lengkap` mendaftarkan pengirim. Untuk absen, kirim foto ke grup whitelist dengan caption `/absen` atau `/absen keterangan`; unggahan gambar ke Apps Script diatur lewat `SEND_ABSEN_IMAGE` (default `false`). Tukar jadwal dilakukan lewat chat pribadi dengan `/tukarjadwal` atau `/tukarjadwal depan`, pilih shift dan crew pengganti, lalu crew tersebut membalas `YA` atau `TIDAK` dalam 30 menit.

Fitur crew menggunakan action `register_crew`, `catat_absen`, `get_jadwal_crew`, dan `tukar_jadwal` pada URL Apps Script yang sama. Pengingat jadwal dikirim ke grup whitelist pada jendela 08.00–08.15 untuk hari ini dan 22.00–22.15 untuk besok, dengan mention crew yang memiliki JID. Slot yang sudah dikirim dicatat di `data/sent_jadwal.json`. Kepala Toko juga dapat memanggil pengiriman manual jadwal besok dengan `/jadwalbesok` (atau memakai `!testjadwal besok`).

Pengingat otomatis crew yang belum absen diperiksa sekitar 09.30 (siang), 16.30 (malam), dan 18.30 WIB (malam5jam), menggunakan action `cek_belum_absen`; pengiriman harian dicatat di `data/sent_absen_alerts.json`. Kepala Toko yang tercantum di `KEPALA_TOKO_JIDS` dapat mengirim `/umum <pesan>` atau `/umumtag <pesan>` lewat DM. Perintah bertag menyertakan mention crew hari ini yang memiliki JID melalui action `get_jadwal_harian` mode `hari_ini`.

Perintah `/tukarjadwal` melalui DM sekarang memberi crew tujuan pilihan ganti satu arah atau tukar balik dua arah; kedua pihak dapat membatalkan atau membiarkan sesi berakhir setelah 30 menit. Perintah DM `/ubahrole` memandu pemilihan periode, shift, role baru, dan alasan, lalu mengirim permintaan bernomor ke semua Kepala Toko. Approval memakai `YA <id>`, `SATU <id>`, atau `TOLAK <id>` dan hanya balasan pertama yang dieksekusi. Pastikan Web App Apps Script menyediakan action `tukar_jadwal_dua_arah`, `preview_ubah_role`, dan `ubah_role` selain action crew yang sudah dipakai.

Kepala Toko atau Owner dapat memakai `/broadcast <pesan>` melalui DM untuk mengirim personalisasi pesan secara berurutan kepada crew yang memiliki JID di `crewList` dari helper `get_jadwal_crew`. Antarpenerima ada jeda acak 30–75 detik; gunakan `/stopbroadcast` untuk menghentikan pengiriman setelah pesan aktif selesai. Bot melaporkan jumlah target, estimasi durasi, serta total terkirim/gagal.

Rekap restok otomatis diperiksa ke Apps Script setiap `REKAP_POLL_MINUTES` (default 5), hanya pukul 10.00–23.59 WIB. Pesan hanya dikirim untuk tanggal lengkap yang belum tercatat dan dikirim ke semua grup pada `ALLOWED_GROUP_ID`. Saat pertama kali membuat `data/sent_rekap.json`, tanggal yang sudah lengkap ditandai sebagai lama tanpa dikirim. Command `!rekap` menampilkan tanggal lengkap terbaru ke chat pemanggil. API `get_rekap_restok` harus mengembalikan `days` dengan elemen `{ sheetName, dateLabel, dateISO, complete, items, refillables }`; `BotApi.gs` saat ini masih mengembalikan daftar kosong sampai pemetaan dari sumber WebRestok ditambahkan.

Command `!sisa` menampilkan stok live dan label `MENIPIS`/`HABIS`. Pengingat cek stok harian dipantau pada jendela pukul 22.00–22.59 WIB dan status pengiriman per slot disimpan di `data/sent_reminders.json`.

Alert stok live juga menggunakan interval yang sama. `LOW_STOCK_THRESHOLD` mengatur batas menipis (default 5 pcs), sedangkan `ALERT_ITEMS` menentukan nama item yang dipantau. Status per tanggal dan item disimpan di `data/sent_alerts.json`; folder `data/` bersifat lokal dan diabaikan Git. Pastikan API `get_stok_ayam` mengembalikan `stokSeharusnya` dari kolom R.

## Pindah ke Ubuntu dan PM2

1. Pasang Node.js 20+ dan PM2 pada server Ubuntu.
2. Salin folder proyek ke server tanpa `node_modules/`, lalu jalankan `npm install`.
3. Buat `.env` di server dan salin folder `auth_info/` secara aman bila ingin memakai sesi yang sudah ditautkan; jika tidak, jalankan bot lalu pindai QR di server.
4. Jalankan `pm2 start ecosystem.config.cjs`, lalu `pm2 save`. Atur PM2 startup sesuai petunjuk PM2 pada server agar proses berjalan lagi setelah reboot.
5. Pantau log dengan `pm2 logs ayam-jukut-wa-bot`.

Jangan letakkan `.env` atau `auth_info/` di repositori maupun kanal publik.
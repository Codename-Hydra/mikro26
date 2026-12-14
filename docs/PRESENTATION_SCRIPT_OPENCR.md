# Script Presentasi & Demonstrasi Perangkat Keras — OpenCR 1.0, Sensor, Servo & Web Interface (5 Orang)

Script video presentasi dan demonstrasi langsung perangkat keras (*live hardware demo*) untuk **5 pembicara** (estimasi durasi total **7–9 menit**). Ruang lingkup berfokus pada **ROBOTIS OpenCR 1.0**, akuisisi sensor (**DHT11**, **LDR**, **PIR**), kendali **mini servo 3-pin**, pemrosesan serial dua arah pada **Jetson Orin Nano**, serta visualisasi/kontrol di **Web Interface (`mnm.gabrielseto.dev`)**.

---

## Persiapan Sebelum Merekam

- **Perangkat Keras Aktif:** Board **ROBOTIS OpenCR 1.0** terhubung sensor **DHT11 (`Pin 4`)**, **LDR (`A0`)**, **PIR (`Pin 10`)**, dan **mini servo 3-pin (`Pin 9`, `5V`, `GND`)**, tersambung lewat **1 kabel USB** ke **Jetson Orin Nano** (`/dev/ttyACM0`).
- **Layar / Tab yang Disiapkan:**
  1. Terminal Jetson menampilkan status/log `jetson-opencr-telemetry.service` dan endpoint `:8765`.
  2. Browser membuka `https://mnm.gabrielseto.dev/dashboard`:
     - Tab **Camera, Archives & Control** (panel **Pan Servo (OpenCR Pin 9)**).
     - Tab **Environment Dashboard**.
- **Pengambilan Gambar:** Gunakan *split-screen* atau bergantian antara wajah pembicara, *close-up* hardware OpenCR + sensor + servo yang bergerak fisik, dan rekaman layar web dashboard.

---

## Bagian 1 — Pembukaan & Arsitektur Sistem (`~1,5 menit`)

**Pembicara: Anggota 1**

> **[Visual / Aksi Kamera]**
> Kelima anggota kelompok tampil bersama (atau *frame* pembuka), lalu kamera menyorot fisik OpenCR 1.0 yang terpasang kabel sensor, mini servo, dan 1 kabel USB menuju Jetson Orin Nano.

**Naskah:**

> "Selamat pagi/siang/sore Bapak/Ibu dosen dan rekan-rekan sekalian. Kami dari Kelompok **[Sebutkan Nama/Nomor Kelompok]**, pada video ini kami akan mempresentasikan sekaligus mendemonstrasikan langsung proyek **Microcontroller & Microprocessor** kami, yaitu sistem monitoring lingkungan dan kendali aktuator pan servo berbasis **ROBOTIS OpenCR 1.0** yang terintegrasi secara real-time ke antarmuka web **`mnm.gabrielseto.dev`**."
>
> "Pada sistem ini, **OpenCR 1.0** dengan mikrokontroler **STM32F746ZGT6 @ 216 MHz** bertindak sebagai node akuisisi sensor dan pengendali aktuator fisik. OpenCR terhubung ke **NVIDIA Jetson Orin Nano** menggunakan **satu koneksi USB Virtual COM Port** (`/dev/ttyACM0`) pada baud rate **115200 bps (8N1)**."
>
> "Alur datanya terbagi jelas hingga batas pemrosesan di Jetson:
> 1. **OpenCR 1.0** membaca tiga sensor — **DHT11**, **LDR**, dan **PIR** — lalu mengirimkannya dalam format **NDJSON** ke Jetson, sekaligus menerima perintah gerak servo lewat kabel USB yang sama.
> 2. **Jetson Orin Nano** menjalankan layanan `jetson-opencr-telemetry` untuk mem-parsing data sensor ke database **PostgreSQL**, sekaligus menyediakan **Servo HTTP Bridge** pada port **8765** agar perintah dari website dapat diteruskan kembali ke OpenCR.
> 3. Pengguna kemudian dapat memantau grafik lingkungan dan menggerakkan servo secara real-time melalui **Web Interface**."
>
> "Untuk detail pembacaan masing-masing sensor pada OpenCR, akan dijelaskan dan didemonstrasikan langsung oleh rekan saya, **[Nama Anggota 2]**."

---

## Bagian 2 — Akuisisi Sensor pada OpenCR & Demo Fisik Sensor (`~2 menit`)

**Pembicara: Anggota 2**

> **[Visual / Aksi Kamera]**
> *Close-up* ke board OpenCR 1.0 dan ketiga sensor (DHT11, modul LDR 3-pin, sensor PIR). Saat demo, kamera memperlihatkan tangan Anggota 2 memicu tiap sensor sambil disandingkan dengan tampilan pembacaan real-time di dashboard / log.

**Naskah:**

> "Terima kasih **[Nama Anggota 1]**. Sekarang saya akan menjelaskan bagian pembacaan sensor pada firmware OpenCR ([`opencr/dht11_opencr/dht11_opencr.ino`](../opencr/dht11_opencr/dht11_opencr.ino))."
>
> "Terdapat tiga sensor fisik yang terhubung langsung ke header Arduino pada OpenCR 1.0:
> - **Pertama, Sensor Suhu & Kelembapan DHT11** di **Digital Pin 4**. Pembacaan dilakukan setiap **2 detik** dengan implementasi protokol single-wire 40-bit secara langsung tanpa library eksternal, lengkap dengan validasi *checksum* agar data korup otomatis ditolak.
> - **Kedua, Sensor Cahaya LDR 3-pin** di **Analog Pin A0** dengan catu daya **3.3V** sesuai batas aman ADC STM32F746. Kami mengaktifkan resolusi **ADC 12-bit (`0–4095`)** dengan **16 kali oversampling**, lalu mengonversinya menjadi nilai tegangan (`0–3.3V`) dan persentase intensitas cahaya (`light_pct`).
> - **Ketiga, Sensor Gerak PIR** di **Digital Pin 10**. Berbeda dengan DHT11 dan LDR yang di-poll tiap 2 detik, sensor PIR menggunakan **fast edge polling** pada setiap iterasi `loop()`. Jadi begitu ada transisi logika `HIGH` atau `LOW`, event langsung dikirim saat itu juga tanpa menunggu siklus 2 detik."
>
> **[DEMO LANGSUNG — Anggota 2 berinteraksi dengan hardware fisik]**
> *(Kamera menyorot sensor + layar Web / log yang sedang update)*
>
> "Mari kita uji langsung ketiga sensornya:
> 1. *(Tutup sensor LDR dengan tangan, lalu sorot dengan senter/lampu)* — Saat sensor **LDR** saya tutup, tegangan berubah sesuai modul *active-low* dan nilai persentase cahaya pada sistem langsung turun; saat saya beri cahaya, nilai `light_pct` langsung naik kembali.
> 2. *(Arahkan/dekati sensor DHT11 dengan sumber hangat/napas)* — Pembacaan suhu dan kelembapan dari **DHT11** ter-update berkala dengan status `OK`.
> 3. *(Gerakkan tangan di depan sensor PIR)* — Saat tangan melintas di depan **PIR**, OpenCR langsung mendeteksi perubahan state pada Pin 10 dan memicu event **`pir` (`motion: true`)** secara instan."
>
> "Selanjutnya, bagaimana OpenCR menggerakkan mini servo lewat kabel USB yang sama akan dijelaskan dan didemonstrasikan oleh **[Nama Anggota 3]**."

---

## Bagian 3 — Kendali Mini Servo 3-Pin pada OpenCR & Demo Fisik Servo (`~2 menit`)

**Pembicara: Anggota 3**

> **[Visual / Aksi Kamera]**
> *Close-up* ke mini servo 3-pin (VCC, GND, Data) yang terhubung ke OpenCR Digital Pin 9, lalu ke dudukan/tuas servo saat bergerak ke kiri, tengah, kanan, dan mode patrol.

**Naskah:**

> "Terima kasih **[Nama Anggota 2]**. Kini kita masuk ke bagian aktuator, yaitu **mini servo 3-pin (VCC, GND, Data)** yang terpasang pada **Digital Pin 9** OpenCR 1.0."
>
> "Pada firmware OpenCR, Pin 9 menggunakan timer hardware **`TIM9_CH2`** melalui driver PWM internal **`drv_pwm`** dengan frekuensi standar servo RC **50 Hz** (periode **20.000 mikrodetik**) dan resolusi **16-bit**. Sudut **`0°` hingga `180°`** dipetakan secara presisi ke lebar pulsa **500 hingga 2500 mikrodetik**."
>
> "Agar komunikasi sensor dan kendali motor tetap berjalan pada **satu kabel USB `/dev/ttyACM0` yang sama**, kami merancang protokol serial dua arah (*bidirectional*) di baud **115200**:
> - Jalur kirim OpenCR ke Jetson terus mengeluarkan baris JSON sensor (`env` dan `pir`).
> - Jalur terima di `loop()` menjalankan parser serial non-blocking (`pollSerialCommands`) yang menerima perintah baris teks seperti **`SERVO:SET:<sudut>`**, **`SERVO:OFF`**, dan **`SERVO:STATUS`**, lalu membalas konfirmasi status JSON `{"type":"servo", ...}`."
>
> **[DEMO LANGSUNG — Anggota 3 mendemonstrasikan gerak servo dari perintah web]**
> *(Layar menampilkan tombol **Left / Center / Right / Patrol Mode** di panel `Pan Servo (OpenCR Pin 9)`, berdampingan dengan mini servo fisik yang berputar)*
>
> "Mari kita demonstrasikan langsung gerakan fisiknya:
> 1. Ketika tombol **Left** ditekan *(klik Left di UI)*, servo bergerak halus menuju sudut lebih tinggi dengan kecepatan teratur **20° per detik** — bukan melompat kasar — sehingga mekanik kamera tetap stabil.
> 2. Ketika kita tekan **Center** atau **Preset `90°`** *(klik Center)*, servo kembali mulus ke posisi tengah `90°`. Perhatikan juga bahwa **0,75 detik** setelah servo mencapai sudut target, sistem mengirimkan perintah **`SERVO:OFF`** untuk mematikan duty PWM (`0%`), sehingga mini servo tidak berdengung (*anti-buzz*) dan tidak boros arus saat diam.
> 3. Sekarang kita aktifkan **Patrol Mode** *(klik Enable Patrol)* — servo otomatis melakukan sapuan bolak-balik **`0° ↔ 180°`** pada kecepatan **20°/s** dan berhenti sejenak **1 detik** di setiap titik kelipatan `30°` (`0°, 30°, 60°, 90°, 120°, 150°, 180°`). *(Klik Disable Patrol untuk menghentikan)*."
>
> "Lalu bagaimana Jetson menjembatani port USB tunggal ini ke web? Akan dijelaskan oleh **[Nama Anggota 4]**."

---

## Bagian 4 — Pemrosesan Data di Jetson Orin & Pipeline Database (`~1,5 menit`)

**Pembicara: Anggota 4**

> **[Visual / Aksi Kamera]**
> Menampilkan fisik Jetson Orin Nano yang tersambung ke OpenCR, lalu beralih ke terminal Jetson yang memperlihatkan `systemctl --user status jetson-opencr-telemetry`, respons `GET /status` pada port `8765`, serta tabel PostgreSQL.

**Naskah:**

> "Terima kasih **[Nama Anggota 3]**. Batas pemrosesan sisi lapangan kami berada pada **Jetson Orin Nano** melalui script [`jetson/scripts/jetson-opencr-telemetry.py`](../jetson/scripts/jetson-opencr-telemetry.py) yang berjalan sebagai service `jetson-opencr-telemetry.service`."
>
> "Mengapa hanya satu proses yang memegang `/dev/ttyACM0`? Karena pada Linux `cdc_acm`, satu port serial USB tidak boleh dibaca dua proses berbeda agar byte data tidak saling terpotong. Oleh karena itu, service ini membuka `/dev/ttyACM0` dalam mode **read-write** secara *thread-safe* menggunakan `SerialPortHolder` dan menjalankan dua tugas paralel:
> 1. **Pipeline Telemetri Sensor (Inbound):** Membaca stream NDJSON dari OpenCR. Data **`env`** (DHT11 & LDR) di-throttle per **5 detik** agar database rapi, sedangkan event **`pir`** langsung ditandai urgent dan dikirim tanpa penundaan ke endpoint `/api/telemetry/ingest`, lalu disimpan ke tabel PostgreSQL **`env_readings`** dan **`pir_events`**. Jika jaringan sempat terputus, Jetson memiliki buffer antrean hingga **2.000 event** dengan *exponential backoff* otomatis.
> 2. **Servo HTTP Bridge (Outbound):** Di dalam proses yang sama, Jetson membuka server HTTP terautentikasi Bearer Token pada port **8765** dengan endpoint **`GET /status`** dan **`POST /move`**. Thread `OpenCRServoController` menghitung interpolasi sudut `1°` tiap **50 ms** (`20°/s`), menyimpan state sudut terakhir di file lokal (`opencr-servo-state.json`), dan mengirimkan perintah `SERVO:SET` maupun `SERVO:OFF` langsung ke file descriptor `/dev/ttyACM0` yang sama."
>
> "Dengan arsitektur terpadu pada Jetson ini, fungsi kendali servo yang sebelumnya berada di Raspberry Pi telah dipindahkan sepenuhnya ke pasangan Jetson–OpenCR."
>
> "Sekarang **[Nama Anggota 5]** akan memperlihatkan tampilan antarmuka web dan fitur analitiknya secara lengkap."

---

## Bagian 5 — Web Interface (`mnm.gabrielseto.dev`) & Penutup (`~1,5 menit`)

**Pembicara: Anggota 5**

> **[Visual / Aksi Kamera]**
> *Screen-recording* penuh browser `https://mnm.gabrielseto.dev/dashboard` yang memperlihatkan tab **Camera, Archives & Control** dan tab **Environment Dashboard** (KPI cards, grafik time-series, Grid Heatmap, log PIR, tombol Download CSV).

**Naskah:**

> "Terima kasih **[Nama Anggota 4]**. Seluruh data dari OpenCR yang telah diproses oleh Jetson bermuara pada web portal **`mnm.gabrielseto.dev`**, yang dibangun dengan Next.js dan PostgreSQL."
>
> "Pertama, pada tab **Camera, Archives & Control**, pengguna dapat mengoperasikan panel **Pan Servo (OpenCR Pin 9)** — mulai dari tombol **Left**, **Center**, **Right**, pilihan ukuran langkah (**5° Fine**, **15° Std**, **30° Wide**), preset sudut (`0°, 45°, 90°, 135°, 180°`), indikator posisi sudut secara real-time, hingga tombol **Patrol Mode**. Setiap aksi pengguna juga tercatat di tabel `audit_logs`."
>
> "Kedua, pada tab **Environment Dashboard**, pengguna dapat memantau kondisi ruangan secara lengkap:
> - Di bagian atas terdapat **KPI Cards** real-time untuk **Suhu (°C)**, **Kelembapan (%)**, **Intensitas Cahaya (%)**, dan **Total Pemicuan PIR**, dengan rentang waktu yang dapat dipilih dari **15 menit** hingga **30 hari**.
> - Di bawahnya tersedia grafik interaktif **Time-Series** serta fitur **Grid Heatmap** dengan durasi bucket yang dapat dipilih (**`1m`, `5m`, `15m`, `30m`, `1h`, `6h`, `1d`**). Untuk suhu, kelembapan, dan cahaya, tiap sel menampilkan nilai **rata-rata periode**; sedangkan untuk **PIR**, tiap sel menampilkan **jumlah total event gerakan** pada periode tersebut.
> - Tersedia juga tabel **PIR Motion Log** lengkap dengan durasi gerakan, tabel pembacaan terbaru, serta tombol **Export CSV** untuk mengunduh data historis."
>
> "Demikian presentasi dan demonstrasi langsung perangkat keras sistem sensor dan kendali servo berbasis **OpenCR 1.0**, **Jetson Orin Nano**, dan **Web Interface** dari kelompok kami. Atas perhatian Bapak/Ibu dosen dan rekan-rekan sekalian, kami ucapkan terima kasih."

---

## Checklist Cepat Saat Rekaman Video

- [ ] **Bukti koneksi fisik:** Perlihatkan kabel sensor DHT11 (`Pin 4`), LDR (`A0`), PIR (`Pin 10`), mini servo (`Pin 9`), dan **1 kabel USB** OpenCR → Jetson.
- [ ] **Bukti demo sensor:** Tutup/sinari LDR, ubah kondisi DHT11, lambaikan tangan di depan PIR sambil menunjukkan perubahan angka/status di **Environment Dashboard**.
- [ ] **Bukti demo servo:** Klik **Left / Right / Center / Patrol Mode** di web interface dan rekam fisik tuas mini servo bergerak halus sekaligus berhenti saat Patrol/Center selesai.
- [ ] **Bukti pemrosesan Jetson:** Tampilkan sekilas status `jetson-opencr-telemetry.service` / port `8765` dan data baru masuk ke dashboard web.

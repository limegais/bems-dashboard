# Flowchart Cara Kerja Optimasi MOGA & MOPSO — BEMS Living Lab

Sumber: [DOKUMENTASI_OPTIMASI_MOGA_MOPSO.md](./DOKUMENTASI_OPTIMASI_MOGA_MOPSO.md).
Diagram memakai Mermaid (tampil otomatis di GitHub / preview Markdown VS Code).

---

## 1. Alur Umum Sistem Optimasi (End-to-End)

```mermaid
flowchart TD
    A([Mulai]) --> B["Input kondisi: T_outdoor, Lux_outdoor, RH_indoor"]
    B --> C{"Pilih mode preset"}
    C -->|all_moga| D1["MOGA: 4 variabel sekaligus"]
    C -->|all_mopso| D2["MOPSO: 4 variabel sekaligus"]
    C -->|ac_moga_lamp_mopso| D3["Dua fase: MOGA untuk AC, lalu MOPSO untuk Lampu"]
    C -->|ac_mopso_lamp_moga| D4["Dua fase: MOPSO untuk AC, lalu MOGA untuk Lampu"]
    D1 --> E["Pareto Front"]
    D2 --> E
    D3 --> F["Gabungkan solusi AC + Lampu"]
    D4 --> F
    F --> G["Re-evaluasi global f1 dan f2 pada vektor X lengkap"]
    G --> H["Filter non-dominasi Pareto"]
    H --> E
    E --> I["Normalisasi min-max f1 dan f2"]
    I --> J["Deteksi Knee-Point, jarak chord maksimum"]
    J --> K["Ekstrak 3 profil: A Eco Saver, B Knee Best Compromise, C Ultra Comfort"]
    K --> L["Pengguna memilih solusi di dashboard"]
    L --> M["Deploy Solution to Living Lab"]
    M --> N["Publish MQTT: setpoint AC, fan, PWM zona 1, PWM zona 2"]
    N --> O["Simpan ke PostgreSQL: optimization_runs dan pareto_solutions"]
    O --> P([Selesai])
```

---

## 2. Evaluasi Fungsi Objektif (dipakai MOGA & MOPSO)

```mermaid
flowchart TD
    X["Vektor X = T_set, PWM_Z1, PWM_Z2, Fan"] --> A["P_AC = P_rated x faktor setpoint x faktor T_outdoor x faktor Fan"]
    X --> B["P_Lamp = 280 W x PWM / 100 per zona"]
    A --> F1["f1 = P_AC + P_Lamp, kW, MINIMASI"]
    B --> F1

    X --> C["T_indoor = T_set + offset beban panas x faktor Fan"]
    C --> D["pa, T_neutral, PMV lalu PPD, persen"]
    X --> E["E_desk = 0.08 x Lux_out + 280 x PWM_Z1 + 180 x PWM_Z2"]
    E --> G{"E_desk dibanding 430-530 Lux"}
    G -->|"di bawah 430"| G1["P_lux = penalti kurang terang + delta_hard, maks 95 persen"]
    G -->|"430 sampai 530"| G2["P_lux = 0"]
    G -->|"di atas 530"| G3["P_lux = penalti terlalu terang, maks 30 persen"]
    D --> F2["f2 = PPD + P_lux, persen, MINIMASI"]
    G1 --> F2
    G2 --> F2
    G3 --> F2
    F1 --> OUT["Output: f1, f2"]
    F2 --> OUT
```

---

## 3. MOGA (NSGA-II)

```mermaid
flowchart TD
    A([Mulai]) --> B["Inisialisasi populasi acak N individu: T_set, PWM_Z1, PWM_Z2, Fan"]
    B --> C["Evaluasi f1 dan f2 semua individu"]
    C --> D{"Generasi kurang dari maks?"}
    D -->|Tidak| Z["Ambil Rank 1 sebagai Pareto Front"]
    D -->|Ya| E["Seleksi orang tua, binary tournament: rank lalu crowding distance"]
    E --> F["Crossover SBX, pc = 0.85, eta_c = 15"]
    F --> G["Mutasi polinomial, pm = 0.08, eta_m = 20"]
    G --> H["Klem ke batas, Fan dibulatkan ke 1, 2, atau 3"]
    H --> I["Evaluasi f1 dan f2 populasi anak"]
    I --> J["Gabung orang tua + anak = 2N"]
    J --> K["Fast Non-Dominated Sorting: Rank 1, 2, 3, ..."]
    K --> L["Hitung Crowding Distance per rank"]
    L --> M["Elitisme: pilih N terbaik, rank rendah dahulu, lalu CD besar"]
    M --> N["Generasi + 1"]
    N --> D
    Z --> Y([Kembalikan Pareto Front])
```

---

## 4. MOPSO

```mermaid
flowchart TD
    A([Mulai]) --> B["Inisialisasi swarm: posisi acak dan kecepatan awal"]
    B --> C["Evaluasi f1 dan f2, set pbest = posisi awal"]
    C --> D["Buat Arsip Pareto Eksternal dari solusi non-dominated, maks 50"]
    D --> E{"Iterasi kurang dari maks?"}
    E -->|Tidak| Z["Arsip = Pareto Front final"]
    E -->|Ya| F["Untuk setiap partikel i"]
    F --> G["Pilih leader gbest dari arsip, roulette wheel berbobot crowding distance"]
    G --> H["Update kecepatan: w=0.72, c1=1.49, c2=1.49, batas v_max = 0.2 x rentang"]
    H --> I["Update posisi: x = x + v"]
    I --> J["Klem ke domain, Fan dibulatkan ke 1, 2, atau 3"]
    J --> K["Evaluasi f1 dan f2 posisi baru"]
    K --> L{"Relasi dominasi dengan pbest"}
    L -->|"Posisi baru mendominasi"| M1["Update pbest"]
    L -->|"Saling non-dominated"| M2["Update pbest dengan peluang 0.5"]
    L -->|"pbest mendominasi"| M3["pbest tidak berubah"]
    M1 --> N["Update arsip: tambah jika non-dominated, buang yang terdominasi"]
    M2 --> N
    M3 --> N
    N --> O{"Arsip lebih dari 50?"}
    O -->|Ya| P["Pangkas solusi dengan crowding distance terkecil"]
    O -->|Tidak| Q{"Masih ada partikel?"}
    P --> Q
    Q -->|Ya| F
    Q -->|Tidak| R["Iterasi + 1"]
    R --> E
    Z --> Y([Kembalikan Pareto Front])
```

---

## 5. Mode Hybrid Dua Fase (Dekomposisi AC & Lampu)

```mermaid
flowchart TD
    A([Mulai mode hybrid]) --> B{"Preset"}
    B -->|ac_moga_lamp_mopso| C1["Fase 1: MOGA mencari T_set dan Fan, subsistem AC"]
    B -->|ac_mopso_lamp_moga| C2["Fase 1: MOPSO mencari T_set dan Fan, subsistem AC"]
    C1 --> D["Ambil knee AC: T_set*, Fan*"]
    C2 --> D
    D --> E{"Preset"}
    E -->|ac_moga_lamp_mopso| F1["Fase 2: MOPSO mencari PWM_Z1 dan PWM_Z2, T_set dan Fan tetap"]
    E -->|ac_mopso_lamp_moga| F2["Fase 2: MOGA mencari PWM_Z1 dan PWM_Z2, T_set dan Fan tetap"]
    F1 --> G["Gabungkan X = T_set*, PWM_Z1*, PWM_Z2*, Fan*"]
    F2 --> G
    G --> H["Re-evaluasi global f1 dan f2 lengkap"]
    H --> I["Filter dominasi Pareto ketat"]
    I --> J([Pareto Front final valid])
```

---

## 6. Deteksi Knee-Point & Ekstraksi 3 Profil Solusi

```mermaid
flowchart TD
    A([Pareto Front]) --> B["Normalisasi min-max f1 dan f2 ke 0 sampai 1"]
    B --> C["Titik A = f1 minimum, titik B = f2 minimum"]
    C --> D["Bentuk garis chord AB, panjang L_AB"]
    D --> E["Hitung jarak tegak lurus bertanda d_chord tiap titik"]
    E --> F{"Ada titik dengan d_chord lebih dari 0?"}
    F -->|Ya| G["Knee = titik dengan d_chord positif terbesar"]
    F -->|Tidak| H["Fallback: titik terdekat ke utopia 0,0 jarak Euclidean"]
    G --> I["Solusi B: Best Compromise, hemat 24-28 persen, PPD sekitar 5.2 persen"]
    H --> I
    C --> J["Solusi A: Eco Saver, titik f1 minimum, hemat 31-36 persen"]
    C --> K["Solusi C: Ultra Comfort, titik f2 minimum, hemat 12-15 persen"]
    I --> L([Tampil di dashboard moga.html dan mopso.html])
    J --> L
    K --> L
```

---

## 7. Alur Deploy ke Hardware & Arsitektur Perangkat Lunak

```mermaid
flowchart LR
    U["Browser: moga.html / mopso.html"] --> S["moga-service.js / mopso-service.js"]
    S --> E["optimization-engine.js: NSGA-II, MOPSO, Knee, Hypervolume"]
    U -.->|"GET/POST /api/optimize"| W["server.py port 3001"]
    W --> P["optimizer.py"]
    P --> DB[("PostgreSQL bems_db: optimization_runs, pareto_solutions")]
    S -->|"Deploy Solution"| M{{"MQTT Broker"}}
    M --> T1["livinglab/control/ac/setpoint"]
    M --> T2["livinglab/control/ac/fan"]
    M --> T3["livinglab/control/lamp/zone1/pwm"]
    M --> T4["livinglab/control/lamp/zone2/pwm"]
    T1 --> H["AC dan Lampu Living Lab"]
    T2 --> H
    T3 --> H
    T4 --> H
```

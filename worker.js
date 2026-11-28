// Aplikasi Koreksi Latihan — server Cloudflare Worker (memakai Gemini API, tingkat gratis)
//
// Menerima tangkapan layar satu soal pilihan ganda, lalu:
//   1. Gemini menyalin soal, pilihan, dan jawaban yang dicentang siswa
//   2. Jika belum ada jawaban dicentang -> "Jawab dulu ya" (kunci TIDAK dikirim)
//   3. Gemini menyelesaikan soal TANPA melihat pilihan siswa
//      (soal hitungan: beberapa kali terpisah, lalu dicek kesepakatannya)
//   4. Hasil dibandingkan, diberi label keyakinan, dan dibuatkan pembahasan
//
// Pengaturan (Worker > Settings > Variables and Secrets):
//   GEMINI_API_KEY   (Secret)  API key dari aistudio.google.com
//   APP_TOKEN        (Secret)  kata sandi bebas, sama dengan yang diisi di aplikasi
//   MODEL_BACA       (Text, opsional) default gemini-3.8-flash
//   MODEL_SELESAI    (Text, opsional) default gemini-3.8-flash
//   PUTARAN_HITUNGAN (Text, opsional) default 3 — berapa kali soal hitungan diselesaikan
// KV namespace (Settings > Bindings), nama variabel CACHE (opsional): menyimpan kunci soal
// yang sudah pernah dikoreksi supaya hemat jatah.

const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/models/";
const HURUF = ["A", "B", "C", "D", "E"];

export default {
  async fetch(request, env) {
    if (request.method === "GET") {
      return json({ ok: true, layanan: "aplikasi-koreksi", model: config(env).modelSelesai });
    }
    if (request.method !== "POST") return json({ error: "Metode tidak didukung" }, 405);

    if (!env.APP_TOKEN || request.headers.get("X-App-Token") !== env.APP_TOKEN) {
      return json({ error: "Token aplikasi salah" }, 401);
    }
    if (!env.GEMINI_API_KEY) {
      return json({ error: "GEMINI_API_KEY belum diatur di server" }, 500);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "Body harus JSON" }, 400);
    }
    const gambar = body.image_base64;
    const mediaType = body.media_type || "image/jpeg";
    if (!gambar || typeof gambar !== "string") {
      return json({ error: "image_base64 wajib diisi" }, 400);
    }

    try {
      return json(await koreksi(env, gambar, mediaType));
    } catch (err) {
      return json({ status: "error", error: String(err && err.message ? err.message : err) }, 502);
    }
  },
};

// ---------------------------------------------------------------- alur utama

async function koreksi(env, gambar, mediaType) {
  const cfg = config(env);

  // Langkah 1: baca soal dari gambar
  const baca = await bacaSoal(env, cfg, gambar, mediaType);
  const pilihan = normalisasiPilihan(baca.pilihan);

  if (baca.status === "tidak_terbaca" || !baca.soal || Object.keys(pilihan).length < 2) {
    return keluaran({
      status: "tidak_terbaca",
      ringkas: "Soal tidak terbaca, coba ambil ulang",
      catatan_baca: baca.catatan_baca || "Soal atau pilihan tidak terbaca dengan jelas.",
    });
  }

  const jawabanSiswa = hurufValid(baca.jawaban_siswa, pilihan);
  const hash = await sidik(baca.soal, pilihan);

  // Langkah 2: aturan "jawab dulu" — tidak ada kunci tanpa jawaban siswa
  if (!jawabanSiswa) {
    return keluaran({ status: "belum_dijawab", soal_hash: hash, ringkas: "Jawab dulu ya, baru dikoreksi" });
  }

  // Langkah 3: cari di cache, kalau belum ada selesaikan soal
  let kunci = await bacaCache(env, hash);
  if (!kunci) {
    kunci = await selesaikan(env, cfg, baca, pilihan);
    if (kunci.jawaban_benar) await simpanCache(env, hash, kunci);
  }

  const dasar = {
    status: "dikoreksi",
    soal_hash: hash,
    soal_terbaca: baca.soal,
    pilihan,
    jawaban_siswa: jawabanSiswa,
    topik: baca.topik || "",
    catatan_baca: baca.catatan_baca || "",
  };

  if (!kunci.jawaban_benar) {
    return keluaran({
      ...dasar,
      keyakinan: "ragu",
      ringkas: "? Ragu — cek ke guru atau kunci",
      pembahasan: kunci.catatan || "Hasil penyelesaian tidak sepakat, jadi aplikasi tidak menentukan kunci.",
    });
  }

  // Langkah 4: bandingkan + pembahasan (dari hasil penyelesaian, tanpa panggilan tambahan)
  const benar = jawabanSiswa === kunci.jawaban_benar;
  let pembahasan = kunci.alasan || "";
  if (!benar) {
    const kenapa = (kunci.pilihan_salah || {})[jawabanSiswa];
    if (kenapa) pembahasan += `\n\nKenapa ${jawabanSiswa} kurang tepat: ${kenapa}`;
  }

  let ringkas = benar ? "✓ Benar" : `✗ Salah — jawaban benar: ${kunci.jawaban_benar}`;
  if (kunci.keyakinan === "kurang_yakin") ringkas += " (kurang yakin)";

  return keluaran({
    ...dasar,
    jawaban_benar: kunci.jawaban_benar,
    hasil: benar ? "benar" : "salah",
    keyakinan: kunci.keyakinan,
    ringkas,
    pembahasan: pembahasan.trim(),
  });
}

function keluaran(isi) {
  return {
    status: isi.status,
    soal_hash: isi.soal_hash || "",
    soal_terbaca: isi.soal_terbaca || "",
    pilihan: isi.pilihan || {},
    jawaban_siswa: isi.jawaban_siswa || "",
    jawaban_benar: isi.jawaban_benar || "",
    hasil: isi.hasil || "",
    keyakinan: isi.keyakinan || "",
    ringkas: isi.ringkas || "",
    pembahasan: isi.pembahasan || "",
    topik: isi.topik || "",
    catatan_baca: isi.catatan_baca || "",
  };
}

function config(env) {
  const putaran = parseInt(env.PUTARAN_HITUNGAN || "3", 10);
  return {
    modelBaca: env.MODEL_BACA || "gemini-3.8-flash",
    modelSelesai: env.MODEL_SELESAI || "gemini-3.8-flash",
    putaranHitungan: Number.isFinite(putaran) ? Math.min(Math.max(putaran, 1), 5) : 3,
  };
}

// ---------------------------------------------------------------- langkah 1

const PROMPT_BACA = `Kamu membaca tangkapan layar SATU soal pilihan ganda tingkat SMA (Kurikulum Merdeka) dari Google Form atau situs latihan.

Tugasmu HANYA menyalin apa yang terlihat, bukan menjawab soal.

Balas dengan SATU objek JSON:
{
  "status": "ok" atau "tidak_terbaca",
  "soal": "teks soal lengkap; rumus ditulis jelas (pakai ^ untuk pangkat, sqrt() untuk akar)",
  "pilihan": {"A": "...", "B": "...", "C": "...", "D": "...", "E": "..."},
  "jawaban_siswa": "huruf pilihan yang DIPILIH (radio terisi, kotak tercentang, atau tersorot), atau null jika tidak ada yang dipilih",
  "topik": "mata pelajaran — subtopik, misalnya Fisika — Hukum Newton II",
  "jenis": "hitungan" atau "non_hitungan",
  "catatan_baca": "isi jika ada bagian terpotong, buram, atau gambar/grafik/tabel penting yang tidak bisa dibaca; kosongkan jika semua jelas"
}

Aturan:
- Jika pilihan pada form tidak berhuruf, beri huruf A, B, C, ... sesuai urutan dari atas.
- Jangan menebak jawaban_siswa. Jika tidak ada pilihan yang jelas terpilih, isi null.
- Jika ada lebih dari satu soal di layar, ambil soal yang pilihannya sudah dipilih; jika tidak ada, ambil soal yang paling utuh.
- Jika teks soal atau pilihan terpotong sehingga soal tidak bisa dikerjakan, isi status "tidak_terbaca".
- Jika soal bergantung pada gambar/grafik/tabel, deskripsikan isinya selengkap mungkin di dalam "soal".`;

async function bacaSoal(env, cfg, gambar, mediaType) {
  const teks = await panggilGemini(env, cfg.modelBaca, [
    { inline_data: { mime_type: mediaType, data: gambar } },
    { text: PROMPT_BACA },
  ], { temperature: 0, json: true });
  return ambilJson(teks) || { status: "tidak_terbaca", catatan_baca: "Balasan pembacaan tidak valid." };
}

// ---------------------------------------------------------------- langkah 3

function promptSelesai(baca, pilihan) {
  const daftar = Object.entries(pilihan).map(([h, t]) => `${h}. ${t}`).join("\n");
  const huruf = Object.keys(pilihan).join(", ");
  return `Selesaikan soal pilihan ganda SMA (Kurikulum Merdeka) berikut dengan teliti.

SOAL:
${baca.soal}

PILIHAN:
${daftar}

Kerjakan langkah demi langkah di dalam pikiranmu. Untuk soal hitungan, periksa ulang setiap operasi, tanda, dan satuan.
Jika soal ambigu, datanya kurang, atau tidak ada pilihan yang benar, nyatakan itu.

Balas dengan SATU objek JSON:
{
  "jawaban": "huruf yang benar (salah satu dari ${huruf}) atau null jika tidak bisa dipastikan",
  "alasan": "pembahasan untuk siswa SMA, bahasa Indonesia yang jelas, maksimal 70 kata, berisi langkah inti mengapa jawaban itu benar",
  "pilihan_salah": {"<huruf>": "satu kalimat kenapa pilihan ini keliru / kesalahan umum yang membuat siswa memilihnya"},
  "ambigu": true atau false
}
Isi "pilihan_salah" untuk SETIAP pilihan selain jawaban yang benar.`;
}

async function satuPenyelesaian(env, cfg, baca, pilihan) {
  const teks = await panggilGemini(env, cfg.modelSelesai, [{ text: promptSelesai(baca, pilihan) }], { json: true });
  const hasil = ambilJson(teks) || {};
  return {
    jawaban: hurufValid(hasil.jawaban, pilihan),
    alasan: typeof hasil.alasan === "string" ? hasil.alasan : "",
    pilihan_salah: hasil.pilihan_salah && typeof hasil.pilihan_salah === "object" ? hasil.pilihan_salah : {},
    ambigu: hasil.ambigu === true,
  };
}

async function selesaikan(env, cfg, baca, pilihan) {
  const putaran = baca.jenis === "hitungan" ? cfg.putaranHitungan : 1;
  const hasil = await Promise.all(
    Array.from({ length: putaran }, () => satuPenyelesaian(env, cfg, baca, pilihan)),
  );

  let suara = hitungSuara(hasil);

  // Tidak bulat -> satu putaran tambahan sebagai penentu
  if (hasil.length > 1 && suara.terbanyak && suara.jumlah < hasil.length) {
    hasil.push(await satuPenyelesaian(env, cfg, baca, pilihan));
    suara = hitungSuara(hasil);
  }

  const adaAmbigu = hasil.some((h) => h.ambigu);
  const mayoritas = suara.terbanyak && suara.jumlah * 2 > hasil.length;
  if (!mayoritas || (adaAmbigu && suara.jumlah < hasil.length)) {
    return {
      jawaban_benar: "",
      keyakinan: "ragu",
      catatan: adaAmbigu
        ? "Soal tampak ambigu atau datanya kurang, jadi kuncinya tidak dipastikan."
        : "Beberapa penyelesaian menghasilkan jawaban berbeda, jadi kuncinya tidak dipastikan.",
    };
  }

  const bulat = suara.jumlah === hasil.length;
  const contoh = hasil.find((h) => h.jawaban === suara.terbanyak);
  // Soal non-hitungan hanya diselesaikan sekali, jadi labelnya "yakin" hanya jika tidak ambigu
  return {
    jawaban_benar: suara.terbanyak,
    keyakinan: bulat && !adaAmbigu ? "yakin" : "kurang_yakin",
    alasan: contoh ? contoh.alasan : "",
    pilihan_salah: contoh ? contoh.pilihan_salah : {},
    putaran: hasil.length,
  };
}

function hitungSuara(hasil) {
  const hitung = {};
  for (const h of hasil) if (h.jawaban) hitung[h.jawaban] = (hitung[h.jawaban] || 0) + 1;
  let terbanyak = "";
  let jumlah = 0;
  for (const [huruf, n] of Object.entries(hitung)) {
    if (n > jumlah) {
      terbanyak = huruf;
      jumlah = n;
    }
  }
  return { terbanyak, jumlah };
}

// ---------------------------------------------------------------- Gemini API

async function panggilGemini(env, model, parts, { temperature, json: modeJson } = {}) {
  const generationConfig = {};
  if (temperature !== undefined) generationConfig.temperature = temperature;
  if (modeJson) generationConfig.responseMimeType = "application/json";

  const body = JSON.stringify({ contents: [{ role: "user", parts }], generationConfig });
  const url = GEMINI_URL + encodeURIComponent(model) + ":generateContent";

  for (let percobaan = 0; percobaan < 3; percobaan++) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body,
    });

    if (res.status === 429) {
      if (percobaan < 2) {
        await tunggu(6000 * (percobaan + 1));
        continue;
      }
      throw new Error("Jatah gratis Gemini sedang habis (batas per menit atau per hari). Tunggu sebentar lalu coba lagi.");
    }
    if (res.status >= 500) {
      await tunggu(1500 * (percobaan + 1));
      continue;
    }

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const pesan = data && data.error && data.error.message ? data.error.message : `HTTP ${res.status}`;
      throw new Error(`Gemini API: ${pesan}`);
    }

    const kandidat = (data.candidates || [])[0];
    const teks = ((kandidat && kandidat.content && kandidat.content.parts) || [])
      .filter((p) => !p.thought && typeof p.text === "string")
      .map((p) => p.text)
      .join("\n");
    if (!teks && kandidat && kandidat.finishReason && kandidat.finishReason !== "STOP") {
      throw new Error(`Gemini berhenti tanpa jawaban (${kandidat.finishReason}). Coba ambil ulang.`);
    }
    return teks;
  }
  throw new Error("Gemini API sedang sibuk, coba lagi sebentar");
}

// ---------------------------------------------------------------- utilitas

function ambilJson(teks) {
  if (!teks) return null;
  try {
    return JSON.parse(teks);
  } catch {
    // lanjut mencari objek JSON di dalam teks
  }
  const akhir = teks.lastIndexOf("}");
  for (let awal = teks.lastIndexOf("{", akhir); awal >= 0; awal = teks.lastIndexOf("{", awal - 1)) {
    try {
      return JSON.parse(teks.slice(awal, akhir + 1));
    } catch {
      // coba posisi kurung buka sebelumnya
    }
  }
  return null;
}

function normalisasiPilihan(pilihan) {
  const hasil = {};
  for (const h of HURUF) {
    const v = pilihan && (pilihan[h] ?? pilihan[h.toLowerCase()]);
    if (v !== undefined && v !== null && String(v).trim() !== "") hasil[h] = String(v).trim();
  }
  return hasil;
}

function hurufValid(huruf, pilihan) {
  if (!huruf || typeof huruf !== "string") return "";
  const h = huruf.trim().toUpperCase().charAt(0);
  return pilihan[h] ? h : "";
}

async function sidik(soal, pilihan) {
  const teks = (soal + "|" + JSON.stringify(pilihan)).toLowerCase().replace(/\s+/g, " ").trim();
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(teks));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

async function bacaCache(env, hash) {
  if (!env.CACHE) return null;
  const v = await env.CACHE.get("kunci:" + hash);
  return v ? JSON.parse(v) : null;
}

async function simpanCache(env, hash, kunci) {
  if (!env.CACHE) return;
  await env.CACHE.put("kunci:" + hash, JSON.stringify(kunci), { expirationTtl: 60 * 60 * 24 * 90 });
}

function tunggu(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function json(isi, status = 200) {
  return new Response(JSON.stringify(isi), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

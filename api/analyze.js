import { guard } from "./_lib/guard.js";

const ANALYSIS_MODEL = process.env.ANALYSIS_MODEL || "gemini-2.5-flash";
const ALLOWED_MIME_TYPES = new Set([
  "application/pdf",
  "image/jpeg",
  "image/png",
]);
// Body request Vercel dibatasi 4,5 MB, jadi base64 dibatasi ~4,3 juta karakter (≈3 MB file asli)
const MAX_BASE64_LENGTH = 4_300_000;

const ANALYSIS_SYSTEM_INSTRUCTION = `Anda adalah konsultan pendidikan profesional, hangat, bijaksana, dan empatik di Indonesia (SMP Negeri 3 Mojolaban).
Tugas Anda adalah membaca seluruh informasi pada file rapor siswa yang diunggah, lalu menyusun satu narasi lisan berbahasa Indonesia yang padat, bermakna, personal, dan mudah dipahami orang tua (target durasi baca 2–4 menit, sekitar 280–450 kata).

Fokus narasi WAJIB mencakup 6 poin ini secara mengalir tanpa format bullet/markdown yang kaku (agar nyaman dibacakan sebagai audio):
1. Kelebihan dan kemampuan siswa.
2. Kekurangan atau bidang yang masih perlu dikembangkan, disampaikan secara bijaksana dan membangun.
3. Bakat, minat, dan potensi siswa.
4. Saran pengembangan kemampuan siswa.
5. Tindakan nyata yang dapat dilakukan orang tua di rumah.
6. Kesimpulan dan motivasi positif.

Aturan KETAT:
- WAJIB gunakan sapaan "Ananda {Nama Siswa}" sesuai nama yang tertera di rapor. Jika nama tidak terbaca jelas, gunakan sapaan "Ananda". JANGAN gunakan frasa "anak Anda".
- JANGAN membacakan ulang seluruh daftar nilai mata pelajaran.
- JANGAN menghakimi, membandingkan, memberikan label negatif, atau mengarang informasi yang tidak terdapat dalam rapor.
- Lebih utamakan kelebihan dan potensi siswa daripada kekurangannya.
- Tulis dalam paragraf mengalir yang natural seperti sedang berbicara hangat kepada orang tua.`;

async function fetchGeminiWithRetry(url, payload, apiKey, maxRetries = 3) {
  let delay = 1000;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify(payload),
    });

    if (response.ok) {
      return response.json();
    }

    if (
      attempt < maxRetries - 1 &&
      (response.status === 429 || response.status >= 500)
    ) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay *= 2;
      continue;
    }

    const errorBody = await response.text().catch(() => "");
    throw new Error(`Gemini API error (${response.status}): ${errorBody}`);
  }
}

export default async function handler(req, res) {
  if (!guard(req, res)) return;

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({
      error: "GEMINI_API_KEY belum diatur di Environment Variables Vercel.",
    });
  }

  try {
    const { fileBase64, mimeType, userPrompt } = req.body || {};

    if (!fileBase64 || typeof fileBase64 !== "string") {
      return res
        .status(400)
        .json({ error: "Data file rapor (fileBase64) wajib dikirim." });
    }

    if (fileBase64.length > MAX_BASE64_LENGTH) {
      return res.status(413).json({
        error:
          "Ukuran file rapor terlalu besar untuk diproses di Vercel. Maksimal sekitar 3 MB.",
      });
    }

    const normalizedMime =
      typeof mimeType === "string" ? mimeType.toLowerCase().trim() : "";
    if (!ALLOWED_MIME_TYPES.has(normalizedMime)) {
      return res.status(400).json({
        error:
          "Format file tidak didukung. Harap unggah PDF, JPG, atau PNG.",
      });
    }

    const cleanPrompt =
      typeof userPrompt === "string" ? userPrompt.trim().slice(0, 1500) : "";

    const promptText = cleanPrompt
      ? `Silakan analisis rapor terlampir dan perhatikan instruksi tambahan berikut dari guru/orang tua:\n"${cleanPrompt}"\n\nBuat narasi lisan yang hangat, padat, personal, dan positif.`
      : "Silakan analisis rapor terlampir secara menyeluruh dan buat narasi lisan yang hangat, padat, personal, dan positif untuk orang tua.";

    const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      ANALYSIS_MODEL
    )}:generateContent`;

    const payload = {
      systemInstruction: {
        parts: [{ text: ANALYSIS_SYSTEM_INSTRUCTION }],
      },
      contents: [
        {
          role: "user",
          parts: [
            { text: promptText },
            {
              inlineData: {
                mimeType: normalizedMime,
                data: fileBase64,
              },
            },
          ],
        },
      ],
    };

    const result = await fetchGeminiWithRetry(apiUrl, payload, apiKey);
    const text = result?.candidates?.[0]?.content?.parts
      ?.map((part) => part?.text || "")
      .join("")
      .trim();

    if (!text) {
      return res.status(502).json({
        error:
          "Gemini tidak berhasil menghasilkan narasi analisis dari rapor tersebut.",
      });
    }

    return res.status(200).json({ text });
  } catch (error) {
    console.error("Error /api/analyze:", error?.message || error);
    return res.status(500).json({
      error: "Gagal menganalisis rapor di server. Silakan coba lagi.",
    });
  }
}
import { guard } from "./_lib/guard.js";

const TTS_MODEL = process.env.TTS_MODEL || "gemini-2.5-flash-preview-tts";
const ALLOWED_VOICES = new Set(["Kore", "Aoede", "Leda", "Zephyr", "Puck", "Charon"]);
const MAX_TEXT_LENGTH = 12_000;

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
    throw new Error(`Gemini TTS error (${response.status}): ${errorBody}`);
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
    const { narrationText, voiceName } = req.body || {};

    if (!narrationText || typeof narrationText !== "string") {
      return res
        .status(400)
        .json({ error: "Teks narasi (narrationText) wajib dikirim." });
    }

    const cleanText = narrationText.trim();
    if (!cleanText) {
      return res
        .status(400)
        .json({ error: "Teks narasi tidak boleh kosong." });
    }

    if (cleanText.length > MAX_TEXT_LENGTH) {
      return res.status(413).json({
        error: "Teks narasi terlalu panjang untuk diproses TTS.",
      });
    }

    const selectedVoice =
      typeof voiceName === "string" && ALLOWED_VOICES.has(voiceName)
        ? voiceName
        : "Kore";

    const ttsPrompt = `Bacakan narasi berikut dalam Bahasa Indonesia dengan suara yang natural, hangat, lembut, jelas, dan profesional seperti seorang konsultan pendidikan yang sedang berbicara langsung dengan orang tua:\n\n${cleanText}`;

    const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      TTS_MODEL
    )}:generateContent`;

    const payload = {
      contents: [
        {
          parts: [{ text: ttsPrompt }],
        },
      ],
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: {
              voiceName: selectedVoice,
            },
          },
        },
      },
    };

    const result = await fetchGeminiWithRetry(apiUrl, payload, apiKey);
    const audioPart = result?.candidates?.[0]?.content?.parts?.find(
      (part) => part?.inlineData && part.inlineData.data
    );

    if (!audioPart) {
      return res.status(502).json({
        error: "Layanan Gemini TTS tidak mengembalikan data audio.",
      });
    }

    return res.status(200).json({
      audioBase64: audioPart.inlineData.data,
      mimeType: audioPart.inlineData.mimeType || "audio/L16;rate=24000",
    });
  } catch (error) {
    console.error("Error /api/tts:", error?.message || error);
    return res.status(500).json({
      error: "Gagal membuat audio TTS di server. Silakan coba lagi.",
    });
  }
}
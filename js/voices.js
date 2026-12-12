let voices = [];

// "ar_SA" (Android) and "ar-SA" should be treated the same.
const normalize = (lang) => (lang || "").toLowerCase().replace("_", "-");

export function isSpeechSupported() {
  return "speechSynthesis" in window && "SpeechSynthesisUtterance" in window;
}

// True if the voice language ("ar-SA") belongs to the language code ("ar").
export function voiceMatchesLang(voice, lang) {
  const voiceLang = normalize(voice.lang);
  return voiceLang === lang || voiceLang.startsWith(lang + "-");
}

// getVoices() is often empty at first, so wait for "voiceschanged" (with a timeout fallback).
export function loadVoices(timeoutMs = 2000) {
  const synth = window.speechSynthesis;
  // Browsers keep adding voices later (e.g. Chrome's online voices), so keep the list fresh.
  synth.addEventListener("voiceschanged", () => (voices = synth.getVoices()));

  return new Promise((resolve) => {
    voices = synth.getVoices();
    if (voices.length > 0) return resolve(voices);

    const timer = setTimeout(done, timeoutMs);
    synth.addEventListener("voiceschanged", done, { once: true });
    function done() {
      clearTimeout(timer);
      voices = synth.getVoices();
      resolve(voices);
    }
  });
}

export function getAllVoices() {
  return voices;
}

export function getVoicesFor(lang) {
  return voices.filter((voice) => voiceMatchesLang(voice, lang));
}

// Best voice for a language: local (works offline, no network delay) first, then the system default.
export function pickDefaultVoice(lang) {
  const candidates = getVoicesFor(lang);
  return candidates.find((v) => v.localService && v.default) || candidates.find((v) => v.localService) || candidates.find((v) => v.default) || candidates[0] || null;
}

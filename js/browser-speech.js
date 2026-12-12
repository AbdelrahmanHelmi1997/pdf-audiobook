function speechError(code) {
  return Object.assign(new Error(code), { code });
}

// Voice engine backed by the browser's built-in speechSynthesis.
// Every engine has: speak(sentence, { rate }) -> Promise, cancel(), and optionally prepare()/unlock().
// voiceFor(lang) returns the voice to use for a language (or null for the browser default).
export function createBrowserSpeech({ voiceFor = () => null } = {}) {
  // Keep a reference: Chrome may garbage-collect a running utterance and never fire "end".
  let activeUtterance = null;

  return {
    name: "browser",

    // Resolves when the sentence has been spoken (or was cancelled); rejects on a real error.
    speak(sentence, { rate = 1 } = {}) {
      return new Promise((resolve, reject) => {
        if (!("speechSynthesis" in window)) return reject(speechError("language-unavailable"));

        const utterance = new SpeechSynthesisUtterance(sentence.text);
        const chosen = voiceFor(sentence.lang);
        utterance.lang = chosen ? chosen.lang : sentence.lang;
        if (chosen) utterance.voice = chosen;
        utterance.rate = rate;

        utterance.onend = () => resolve();
        utterance.onerror = (event) => {
          if (event.error === "canceled" || event.error === "interrupted") return resolve();
          reject(speechError(event.error));
        };

        activeUtterance = utterance;
        window.speechSynthesis.speak(utterance);
      });
    },

    cancel() {
      if ("speechSynthesis" in window) window.speechSynthesis.cancel();
    },
  };
}

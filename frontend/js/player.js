const noop = () => {};
const START_DELAY_MS = 50; // Chrome can drop a speak() call made right after cancel()
const MAX_ERRORS_IN_A_ROW = 3;
const FATAL_ERRORS = new Set(["not-allowed", "language-unavailable", "voice-unavailable"]);
const PREPARE_DELAY_MS = 250; // while paused, prepare a sentence only once the listener stops on it
const LOOKAHEAD_SENTENCES = 3; // engines may start preparing these early (needed for neural voices)

// A queue player that speaks one sentence at a time using voice engines.
//   engines             all engines (they are cancelled together)
//   engineFor(sentence) which engine speaks this sentence
//   onSentenceStart(id) the current sentence changed
//   onFinished()        the last sentence ended
//   onStateChange(playing) playing / paused
//   onError(code)       playback stopped because speech keeps failing
//   moreComing()        true while sentences are still being added (OCR); the player then waits at the end
//   onWaiting()         the player reached the end and is waiting for more sentences
export function createPlayer({
  engines,
  engineFor,
  onSentenceStart = noop,
  onFinished = noop,
  onStateChange = noop,
  onError = noop,
  moreComing = () => false,
  onWaiting = noop,
}) {
  let sentences = [];
  let currentIndex = 0;
  let isPlaying = false;
  let rate = 1;

  // Every play/pause/stop bumps the token. A loop belonging to an older token stops as soon
  // as it notices, so a late "end" after cancel() can't advance the queue.
  let runToken = 0;
  let errorsInARow = 0;
  let wakeUp = null; // resolves the wait at the end of the book when sentences are added

  function setPlaying(value) {
    if (isPlaying === value) return;
    isPlaying = value;
    onStateChange(value);
  }

  // keep: a sentence whose audio is still wanted (about to be played), so its request goes on.
  function cancelEngines(keep = null) {
    for (const engine of engines) engine.cancel({ keep, rate });
  }

  // While paused, start making the current sentence, so Play starts at once. It waits a moment
  // first: the server can't stop a sentence it has started, so holding an arrow key or jumping
  // around shouldn't start work on every sentence passed on the way.
  let prepareTimer = null;
  function prepareCurrent() {
    clearTimeout(prepareTimer);
    const sentence = sentences[currentIndex];
    if (!sentence || isPlaying) return;
    cancelEngines(sentence); // drop what was prepared for an earlier position
    prepareTimer = setTimeout(() => {
      prepareTimer = null;
      if (isPlaying || sentences[currentIndex] !== sentence) return;
      engineFor(sentence).prepare?.(sentence, { rate });
    }, PREPARE_DELAY_MS);
  }

  function wake() {
    wakeUp?.();
    wakeUp = null;
  }

  function halt(keep = null) {
    runToken++;
    wake(); // a loop waiting for more sentences ends now
    cancelEngines(keep);
    setPlaying(false);
  }

  function prepareUpcoming() {
    for (let i = 1; i <= LOOKAHEAD_SENTENCES; i++) {
      const upcoming = sentences[currentIndex + i];
      if (!upcoming) return;
      engineFor(upcoming).prepare?.(upcoming, { rate });
    }
  }

  async function run(token) {
    while (token === runToken) {
      if (currentIndex >= sentences.length && moreComing()) {
        onWaiting();
        await new Promise((resolve) => (wakeUp = resolve));
        continue;
      }
      if (currentIndex >= sentences.length) {
        currentIndex = 0;
        setPlaying(false);
        onFinished();
        return;
      }

      const sentence = sentences[currentIndex];
      const engine = engineFor(sentence);
      onSentenceStart(sentence.id);
      prepareUpcoming();

      try {
        await engine.speak(sentence, { rate });
        if (token !== runToken) return;
        errorsInARow = 0;
        currentIndex++;
      } catch (error) {
        if (token !== runToken) return;
        // The engine gave up (e.g. the neural voice failed to load): retry on the fallback engine.
        if (error.code === "engine-unavailable" && engineFor(sentence) !== engine) continue;

        errorsInARow++;
        if (FATAL_ERRORS.has(error.code) || errorsInARow >= MAX_ERRORS_IN_A_ROW) {
          halt();
          onError(error.code);
          return;
        }
        currentIndex++; // skip the sentence that failed
      }
    }
  }

  function play(fromIndex = currentIndex) {
    if (sentences.length === 0) return;
    currentIndex = Math.min(Math.max(fromIndex, 0), sentences.length - 1);
    errorsInARow = 0;
    const token = ++runToken;
    clearTimeout(prepareTimer); // playing asks for the sentence itself
    cancelEngines(sentences[currentIndex]); // its audio may be ready or on its way: keep it
    for (const engine of engines) engine.unlock?.(); // must happen inside the user's click / key press
    setPlaying(true);
    onSentenceStart(sentences[currentIndex].id); // show (and save) the new place at once, even if paused right away
    setTimeout(() => run(token), START_DELAY_MS);
  }

  // speechSynthesis.pause() is unreliable in Chrome, so pause = cancel and remember the sentence.
  function pause() {
    halt(sentences[currentIndex]); // Play again resumes this sentence, so let it finish
    prepareCurrent();
  }

  function resume() {
    play(currentIndex);
  }

  function toggle() {
    if (isPlaying) pause();
    else resume();
  }

  // Stop and go back to the first sentence of the current page.
  function stop() {
    if (sentences.length === 0) return;
    halt();
    const pageNumber = sentences[Math.min(currentIndex, sentences.length - 1)].pageNumber;
    currentIndex = sentences.findIndex((s) => s.pageNumber === pageNumber);
    onSentenceStart(sentences[currentIndex].id);
    prepareCurrent();
  }

  // Move to a sentence; keeps playing from there if playing, otherwise just selects it.
  function goTo(index) {
    if (sentences.length === 0) return;
    const target = Math.min(Math.max(index, 0), sentences.length - 1);
    if (isPlaying) {
      play(target);
    } else {
      currentIndex = target;
      onSentenceStart(sentences[target].id);
      prepareCurrent();
    }
  }

  function setSentences(newSentences, startIndex = 0) {
    halt();
    sentences = newSentences;
    currentIndex = Math.min(Math.max(startIndex, 0), Math.max(sentences.length - 1, 0));
  }

  // Swaps in a new sentence list without interrupting the sentence being read.
  // index is where the current position is in the new list.
  function replaceSentences(newSentences, index) {
    sentences = newSentences;
    currentIndex = Math.min(Math.max(index, 0), sentences.length);
    wake();
  }

  // Changing speed or voice restarts the current sentence so the change is heard at once
  // (or, while paused, prepares it again in the new voice).
  function restartIfPlaying() {
    if (isPlaying) play(currentIndex);
    else prepareCurrent();
  }

  return {
    setSentences,
    replaceSentences,
    wake, // call when moreComing() turns false so a waiting player can finish
    play,
    pause,
    resume,
    toggle,
    stop,
    restartIfPlaying,
    goTo,
    next: () => goTo(currentIndex + 1),
    previous: () => goTo(currentIndex - 1),
    setRate(value) {
      rate = value;
      restartIfPlaying();
    },
    get isPlaying() {
      return isPlaying;
    },
    get rate() {
      return rate;
    },
    get currentIndex() {
      return currentIndex;
    },
    get sentenceCount() {
      return sentences.length;
    },
  };
}

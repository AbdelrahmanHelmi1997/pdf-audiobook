"""Finds the fastest Kokoro settings for this machine. Runs inside the backend image:

    docker compose exec -T backend python - < backend/bench_model.py

It loads its own copies of the model, so the running app is untouched (but they share the
CPU, so run it when nobody is listening). The smaller int8 model is downloaded to /tmp the
first time (~88 MB). Takes a few minutes on a 4-core VPS; results print as they come.
"""

import os
import statistics
import time
import urllib.request
from pathlib import Path

import onnxruntime as ort
from kokoro_onnx import Kokoro

MODEL_DIR = Path(os.environ.get("KOKORO_MODEL_DIR", "/app/models"))
INT8_URL = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.int8.onnx"
INT8 = Path("/tmp/kokoro-v1.0.int8.onnx")
CPUS = len(os.sched_getaffinity(0))

SENTENCES = {
    "short": "Hi there.",
    "medium": "The morning was cold, and the river ran fast beneath the old stone bridge.",
    "long": "Scientists have long suspected that the oceans hold far more carbon than the atmosphere, "
    "and new measurements suggest the gap is even wider than anyone expected.",
}
RUNS = 2  # timed runs per sentence (after one warm-up), the median is shown


def models():
    found = [p for p in [MODEL_DIR / "kokoro-v1.0.onnx", MODEL_DIR / "kokoro-v1.0.int8.onnx"] if p.exists()]
    if not any("int8" in p.name for p in found):
        if not INT8.exists():
            print("downloading the int8 model…", flush=True)
            urllib.request.urlretrieve(INT8_URL, INT8)
        found.append(INT8)
    return found


def load(model: Path, threads: int, spinning: bool) -> Kokoro:
    options = ort.SessionOptions()
    options.intra_op_num_threads = threads
    options.inter_op_num_threads = 1
    options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    options.add_session_config_entry("session.intra_op.allow_spinning", "1" if spinning else "0")
    session = ort.InferenceSession(str(model), options, providers=["CPUExecutionProvider"])
    return Kokoro.from_session(session, str(MODEL_DIR / "voices-v1.0.bin"))


def main():
    print(f"onnxruntime {ort.__version__}, {CPUS} CPUs", flush=True)
    thread_options = sorted({CPUS, max(1, CPUS - 1)}, reverse=True)
    results = []
    print(f"{'model':<6} {'threads':>7} {'spin':>5} | {'short':>6} {'medium':>7} {'long':>6} | x real time (long)", flush=True)
    for model in models():
        for threads in thread_options:
            for spinning in (True, False):
                kokoro = load(model, threads, spinning)
                kokoro.create("Warm up.", voice="af_heart", speed=1.0, lang="en-us")
                times, audio_seconds = {}, 0.0
                for name, text in SENTENCES.items():
                    runs = []
                    for _ in range(RUNS):
                        start = time.perf_counter()
                        samples, rate = kokoro.create(text, voice="af_heart", speed=1.0, lang="en-us")
                        runs.append(time.perf_counter() - start)
                    times[name] = statistics.median(runs)
                    if name == "long":
                        audio_seconds = len(samples) / rate
                label = "int8" if "int8" in model.name else "fp32"
                rtf = times["long"] / audio_seconds
                results.append((times["medium"], label, threads, spinning))
                print(
                    f"{label:<6} {threads:>7} {'on' if spinning else 'off':>5} | {times['short']:>5.2f}s {times['medium']:>6.2f}s "
                    f"{times['long']:>5.2f}s | {rtf:.2f}x",
                    flush=True,
                )
                del kokoro
    best = min(results)
    print(f"\nfastest for a typical sentence: {best[1]} model, {best[2]} threads, spinning {'on' if best[3] else 'off'}")


if __name__ == "__main__":
    main()

# Backend: the Kokoro text-to-speech API (FastAPI), on port 8000.
FROM python:3.12-slim

RUN useradd -m -u 1000 user
WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# The model (~325 MB) and voices are fetched at build time; they are too big for git.
# MODEL_FILE can be the smaller kokoro-v1.0.int8.onnx (~88 MB) for machines with little memory.
ARG MODEL_BASE=https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0
ARG MODEL_FILE=kokoro-v1.0.onnx
ADD ${MODEL_BASE}/${MODEL_FILE} ${MODEL_BASE}/voices-v1.0.bin /app/models/

COPY app.py accounts.py email_check.py observe.py ./

# Workers and threads default to 0 = worked out from the CPUs the container may use.
# Accounts and reading positions (no PDFs) go in /app/data, a volume in compose.yaml.
RUN mkdir -p /app/data
ENV ACCOUNTS_DB=/app/data/accounts.db KOKORO_MODEL_DIR=/app/models KOKORO_MODEL_FILE=${MODEL_FILE} KOKORO_WORKERS=0 KOKORO_THREADS=0
RUN chown -R user /app
USER user

EXPOSE 8000
HEALTHCHECK --interval=10s --timeout=5s --start-period=60s --retries=3 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/api/health', timeout=4)"
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8000", "--no-access-log"]

# PDF audiobook reader + Kokoro text-to-speech server, in one container.
# Easiest with Docker Compose: docker compose up -d --build (see compose.yaml).
FROM python:3.12-slim

# Run as a normal user, not root.
RUN useradd -m -u 1000 user
WORKDIR /app

COPY server/requirements.txt server/requirements.txt
RUN pip install --no-cache-dir -r server/requirements.txt

# The model (~325 MB) and voices are fetched at build time; they are too big for git.
# MODEL_FILE can be the smaller kokoro-v1.0.int8.onnx (~88 MB) for hosts with little memory.
ARG MODEL_BASE=https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0
ARG MODEL_FILE=kokoro-v1.0.onnx
ADD ${MODEL_BASE}/${MODEL_FILE} ${MODEL_BASE}/voices-v1.0.bin /app/models/

# Only the site's public files are served.
COPY index.html /app/site/
COPY css /app/site/css
COPY js /app/site/js
COPY server/app.py server/app.py

# KOKORO_THREADS should match the CPU cores the machine really has.
ENV KOKORO_MODEL_DIR=/app/models KOKORO_MODEL_FILE=${MODEL_FILE} SITE_DIR=/app/site KOKORO_THREADS=2
RUN chown -R user /app
USER user

EXPOSE 7860
# Listens on $PORT if set, otherwise 7860.
CMD ["sh", "-c", "exec uvicorn server.app:app --host 0.0.0.0 --port ${PORT:-7860}"]

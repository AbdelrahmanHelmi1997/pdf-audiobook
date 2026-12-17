# PDF audiobook reader + Kokoro text-to-speech server, in one container.
# Built by Hugging Face Spaces (Docker SDK), and runnable anywhere Docker runs:
#   docker build -t pdf-audiobook . && docker run -p 7860:7860 pdf-audiobook
FROM python:3.12-slim

# Hugging Face Spaces runs the container as user 1000.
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

# Hugging Face free CPU Spaces have 2 vCPUs; raise this on bigger hardware.
ENV KOKORO_MODEL_DIR=/app/models KOKORO_MODEL_FILE=${MODEL_FILE} SITE_DIR=/app/site KOKORO_THREADS=2
RUN chown -R user /app
USER user

EXPOSE 7860
# Hosts like Render and Cloud Run say which port to use in $PORT.
CMD ["sh", "-c", "exec uvicorn server.app:app --host 0.0.0.0 --port ${PORT:-7860}"]

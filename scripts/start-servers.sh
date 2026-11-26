#!/usr/bin/env bash
# Starts the local servers the agent talks to, each only if it isn't already answering:
#   Ollama (11434), whisper-server (8080), Kokoro-FastAPI in Docker (8880), livekit-server --dev (7880).
# Logs go to .logs/. Stop them with scripts/stop-servers.sh.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .logs .models

LLM_MODEL="${LLM_MODEL:-inkling-2-mini:26b-a5b-nvfp4}"
WHISPER_MODEL="${WHISPER_MODEL:-.models/ggml-large-v3-turbo.bin}"
WHISPER_URL="https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo.bin"
# Pinned by digest (the image that was tested); Kokoro-FastAPI's :latest moves.
KOKORO_IMAGE="${KOKORO_IMAGE:-ghcr.io/remsky/kokoro-fastapi-cpu@sha256:f54c5960c2b9387f6349080a9944f8bc7e8cdb98a4ef9238cb0b0f9ff9795f44}"

need() { command -v "$1" > /dev/null || { echo "missing: $1 ($2)" >&2; exit 1; }; }
need ollama "brew install ollama"
need whisper-server "brew install whisper-cpp"
need docker "Docker Desktop"
need livekit-server "brew install livekit"

up() { curl -s -o /dev/null -m 2 "$1"; }
wait_for() { # name url seconds
  for _ in $(seq 1 "$3"); do up "$2" && { echo "  $1 is up"; return; }; sleep 1; done
  echo "  $1 didn't come up; see .logs/" >&2; exit 1
}

echo "Ollama (11434)"
if ! up http://127.0.0.1:11434/api/version; then
  nohup ollama serve > .logs/ollama.log 2>&1 &
  wait_for Ollama http://127.0.0.1:11434/api/version 30
fi
ollama list | grep -q "^${LLM_MODEL} " || ollama pull "$LLM_MODEL"

echo "whisper-server (8080)"
if ! up http://127.0.0.1:8080/; then
  [ -f "$WHISPER_MODEL" ] || curl -L --fail -o "$WHISPER_MODEL" "$WHISPER_URL"
  nohup whisper-server -m "$WHISPER_MODEL" --host 127.0.0.1 --port 8080 \
    --inference-path /v1/audio/transcriptions > .logs/whisper.log 2>&1 &
  wait_for whisper-server http://127.0.0.1:8080/ 120
fi

echo "Kokoro (8880)"
if ! up http://127.0.0.1:8880/v1/models; then
  docker rm -f kokoro > /dev/null 2>&1 || true
  docker run -d --name kokoro -p 127.0.0.1:8880:8880 "$KOKORO_IMAGE" > /dev/null
  wait_for Kokoro http://127.0.0.1:8880/v1/models 120
fi

echo "LiveKit (7880)"
if ! up http://127.0.0.1:7880/; then
  nohup livekit-server --dev --bind 127.0.0.1 > .logs/livekit.log 2>&1 &
  wait_for livekit-server http://127.0.0.1:7880/ 30
fi

echo "All servers are up. Talk to the agent: pnpm console   (or: pnpm dev, then pnpm test)"

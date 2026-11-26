#!/usr/bin/env bash
# Stops what scripts/start-servers.sh started (leaves Ollama running unless --all is given).
set -uo pipefail
pkill -f "whisper-server .*--port 8080" && echo "stopped whisper-server"
docker rm -f kokoro > /dev/null 2>&1 && echo "stopped Kokoro"
pkill -f "livekit-server --dev" && echo "stopped livekit-server"
if [ "${1:-}" = "--all" ]; then pkill -f "ollama serve" && echo "stopped Ollama"; fi
exit 0

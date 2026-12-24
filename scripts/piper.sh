#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
state=.piper.local
python="$state/venv/bin/python"
if [ ! -x "$python" ]; then
  if command -v python3.12 >/dev/null; then
    python3.12 -m venv "$state/venv"
  else
    python3 -m venv "$state/venv"
  fi
fi
if ! "$python" -c 'from importlib.metadata import version; assert version("piper-tts") == "1.9.2"' 2>/dev/null; then
  "$python" -m pip install --only-binary=:all: piper-tts==1.9.2
fi
"$python" -m piper_tts.download_voices --download-dir "$state/voices" en_US-lessac-medium ru_RU-irina-medium "$@"
exec "$python" -B scripts/piper_server.py

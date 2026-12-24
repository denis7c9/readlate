"""Readlate's optional loopback-only speech service. Run via npm run piper."""

import io
import json
import re
import wave
from functools import lru_cache
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock

from piper_tts import PiperVoice
from local_translation import translate

speech_lock = Lock()
translation_lock = Lock()

HOST, PORT = "127.0.0.1", 8765
ORIGINS = {
    "https://denis1011101.github.io",
    "http://localhost:3000",
    "http://127.0.0.1:3000",
}
DIRECTORY = Path(__file__).resolve().parents[1] / ".piper.local" / "voices"
VOICES = {
    path.stem: path for path in DIRECTORY.glob("*.onnx")
    if re.fullmatch(r"[a-z]{2,3}_[A-Z]{2}-[a-zA-Z0-9_]+-[a-z_]+", path.stem)
    and path.with_suffix(".onnx.json").is_file()
}


@lru_cache(maxsize=2)
def load_voice(name):
    return PiperVoice.load(str(VOICES[name]))


class Handler(BaseHTTPRequestHandler):
    timeout = 15

    def log_message(self, *args):
        pass  # Never log requests or book text.

    def allowed(self):
        if (self.headers.get("Host") != f"{HOST}:{PORT}"
                or self.headers.get("Origin") not in ORIGINS
                or self.path not in ("/voices", "/synthesize", "/translate")):
            self.send_error(403)
            return False
        return True

    def reply(self, status, data=b"", mime="application/json"):
        self.send_response(status)
        self.send_header("Access-Control-Allow-Origin", self.headers["Origin"])
        self.send_header("Vary", "Origin")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        if self.command == "OPTIONS":
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.send_header("Access-Control-Allow-Private-Network", "true")
        self.end_headers()
        self.wfile.write(data)

    def do_OPTIONS(self):
        if self.allowed():
            self.reply(204)

    def do_GET(self):
        if not self.allowed():
            return
        if self.path != "/voices":
            return self.reply(404)
        self.reply(200, json.dumps(sorted(VOICES)).encode())

    def do_POST(self):
        if not self.allowed():
            return
        if self.path not in ("/synthesize", "/translate") or self.headers.get_content_type() != "application/json":
            return self.reply(400)
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 65536:
                return self.reply(413)
            request = json.loads(self.rfile.read(size))
            if self.path == "/translate":
                return self.translate_batch(request)
            name, text = request["voice"], request["text"]
            if not isinstance(text, str) or not text.strip() or len(text) > 16000:
                return self.reply(400)
            if name not in VOICES:
                return self.reply(404)
        except (ValueError, KeyError, TypeError, RecursionError):
            return self.reply(400)
        output = io.BytesIO()
        try:
            with speech_lock, wave.open(output, "wb") as wav:
                load_voice(name).synthesize_wav(text, wav)
        except Exception:
            return self.reply(500)
        self.reply(200, output.getvalue(), "audio/wav")

    def translate_batch(self, request):
        if not translation_lock.acquire(blocking=False):
            return self.reply(409)
        try:
            result = translate(request)
        except FileNotFoundError:
            return self.reply(404)
        except OSError:
            return self.reply(503)
        except RuntimeError:
            return self.reply(502)
        finally:
            translation_lock.release()
        self.reply(200, json.dumps(result).encode())


if __name__ == "__main__":
    if not VOICES:
        raise SystemExit("No voices installed. Run npm run piper.")
    with ThreadingHTTPServer((HOST, PORT), Handler) as server:
        print(f"Readlate Piper at http://{HOST}:{PORT} — {', '.join(VOICES)}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass

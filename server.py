#!/usr/bin/env python3
"""
Localhost server + CORS proxy + restock_log.txt persistence untuk Torn Tracker.
Jalankan: python3 server.py [port]
Default port: 8080 -> buka http://localhost:8080
"""

from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs
from urllib.request import Request, urlopen
from urllib.error import HTTPError, URLError
import json
import mimetypes
import os
import sys

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8080
ROOT = os.path.dirname(os.path.abspath(__file__))
LOG_FILE = os.path.join(ROOT, "restock_log.txt")
MAX_LOG_BYTES = 2 * 1024 * 1024  # 2 MB cap on disk

mimetypes.add_type("application/manifest+json", ".webmanifest")
mimetypes.add_type("application/javascript", ".js")

ALLOWED_SCHEMES = ("http", "https")


class TornTrackerHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == "/api/health":
            self._send_json(200, {"ok": True, "proxy": True, "log_file": os.path.basename(LOG_FILE)})
            return

        if parsed.path == "/api/logs":
            if os.path.exists(LOG_FILE):
                with open(LOG_FILE, "r", encoding="utf-8", errors="replace") as f:
                    txt = f.read()
                size = os.path.getsize(LOG_FILE)
            else:
                txt = ""
                size = 0
            self._send_json(200, {"ok": True, "text": txt, "bytes": size})
            return

        if parsed.path == "/api/proxy":
            qs = parse_qs(parsed.query)
            target = (qs.get("url") or [""])[0].strip()
            if not target:
                self._send_json(400, {"error": "Parameter 'url' wajib diisi."})
                return
            t_parsed = urlparse(target)
            if t_parsed.scheme not in ALLOWED_SCHEMES or not t_parsed.netloc:
                self._send_json(400, {"error": "URL tidak valid."})
                return

            try:
                req = Request(
                    target,
                    headers={
                        "User-Agent": "TornTrackerLocalhost/1.1",
                        "Accept": "application/json, text/plain, */*",
                    },
                )
                with urlopen(req, timeout=15) as resp:
                    body = resp.read()
                    ctype = resp.headers.get("Content-Type", "application/json; charset=utf-8")
                    self.send_response(resp.status)
                    self.send_header("Content-Type", ctype)
                    self.send_header("Access-Control-Allow-Origin", "*")
                    self.end_headers()
                    self.wfile.write(body)
            except HTTPError as err:
                body = err.read()
                self.send_response(err.code)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()
                self.wfile.write(body or json.dumps({"error": f"HTTP {err.code}"}).encode())
            except URLError as err:
                self._send_json(502, {"error": f"Gagal menghubungi target: {err.reason}"})
            except Exception as err:
                self._send_json(500, {"error": str(err)})
            return

        super().do_GET()

    def do_POST(self):
        parsed = urlparse(self.path)
        if parsed.path == "/api/logs":
            length = int(self.headers.get("Content-Length", "0") or "0")
            raw = self.rfile.read(min(length, MAX_LOG_BYTES))
            try:
                payload = json.loads(raw.decode("utf-8"))
                lines = payload.get("lines") or []
                mode = payload.get("mode", "append")
                if mode == "replace":
                    with open(LOG_FILE, "w", encoding="utf-8") as f:
                        f.write("\n".join(lines) + ("\n" if lines else ""))
                else:
                    if os.path.exists(LOG_FILE) and os.path.getsize(LOG_FILE) > MAX_LOG_BYTES:
                        with open(LOG_FILE, "r", encoding="utf-8", errors="replace") as f:
                            kept = f.read().splitlines()[-600:]
                        with open(LOG_FILE, "w", encoding="utf-8") as f:
                            f.write("\n".join(kept) + "\n")
                    with open(LOG_FILE, "a", encoding="utf-8") as f:
                        if lines:
                            f.write("\n".join(lines) + "\n")
                size = os.path.getsize(LOG_FILE) if os.path.exists(LOG_FILE) else 0
                self._send_json(200, {"ok": True, "bytes": size})
            except Exception as err:
                self._send_json(400, {"error": str(err)})
            return
        self._send_json(404, {"error": "Not found"})

    def do_DELETE(self):
        parsed = urlparse(self.path)
        if parsed.path == "/api/logs":
            if os.path.exists(LOG_FILE):
                os.remove(LOG_FILE)
            self._send_json(200, {"ok": True, "bytes": 0})
            return
        self._send_json(404, {"error": "Not found"})

    def _send_json(self, code, payload):
        data = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(data)


if __name__ == "__main__":
    server = ThreadingHTTPServer(("127.0.0.1", PORT), TornTrackerHandler)
    print(f"Torn Tracker berjalan di http://localhost:{PORT}")
    print(f"Log restock otomatis disimpan di: {LOG_FILE}")
    print("Tekan Ctrl+C untuk berhenti.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nServer dihentikan.")
        server.server_close()

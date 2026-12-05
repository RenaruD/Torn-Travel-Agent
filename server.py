#!/usr/bin/env python3
"""
Localhost server + CORS proxy untuk Torn Tracker.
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
            self._send_json(200, {"ok": True, "proxy": True})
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
                        "User-Agent": "TornTrackerLocalhost/1.0",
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
    print("Tekan Ctrl+C untuk berhenti.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nServer dihentikan.")
        server.server_close()

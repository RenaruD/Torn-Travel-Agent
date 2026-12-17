#!/usr/bin/env python3
"""
Localhost server + CORS proxy + restock_log.txt (10 MB auto-summary) untuk Torn Tracker.
Jalankan: python3 server.py [port]
Default port: 8080 -> buka http://localhost:8080
"""

from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs
from urllib.request import Request, urlopen
from urllib.error import HTTPError, URLError
from datetime import datetime, timezone, timedelta
import json
import mimetypes
import os
import re
import sys

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8080
ROOT = os.path.dirname(os.path.abspath(__file__))
LOG_FILE = os.path.join(ROOT, "restock_log.txt")
MAX_LOG_BYTES = 10 * 1024 * 1024  # 10 MB auto-summary threshold

mimetypes.add_type("application/manifest+json", ".webmanifest")
mimetypes.add_type("application/javascript", ".js")

ALLOWED_SCHEMES = ("http", "https")
WIB = timezone(timedelta(hours=7))


def _num(pattern, text):
    m = re.search(pattern, text)
    return float(m.group(1)) if m else None


def compact_log_file():
    """Ringkas seluruh log lama menjadi blok [SUMMARY] per item lalu hapus log lama."""
    if not os.path.exists(LOG_FILE):
        return 0
    stats = {}

    def ensure(item):
        return stats.setdefault(item, {
            "count": 0,
            "peak_sum": 0.0, "peak_n": 0,
            "half_sum": 0.0, "half_n": 0,
            "sell_sum": 0.0, "sell_n": 0,
        })

    with open(LOG_FILE, "r", encoding="utf-8", errors="replace") as f:
        for raw in f:
            line = raw.strip()
            if not line:
                continue
            if line.startswith("[SUMMARY]"):
                # Format: [SUMMARY] item | count=X | avg_peak=Y | avg_half=Zm | avg_sell=Wm
                parts = [p.strip() for p in line.replace("[SUMMARY]", "", 1).split("|")]
                if not parts:
                    continue
                item = parts[0].lower()
                st = ensure(item)
                cnt = int(_num(r"count=(\d+)", line) or 0)
                pn = int(_num(r"pn=(\d+)", line) or cnt)
                hn = int(_num(r"hn=(\d+)", line) or cnt)
                sn = int(_num(r"sn=(\d+)", line) or cnt)
                pk = _num(r"avg_peak=([\d.]+)", line)
                hf = _num(r"avg_half=([\d.]+)m", line)
                sl = _num(r"avg_sell=([\d.]+)m", line)
                st["count"] += cnt
                if pk and pn:
                    st["peak_sum"] += pk * pn
                    st["peak_n"] += pn
                if hf and hn:
                    st["half_sum"] += hf * hn
                    st["half_n"] += hn
                if sl and sn:
                    st["sell_sum"] += sl * sn
                    st["sell_n"] += sn
                continue

            parts = [p.strip() for p in line.split("|")]
            if len(parts) < 4:
                continue
            item = parts[2].lower()
            ev = parts[3].upper()
            st = ensure(item)
            if ev == "RESTOCK":
                st["count"] += 1
                pk = _num(r"peak=(\d+)", line) or _num(r"qty=(\d+)", line)
                if pk:
                    st["peak_sum"] += pk
                    st["peak_n"] += 1
            elif ev == "HALF_50%":
                el = _num(r"elapsed=([\d.]+)m", line)
                if el and 1 <= el <= 900:
                    st["half_sum"] += el
                    st["half_n"] += 1
            elif ev == "SOLD_OUT":
                sd = _num(r"sell_dur=([\d.]+)m", line)
                if sd and 1 <= sd <= 900:
                    st["sell_sum"] += sd
                    st["sell_n"] += 1

    now_str = datetime.now(WIB).strftime("%Y-%m-%d %H:%M:%S WIB")
    out_lines = [f"# Auto-summary dibuat pada {now_str} (log lama >10 MB diringkas & dihapus)"]
    for item in sorted(stats):
        st = stats[item]
        cnt = max(st["count"], st["peak_n"], 1)
        avg_pk = round(st["peak_sum"] / st["peak_n"], 1) if st["peak_n"] else 0
        avg_hf = round(st["half_sum"] / st["half_n"], 1) if st["half_n"] else 0
        avg_sl = round(st["sell_sum"] / st["sell_n"], 1) if st["sell_n"] else 0
        out_lines.append(
            f"[SUMMARY] {item} | count={cnt} | avg_peak={avg_pk} | pn={st['peak_n']} | avg_half={avg_hf}m | hn={st['half_n']} | avg_sell={avg_sl}m | sn={st['sell_n']}"
        )

    with open(LOG_FILE, "w", encoding="utf-8") as f:
        f.write("\n".join(out_lines) + "\n")
    return os.path.getsize(LOG_FILE)


class TornTrackerHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def _local(self):
        """Tolak permintaan /api dari website lain atau host selain localhost."""
        ok = (f"localhost:{PORT}", f"127.0.0.1:{PORT}")
        origin = self.headers.get("Origin")
        if self.headers.get("Host") in ok and (not origin or urlparse(origin).netloc in ok):
            return True
        self._send_json(403, {"error": "Forbidden"})
        return False

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path.startswith("/api/") and not self._local():
            return
        if parsed.path == "/api/health":
            self._send_json(200, {"ok": True, "proxy": True, "log_file": os.path.basename(LOG_FILE), "max_mb": 10})
            return

        if parsed.path == "/api/logs":
            if os.path.exists(LOG_FILE):
                size = os.path.getsize(LOG_FILE)
                summaries = []
                tail = []
                with open(LOG_FILE, "r", encoding="utf-8", errors="replace") as f:
                    for raw in f:
                        ln = raw.rstrip("\r\n")
                        if not ln:
                            continue
                        if ln.startswith("[SUMMARY]") or ln.startswith("# Auto-summary"):
                            summaries.append(ln)
                        else:
                            tail.append(ln)
                tail = tail[-400:]
                txt = "\n".join(summaries + tail)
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
            if t_parsed.scheme not in ALLOWED_SCHEMES or t_parsed.hostname not in ("yata.yt", "api.prombot.co.uk"):
                self._send_json(400, {"error": "URL tidak valid."})
                return

            try:
                req = Request(
                    target,
                    headers={
                        "User-Agent": "TornTrackerLocalhost/1.2",
                        "Accept": "application/json, text/plain, */*",
                    },
                )
                with urlopen(req, timeout=15) as resp:
                    body = resp.read()
                    ctype = resp.headers.get("Content-Type", "application/json; charset=utf-8")
                    self.send_response(resp.status)
                    self.send_header("Content-Type", ctype)
                    self.end_headers()
                    self.wfile.write(body)
            except HTTPError as err:
                body = err.read()
                self.send_response(err.code)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.end_headers()
                self.wfile.write(body or json.dumps({"error": f"HTTP {err.code}"}).encode())
            except URLError as err:
                self._send_json(502, {"error": f"Gagal menghubungi target: {err.reason}"})
            except Exception as err:
                self._send_json(500, {"error": str(err)})
            return

        super().do_GET()

    def do_POST(self):
        if not self._local():
            return
        parsed = urlparse(self.path)
        if parsed.path == "/api/logs":
            length = int(self.headers.get("Content-Length", "0") or "0")
            raw = self.rfile.read(min(length, 2 * 1024 * 1024))
            try:
                payload = json.loads(raw.decode("utf-8"))
                lines = payload.get("lines") or []
                mode = payload.get("mode", "append")
                compacted = False
                if mode == "replace":
                    with open(LOG_FILE, "w", encoding="utf-8") as f:
                        f.write("\n".join(lines) + ("\n" if lines else ""))
                else:
                    if os.path.exists(LOG_FILE) and os.path.getsize(LOG_FILE) >= MAX_LOG_BYTES:
                        compact_log_file()
                        compacted = True
                    with open(LOG_FILE, "a", encoding="utf-8") as f:
                        if lines:
                            f.write("\n".join(lines) + "\n")
                    if os.path.exists(LOG_FILE) and os.path.getsize(LOG_FILE) >= MAX_LOG_BYTES:
                        compact_log_file()
                        compacted = True
                size = os.path.getsize(LOG_FILE) if os.path.exists(LOG_FILE) else 0
                self._send_json(200, {"ok": True, "bytes": size, "compacted": compacted})
            except Exception as err:
                self._send_json(400, {"error": str(err)})
            return
        self._send_json(404, {"error": "Not found"})

    def do_DELETE(self):
        if not self._local():
            return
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
        self.end_headers()
        self.wfile.write(data)


if __name__ == "__main__":
    server = ThreadingHTTPServer(("127.0.0.1", PORT), TornTrackerHandler)
    print(f"Torn Tracker berjalan di http://localhost:{PORT}")
    print(f"Log restock otomatis disimpan di: {LOG_FILE} (auto-summary setiap 10 MB)")
    print("Tekan Ctrl+C untuk berhenti.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nServer dihentikan.")
        server.server_close()

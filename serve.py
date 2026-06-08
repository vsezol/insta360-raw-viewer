#!/usr/bin/env python3
"""Tiny static dev server that disables caching.

`python3 -m http.server` lets the browser heuristically cache the ES modules,
which serves stale code after you edit a file. This server sends
`Cache-Control: no-store` so every reload fetches the current files.

    python3 serve.py [port]   # default port 8000

Then open http://localhost:8000
"""

import sys
import http.server
import socketserver

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8000


class NoCacheHandler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        super().end_headers()


if __name__ == "__main__":
    socketserver.TCPServer.allow_reuse_address = True
    with socketserver.TCPServer(("127.0.0.1", PORT), NoCacheHandler) as httpd:
        print(f"Serving (no-cache) on http://localhost:{PORT} — Ctrl+C to stop")
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass

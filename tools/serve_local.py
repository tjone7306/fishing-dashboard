#!/usr/bin/env python3
"""Static server for local demos of paid/ (repo root as web root) that stops by itself.
  python3 tools/serve_local.py [--port 8765] [--seconds 600]
Then open http://localhost:8765/paid/3d.html  (local demo mode: no Worker, no pass check)."""
import argparse, functools, http.server, os, threading

ap = argparse.ArgumentParser()
ap.add_argument("--port", type=int, default=8765)
ap.add_argument("--seconds", type=int, default=600)
a = ap.parse_args()
root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
H = functools.partial(http.server.SimpleHTTPRequestHandler, directory=root)
H.func.extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map,
                         ".js": "text/javascript", ".mjs": "text/javascript", ".webp": "image/webp"}
srv = http.server.ThreadingHTTPServer(("127.0.0.1", a.port), H)
threading.Timer(a.seconds, srv.shutdown).start()
print(f"serving {root} on http://127.0.0.1:{a.port}/ for {a.seconds}s", flush=True)
srv.serve_forever()

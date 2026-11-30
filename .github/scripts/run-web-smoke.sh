#!/usr/bin/env bash
set -euo pipefail

port=$1
document=$2
log=$3
test_script=$4
export RUSTWARP_URL="http://127.0.0.1:$port/"

python3 -u - "$port" > "$log" 2>&1 <<'PY' &
import http.server
import os
import sys
from functools import partial
from pathlib import Path

spa_fallback = os.environ.get('SMOKE_SPA_FALLBACK') == '1'

class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, '.wasm': 'application/wasm'}

    def send_head(self):
        # Mirror the Cloudflare Pages shell fallback for project page wildcard routes.
        if spa_fallback and not Path(self.translate_path(self.path)).exists():
            self.path = '/index.html'
        return super().send_head()

    def end_headers(self):
        self.send_header('Document-Isolation-Policy', 'isolate-and-credentialless')
        super().end_headers()

with http.server.ThreadingHTTPServer(('127.0.0.1', int(sys.argv[1])),
                                    partial(Handler, directory='web/dist')) as server:
    server.serve_forever()
PY
server_pid=$!

cleanup() {
    local status=$?
    if (( status != 0 )) && ! kill -0 "$server_pid" 2>/dev/null; then
        echo "::error::Smoke server exited on port $port"
        cat "$log"
    fi
    kill "$server_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
}
trap cleanup EXIT

deadline=$((SECONDS + 30))
url="$RUSTWARP_URL$document"
code=000
while (( SECONDS < deadline )); do
    kill -0 "$server_pid" 2>/dev/null || exit 1
    if code=$(curl --noproxy '*' --silent --output /dev/null --write-out '%{http_code}' --max-time 1 "$url") &&
        [[ $code == 200 ]]; then
        kill -0 "$server_pid" 2>/dev/null || exit 1
        echo "Smoke server ready (HTTP 200 from $url)"
        node "$test_script"
        kill -0 "$server_pid" 2>/dev/null || exit 1
        exit 0
    fi
    sleep 0.25
done

echo "::error::Timed out waiting for HTTP 200 from $url (last status $code)"
if kill -0 "$server_pid" 2>/dev/null; then
    cat "$log"
fi
exit 1

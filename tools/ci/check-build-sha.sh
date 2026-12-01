#!/bin/sh
# Proves that a `web/dist` tree was built from the commit the job reports on.
#
#   sh tools/ci/check-build-sha.sh "$GITHUB_SHA" [web/dist]
#
# Why: a pixel gate measures whatever wasm is in `web/dist`. If a restored build cache (or a
# downloaded artifact) hands the job a `web/dist` from a different commit, the numbers belong to
# code nobody is reviewing, and the gate can pass or fail on it. Two independent facts are checked:
#
#   1. `web/dist/build-sha.txt` — written by `web/build.sh` from `RUSTWARP_BUILD_SHA` (default
#      `git rev-parse HEAD`) — equals the expected commit.
#   2. `web/dist/rw_app_bg*.wasm` contains the expected commit. `web/build.sh` exports
#      `RUSTWARP_BUILD_SHA`, `rw-app` bakes it into `BUILD_SHA`, and the `build_sha()` export keeps
#      the string in the wasm's data section. The value can only be there if rw-app was actually
#      recompiled with it, which cargo can only skip when its sources did not change.
#
# Exits non-zero with a `::error::` annotation on mismatch, so the step fails before measuring.
set -eu

expected=${1:?usage: tools/ci/check-build-sha.sh <expected-sha> [build-dir]}
dir=${2:-web/dist}

fail() {
    echo "::error::$*" >&2
    exit 1
}

[ -n "$expected" ] || fail "empty expected SHA"

stamp_file="$dir/build-sha.txt"
[ -f "$stamp_file" ] || fail "missing $stamp_file: $dir was not produced by web/build.sh"
stamp=$(tr -d '[:space:]' < "$stamp_file")
[ "$stamp" = "$expected" ] || fail "$stamp_file says '$stamp' but this run builds '$expected': stale build"

wasm=
for candidate in "$dir"/rw_app_bg*.wasm; do
    [ -f "$candidate" ] || continue
    if grep -aqF -- "$expected" "$candidate"; then
        wasm=$candidate
        break
    fi
done
[ -n "$wasm" ] || fail "no wasm in $dir embeds '$expected': the served build is from another commit"

echo "build-sha guard: $wasm and $stamp_file report $expected"

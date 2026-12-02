#!/usr/bin/env bash
# rindr-render.sh – a render computer for RINDR on Linux (the counterpart of clients/windows/RINDR-Render.exe), by the
# pairing link it gets:
#   …?engine#pair=<code>         the engine of a remote 3D window (docs/render-split.md) – from a UI page (?remote)
#   …?render-client#pair=<code>  a render client of distributed rendering (docs/distributed.md) – from the master's
#                                 settings ("Distributed Rendering" > "Pair computer …"), renders buckets
# Opens the link in a Chromium-based browser as its own app window – own profile per kind, the high-performance GPU, WebGPU
# over Vulkan, no throttling when the window is covered or in the background (else it stops drawing: no video, no
# buckets). The page shows the answer code. Ctrl+C or closing the window ends it.
#   rindr-render.sh [<pairing link>] [--base <address>] [--gpus] [--print]
# --base: load the page from this address instead of the link's (the pages talk over WebRTC only)
# --print: show the browser command only (nothing started); RINDR_BROWSER: the browser to use
set -euo pipefail

gpus() {
    echo "GPUs of this computer:"
    if command -v lspci >/dev/null 2>&1; then lspci | grep -Ei 'vga|3d controller|display' | sed 's/^/  /' || true
    else echo "  (lspci not installed)"; fi
    echo
}

link="" base="" print=0
while [ $# -gt 0 ]; do
    case "$1" in
        --gpus) gpus; exit 0 ;;
        --base) base="${2:-}"; shift 2 ;;
        --print) print=1; shift ;;
        *) link="$1"; shift ;;
    esac
done
[ "$print" = 1 ] || gpus

if [ -z "$link" ]; then
    echo "Paste the pairing link from RINDR and press Enter:"
    echo "  - remote 3D window: \"Connect to the render computer\" on the interface (?remote)"
    echo "  - distributed rendering: Settings > Distributed Rendering > \"Pair computer\""
    read -r -p "> " link
fi
link="$(printf '%s' "$link" | tr -d '[:space:]')"

# which page: the engine of a remote 3D window or a render client (buckets)
case "$link" in
    *render-client*) kind=client page='?render-client' ;;
    *engine*) kind=engine page='?engine' ;;
    *) kind='' ;;
esac
if [ -z "$kind" ] || [[ "$link" != *'#pair='* ]]; then
    echo "This is not a pairing link (it contains ?engine or ?render-client and #pair=)." >&2
    exit 1
fi
if [ -n "$base" ]; then
    # the same pairing code on the page of another address
    [[ "$base" == *'?'* ]] || base="$base$page"
    link="$base#pair=${link#*#pair=}"
fi
if [ "$kind" = client ]; then echo "Render client for distributed rendering (buckets)."; else echo "Engine of a remote 3D window."; fi

browser="${RINDR_BROWSER:-}"
if [ -z "$browser" ]; then
    for b in google-chrome google-chrome-stable chromium chromium-browser microsoft-edge microsoft-edge-stable; do
        if command -v "$b" >/dev/null 2>&1; then browser="$b"; break; fi
    done
fi
if [ -z "$browser" ]; then
    echo "No Chromium-based browser found (install one, or set RINDR_BROWSER)." >&2
    exit 1
fi

# own profile per kind: an engine and a render client may run on this computer at the same time (separate processes –
# next to an engine page in the same browser a render client got no GPU work done)
profile="${XDG_DATA_HOME:-$HOME/.local/share}/rindr-render/$kind"
args=(--user-data-dir="$profile" --app="$link"
      --enable-unsafe-webgpu --enable-features=Vulkan --ignore-gpu-blocklist
      --force_high_performance_gpu --use-webgpu-power-preference=default-high-performance
      --disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-background-timer-throttling
      --no-first-run --no-default-browser-check --window-size=1600,900)
if [ "$print" = 1 ]; then printf '%q ' "$browser" "${args[@]}"; echo; exit 0; fi
mkdir -p "$profile"
if [ "$kind" = client ]; then where="in the master's settings (\"Connect\")"; else where="in the interface"; fi
echo "Render window opens ($browser). Enter the answer code it shows $where. Ctrl+C or closing the window stops it."
exec "$browser" "${args[@]}"

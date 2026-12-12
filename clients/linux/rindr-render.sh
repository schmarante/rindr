#!/usr/bin/env bash
# rindr-render.sh – starts rindr-render.py (RINDR on a Linux render computer, the counterpart of RINDR-Render.exe): a
# double click in the file manager opens RINDR in a window; options and pairing links as for rindr-render.py
# (rindr-render.sh --help). Needs Python 3 and a Chromium-based browser.
here="$(dirname "$(readlink -f "$0")")"
if ! command -v python3 >/dev/null 2>&1; then
    msg="RINDR render computer: Python 3 is missing (install the package python3)."
    echo "$msg" >&2
    if [ ! -t 1 ]; then
        if command -v kdialog >/dev/null 2>&1; then kdialog --title RINDR --error "$msg"
        elif command -v zenity >/dev/null 2>&1; then zenity --error --title=RINDR --text="$msg"
        elif command -v notify-send >/dev/null 2>&1; then notify-send RINDR "$msg"; fi
    fi
    exit 1
fi
exec python3 "$here/rindr-render.py" "$@"

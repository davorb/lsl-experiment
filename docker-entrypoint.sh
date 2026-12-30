#!/bin/sh
set -e
# The original game files are never baked into the image: mount your LSL1 install at /app/game-data.
# Only extract raw AGI resources if words.bin is missing (fast --raw-only mode).
if [ ! -f /app/content/agi/words.bin ]; then
  if find /app/game-data -maxdepth 1 \( -type f -o -type l \) -iname 'vol.0' 2>/dev/null | grep -q .; then
    node --import tsx /app/tools/src/extract.ts --raw-only
  else
    echo "WARNING: no game files in /app/game-data (mount your LSL1 install there); falling back to the placeholder engine." >&2
  fi
fi
exec "$@"

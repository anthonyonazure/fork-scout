#!/bin/sh
# Rebuilds the icon PNGs and the side-by-side preview from the three SVG designs.
# Needs rsvg-convert (librsvg) and ImageMagick's magick. Run from anywhere: sh assets/icons/build.sh
# The extension uses the design named in CHOSEN; change it and re-run to switch.
set -eu
CHOSEN=3
here=$(cd "$(dirname "$0")" && pwd)
ext="$here/../../extension/icons"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

for d in 1 2 3; do
  mkdir -p "$here/design-$d"
  for s in 16 32 48 128; do
    rsvg-convert -w "$s" -h "$s" "$here/design-$d.svg" -o "$here/design-$d/icon-$s.png"
  done
  # The 16 pixel version blown up with hard edges, to judge it pixel by pixel.
  magick "$here/design-$d/icon-16.png" -filter point -resize 400% "$work/zoom-$d.png"
done

mkdir -p "$ext"
for s in 16 32 48 128; do cp "$here/design-$CHOSEN/icon-$s.png" "$ext/icon-$s.png"; done

python3 -I - "$here" "$work" "$CHOSEN" <<'PY'
import base64, sys
here, work, chosen = sys.argv[1], sys.argv[2], int(sys.argv[3])
names = {1: "Design 1: lens over a fork", 2: "Design 2: shielded fork", 3: "Design 3: fork radar"}
def img(path, x, y, w, h):
    data = base64.b64encode(open(path, "rb").read()).decode()
    return f'<image x="{x}" y="{y}" width="{w}" height="{h}" href="data:image/png;base64,{data}"/>'
W, rowh = 1200, 300
out = [f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{rowh * 3 + 90}" font-family="Helvetica, Arial, sans-serif">',
       f'<rect width="{W}" height="{rowh * 3 + 90}" fill="#ffffff"/>',
       '<text x="30" y="50" font-size="28" font-weight="bold" fill="#0f172a">fork-scout icon designs</text>',
       '<text x="30" y="76" font-size="15" fill="#475569">True sizes 128, 48, 32 and 16 pixels on a light and a dark toolbar, then the 16 pixel icon magnified four times.</text>']
for i, d in enumerate((1, 2, 3)):
    top = 90 + i * rowh
    out.append(f'<text x="30" y="{top + 34}" font-size="20" font-weight="bold" fill="#0f172a">{names[d]}{" (in the extension now)" if d == chosen else ""}</text>')
    for j, (bg, label) in enumerate((("#f1f5f9", "light"), ("#202124", "dark"))):
        x0 = 30 + j * 520
        out.append(f'<rect x="{x0}" y="{top + 50}" width="500" height="220" rx="14" fill="{bg}"/>')
        x = x0 + 24
        for s in (128, 48, 32, 16):
            out.append(img(f"{here}/design-{d}/icon-{s}.png", x, top + 50 + (220 - s) // 2, s, s))
            out.append(f'<text x="{x + s / 2}" y="{top + 258}" font-size="12" text-anchor="middle" fill="{"#64748b" if label == "light" else "#9aa0a6"}">{s}px</text>')
            x += s + 34
        out.append(img(f"{work}/zoom-{d}.png", x0 + 500 - 24 - 64, top + 50 + 78, 64, 64))
        out.append(f'<text x="{x0 + 500 - 24 - 32}" y="{top + 258}" font-size="12" text-anchor="middle" fill="{"#64748b" if label == "light" else "#9aa0a6"}">16px x4</text>')
    out.append(f'<text x="1080" y="{top + 34}" font-size="13" fill="#64748b" text-anchor="end">assets/icons/design-{d}.svg</text>')
out.append('</svg>')
open(f"{work}/preview.svg", "w").write("\n".join(out))
PY
rsvg-convert "$work/preview.svg" -o "$here/preview.png"
echo "Wrote $here/preview.png and copied design $CHOSEN into $ext"

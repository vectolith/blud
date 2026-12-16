#!/usr/bin/env python3
"""Regenerate the app icon, Android adaptive foreground and splash from the
branding master (assets/branding/mascot.svg).

Icon:     1024 full-bleed #0033CC, white body, blue eyes (the on-blue variant).
Adaptive: 1024 transparent foreground, white body, blue eyes, scaled so the body
          sits inside the 66% safe circle of the 108dp adaptive canvas.
Splash:   1024 transparent, blue body, white eyes, centred; the #0B0D12 ground
          is the splash backgroundColor in app.json.

Needs rsvg-convert (librsvg). Run from the repository root:
    python3 apps/blud-mobile/scripts/generate-assets.py
"""
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
MASTER = ROOT / "assets" / "branding" / "mascot.svg"
OUT = ROOT / "apps" / "blud-mobile" / "assets"

BLUE = "#0033CC"
WHITE = "#FFFFFF"


def parts():
    svg = MASTER.read_text()
    path = re.search(r"<path[^>]*/>", svg).group(0)
    circles = re.findall(r"<circle[^>]*/>", svg)
    assert len(circles) == 2
    return path, circles


def recolour(path, circles, body, eyes):
    path = re.sub(r'fill="[^"]*"', 'fill="' + body + '"', path)
    circles = [re.sub(r'fill="[^"]*"', 'fill="' + eyes + '"', c) for c in circles]
    return path, circles


def render(name, inner, width=1024):
    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" '
        f'width="{width}" height="{width}">{inner}</svg>'
    )
    tmp = OUT / (".tmp-" + name + ".svg")
    tmp.write_text(svg)
    subprocess.run(["rsvg-convert", "-w", str(width), "-h", str(width), str(tmp), "-o", str(OUT / name)], check=True)
    tmp.unlink()


def main():
    path, circles = parts()

    # Icon: full-bleed brand blue, white body, blue eyes.
    p, c = recolour(path, circles, WHITE, BLUE)
    render("icon.png", f'<rect width="512" height="512" fill="{BLUE}"/>' + p + "".join(c))

    # Adaptive foreground: same colours, transparent, body height 60% of the
    # canvas (the safe circle is 66/108 = 61% across), centred on (256, 256).
    # Master body bounds: x 139-373, y 110-477 -> centre (256, 293.5), h 367.
    scale = (0.60 * 512) / 367.0
    transform = f'translate(256 256) scale({scale:.4f}) translate(-256 -293.5)'
    p, c = recolour(path, circles, WHITE, BLUE)
    render("adaptive-icon.png", f'<g transform="{transform}">' + p + "".join(c) + "</g>")

    # Splash: blue body, white eyes, transparent, centred at master scale.
    # The master body centre is (256, 293.5); shift it to the canvas centre.
    p, c = recolour(path, circles, BLUE, WHITE)
    render("splash.png", '<g transform="translate(0 -37.5)">' + p + "".join(c) + "</g>")

    for name in ("icon.png", "adaptive-icon.png", "splash.png"):
        print(name, (OUT / name).stat().st_size)


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""Derive the mobile app images from the two branding masters.

Masters (never redrawn, never recoloured):

    assets/branding/app-icon.png   the peeking tile: app icon and link preview
    assets/branding/mascot.png     the full mascot tile

Outputs, all plain Lanczos resizes of a master:

    icon.png           1024  peek tile, flattened onto the tile's own white
                             (the iOS icon slot cannot carry alpha)
    adaptive-icon.png  1024  peek tile centred inside the 66% Android safe circle,
                             canvas filled with the tile's own edge colour
    splash.png         1024  full mascot tile on the dark splash ground
    mascot.png          512  full mascot tile, used on the sign-in and home screens

Needs Pillow. Run from the repository root:
    python3 apps/blud-mobile/scripts/generate-assets.py
"""
import math
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parents[3]
BRANDING = ROOT / "assets" / "branding"
OUT = ROOT / "apps" / "blud-mobile" / "assets"

APP_ICON = BRANDING / "app-icon.png"
MASCOT = BRANDING / "mascot.png"

SPLASH_GROUND = (0x0B, 0x0B, 0x0C)
SAFE_CIRCLE = 0.66


def rgb(image: Image.Image, size: int) -> Image.Image:
    return image.resize((size, size), Image.LANCZOS)


def flatten(image: Image.Image, colour: tuple[int, int, int]) -> Image.Image:
    ground = Image.new("RGBA", image.size, colour + (255,))
    ground.alpha_composite(image)
    return ground.convert("RGB")


def tile_edge_colour(image: Image.Image) -> tuple[int, int, int]:
    """The tile's own surface just inside its edge: median of the opaque edge band."""
    width, height = image.size
    pixels = image.load()
    samples = []
    for x in range(width // 5, width - width // 5, 4):
        for y in list(range(10, 18)) + list(range(height - 18, height - 10)):
            r, g, b, a = pixels[x, y]
            if a == 255:
                samples.append((r, g, b))
    for y in range(height // 5, height - height // 5, 4):
        for x in list(range(10, 18)) + list(range(width - 18, width - 10)):
            r, g, b, a = pixels[x, y]
            if a == 255:
                samples.append((r, g, b))
    middle = len(samples) // 2
    return tuple(sorted(pixel[i] for pixel in samples)[middle] for i in range(3))


def visible_radius(alpha: Image.Image) -> tuple[float, float, float]:
    """Largest distance from the tile centre to any visible pixel of the tile."""
    box = alpha.point(lambda v: 255 if v > 8 else 0).getbbox()
    assert box is not None
    cx, cy = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
    pixels = alpha.load()
    largest = 0.0
    for y in range(box[1], box[3], 3):
        for x in range(box[0], box[2], 3):
            if pixels[x, y] > 8:
                largest = max(largest, math.hypot(x - cx, y - cy))
    return largest, cx, cy


def main() -> None:
    peek = Image.open(APP_ICON).convert("RGBA")
    full = Image.open(MASCOT).convert("RGBA")
    OUT.mkdir(parents=True, exist_ok=True)

    edge = tile_edge_colour(peek)

    # icon: flattened onto the tile's own white for the iOS icon slot.
    flatten(rgb(peek, 1024), edge).save(OUT / "icon.png", optimize=True)

    # adaptive foreground: tile centred, nothing opaque outside the safe circle.
    radius, cx, cy = visible_radius(peek.getchannel("A"))
    canvas_size = 1024
    scale = (SAFE_CIRCLE / 2 * canvas_size) / radius
    side = round(peek.width * scale)
    canvas = Image.new("RGBA", (canvas_size, canvas_size), edge + (255,))
    canvas.alpha_composite(
        peek.resize((side, side), Image.LANCZOS),
        (round(canvas_size / 2 - cx * scale), round(canvas_size / 2 - cy * scale)),
    )
    canvas.convert("RGB").save(OUT / "adaptive-icon.png", optimize=True)

    # splash: the full mascot tile on the dark ground app.json sets for the splash.
    flatten(rgb(full, 1024), SPLASH_GROUND).save(OUT / "splash.png", optimize=True)

    # in-app mascot
    rgb(full, 512).save(OUT / "mascot.png", optimize=True)

    for name in ("icon.png", "adaptive-icon.png", "splash.png", "mascot.png"):
        print(name, (OUT / name).stat().st_size)


if __name__ == "__main__":
    main()

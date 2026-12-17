#!/usr/bin/env python3
"""Derive the tile-free in-app mascot and blink frames.

The branding masters keep the white rounded tile as part of the mark (app icon,
link preview, splash). In the app itself the mascot sits bare on the chat
background, so the tile is cut away and the blob's own white glow rim is kept:
a transparent cutout with the original pixels inside the blob and a soft white
glow around its silhouette.

Outputs (derived from console/mascot.png and console/mascot-blink/*.png):

    console/mascot-blob.png                       512  transparent bare mascot
    apps/blud-mobile/assets/mascot-blob.png       512
    console/mascot-blink/frame-N.png              128  transparent blink frames
    apps/blud-mobile/assets/mascot-blink/frame-N.png

Needs Pillow, numpy and scipy.
"""
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter
from scipy import ndimage

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "console" / "mascot.png"
SRC_FRAMES = ROOT / "console" / "mascot-blink"
OUT_CONSOLE = ROOT / "console"
OUT_MOBILE = ROOT / "apps" / "blud-mobile" / "assets"


def cutout(image: Image.Image) -> Image.Image:
    """Blob without the tile: original blob pixels, soft white glow rim, transparent outside."""
    size = image.width
    k = size / 512.0
    arr = np.asarray(image.convert("RGBA")).astype(np.float64)
    rgb = arr[..., :3]
    a = arr[..., 3] / 255.0
    lum = 0.299 * rgb[..., 0] + 0.587 * rgb[..., 1] + 0.114 * rgb[..., 2]

    dark = (a > 0.5) & (lum < 200)
    lab, _ = ndimage.label(dark)
    cy, cx = size // 2, size // 2
    main = lab[cy, cx]
    if main == 0:
        main = lab[int(size * 0.5), int(size * 0.5)]
    blob = ndimage.binary_fill_holes(lab == main)

    sil = np.asarray(
        Image.fromarray((blob * 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(max(0.6, 1.2 * k)))
    ).astype(np.float64) / 255.0

    near = ndimage.binary_dilation(blob, iterations=max(1, round(4 * k)))
    soft = np.clip((236.0 - lum) / (236.0 - 140.0), 0.0, 1.0)
    b_alpha = soft * sil * near.astype(np.float64)
    inside = ndimage.binary_erosion(blob, iterations=max(1, round(3 * k)))
    b_alpha = np.where(inside, 1.0, b_alpha)

    dil = ndimage.binary_dilation(blob, iterations=max(2, round(6 * k)))
    g = np.asarray(
        Image.fromarray((dil * 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(max(0.6, 3.2 * k)))
    ).astype(np.float64) / 255.0
    g = np.clip(g * 1.05, 0, 1)

    out_a = b_alpha + g * (1.0 - b_alpha)
    premul = rgb * b_alpha[..., None] + 255.0 * (g * (1.0 - b_alpha))[..., None]
    out_rgb = np.where(out_a[..., None] > 1e-6, premul / np.maximum(out_a[..., None], 1e-6), 0)
    out = np.dstack([np.clip(out_rgb, 0, 255), np.clip(out_a * 255.0, 0, 255)]).astype(np.uint8)
    return Image.fromarray(out, "RGBA")


def trim_square(image: Image.Image, box: tuple[int, int, int, int], out_size: int) -> Image.Image:
    """Crop to the fixed square box and resize to out_size."""
    return image.crop(box).resize((out_size, out_size), Image.LANCZOS)


def square_box(image: Image.Image, pad: int) -> tuple[int, int, int, int]:
    box = image.getchannel("A").point(lambda v: 255 if v > 4 else 0).getbbox()
    assert box is not None
    cx, cy = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
    half = max(box[2] - box[0], box[3] - box[1]) / 2 + pad
    x0, y0 = round(cx - half), round(cy - half)
    x1, y1 = round(cx + half), round(cy + half)
    return x0, y0, x1, y1


def main() -> None:
    full = Image.open(SRC).convert("RGBA")
    blob = cutout(full)
    box = square_box(blob, pad=8)
    tile_free = trim_square(blob, box, 512)
    for out in (OUT_CONSOLE, OUT_MOBILE):
        tile_free.save(out / "mascot-blob.png", optimize=True)

    frames = sorted(SRC_FRAMES.glob("frame-*.png"))
    first = cutout(Image.open(frames[0]).convert("RGBA"))
    fbox = square_box(first, pad=4)
    for frame in frames:
        cut = cutout(Image.open(frame).convert("RGBA"))
        trimmed = trim_square(cut, fbox, 128)
        for out in (OUT_CONSOLE, OUT_MOBILE):
            trimmed.save(out / "mascot-blink" / frame.name, optimize=True)

    for path in (OUT_CONSOLE / "mascot-blob.png", OUT_CONSOLE / "mascot-blink" / "frame-0.png"):
        print(path.relative_to(ROOT), path.stat().st_size)


if __name__ == "__main__":
    main()

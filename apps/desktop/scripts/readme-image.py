#!/usr/bin/env python3
"""Render the README's header images into assets/readme. Needs Pillow.

Run from apps/desktop: python3 scripts/readme-image.py
"""

import subprocess
import tempfile
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw, ImageFilter

OUT = Path(__file__).resolve().parents[3] / "assets" / "readme"
SIZE = "1506x820"
# Pixels of the 2x render.
RADIUS, MARGIN, DROP = 28, 56, 16


def rounded(size, box, radius, **kwargs):
    # Drawn large and scaled down, because Pillow does not antialias shapes.
    big = Image.new("L", (size[0] * 4, size[1] * 4), 0)
    ImageDraw.Draw(big).rounded_rectangle([v * 4 for v in box], radius * 4, **kwargs)
    return big.resize(size, Image.LANCZOS)


def frame(shot, line, shadow):
    w, h = shot.size
    mask = rounded((w, h), (0, 0, w - 0.25, h - 0.25), RADIUS, fill=255)
    edge = rounded((w, h), (0, 0, w - 0.25, h - 0.25), RADIUS, outline=255, width=8)
    shot.paste(Image.new("RGB", (w, h), line), mask=edge)
    size = (w + MARGIN * 2, h + MARGIN * 2)
    shade = Image.new("L", size, 0)
    shade.paste(mask, (MARGIN, MARGIN + DROP))
    shade = shade.filter(ImageFilter.GaussianBlur(MARGIN / 3))
    out = Image.new("RGBA", size, (0, 0, 0, 0))
    out.putalpha(ImageChops.multiply(shade, Image.new("L", size, shadow)))
    window = shot.convert("RGBA")
    window.putalpha(mask)
    out.alpha_composite(window, (MARGIN, MARGIN))
    return out


with tempfile.TemporaryDirectory() as tmp:
    for scene, name, line, shadow in [("readme", "app-dark", "#3a3a38", 150), ("readme-light", "app-light", "#cfcdc8", 70)]:
        shot = f"{tmp}/{name}.png"
        subprocess.run(["cargo", "run", "-p", "bento-app", "--", "--snap", shot, "--scene", scene, "--size", SIZE], check=True)
        image = frame(Image.open(shot).convert("RGB"), line, shadow)
        width = 2000
        image = image.resize((width, round(image.height * width / image.width)), Image.LANCZOS)
        image.save(OUT / f"{name}.png", optimize=True)

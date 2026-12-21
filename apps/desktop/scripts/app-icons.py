#!/usr/bin/env python3
"""Shapes the Daybreak app icons from their square masters in assets/app-icons.

Each master becomes a macOS style icon (a rounded square on Apple's 1024 grid
with its drop shadow), written for the app to set at run time, and a small copy
for the Appearance picker. Cobalt, the default, is also assets/icon.png, which
package.sh and package-linux.sh build the bundles' icons from.

    python3 apps/desktop/scripts/app-icons.py   # needs Pillow
"""

from pathlib import Path

from PIL import Image, ImageChops, ImageDraw, ImageFilter

HERE = Path(__file__).resolve().parent.parent
MASTERS = HERE / "assets" / "app-icons"
OUT = HERE / "crates" / "bento-app" / "assets" / "app-icons"
ICONS = ["cobalt", "midnight", "porcelain", "tangerine"]
DEFAULT = "cobalt"

CANVAS, BODY, RADIUS = 1024, 824, 185
SCALE = 4


def squircle_mask() -> Image.Image:
    big = Image.new("L", (CANVAS * SCALE, CANVAS * SCALE), 0)
    o = (CANVAS - BODY) // 2 * SCALE
    ImageDraw.Draw(big).rounded_rectangle((o, o, o + BODY * SCALE - 1, o + BODY * SCALE - 1), RADIUS * SCALE, fill=255)
    return big.resize((CANVAS, CANVAS), Image.LANCZOS)


def shape(master: Image.Image, mask: Image.Image) -> Image.Image:
    o = (CANVAS - BODY) // 2
    art = Image.new("RGBA", (CANVAS, CANVAS), (0, 0, 0, 0))
    art.paste(master.convert("RGB").resize((BODY, BODY), Image.LANCZOS), (o, o))
    art.putalpha(mask)
    shadow_alpha = ImageChops.offset(mask, 0, 10).filter(ImageFilter.GaussianBlur(14)).point(lambda a: a * 0.32)
    shadow = Image.new("RGBA", (CANVAS, CANVAS), (0, 0, 0, 0))
    shadow.putalpha(shadow_alpha)
    return Image.alpha_composite(shadow, art)


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    mask = squircle_mask()
    for name in ICONS:
        icon = shape(Image.open(MASTERS / f"{name}.png"), mask)
        icon.save(OUT / f"{name}.png", optimize=True)
        icon.resize((256, 256), Image.LANCZOS).save(OUT / f"{name}-thumb.png", optimize=True)
        if name == DEFAULT:
            icon.save(HERE / "assets" / "icon.png", optimize=True)


if __name__ == "__main__":
    main()

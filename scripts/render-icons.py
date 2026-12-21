#!/usr/bin/env python3
"""Render the Device Test Log icons.

Flat full-bleed blue, with the clipboard glyph inside the maskable safe zone
(the center 80%). Drawn at the target size so the edges stay crisp.
"""
from pathlib import Path

from PIL import Image, ImageDraw

BG = (31, 111, 235)  # #1f6feb, the app's primary blue
WHITE = (255, 255, 255)
GREEN = (27, 127, 59)  # #1b7f3b, the app's ok green
LINE = (198, 208, 220)
CLIP = (232, 240, 254)


def px(size, fraction):
    return int(round(size * fraction))


def draw_icon(size):
    img = Image.new("RGB", (size, size), BG)
    d = ImageDraw.Draw(img)
    radius = max(6, px(size, 0.05))
    d.rounded_rectangle(
        [px(size, 0.30), px(size, 0.24), px(size, 0.70), px(size, 0.80)],
        radius=radius,
        fill=WHITE,
    )
    d.rounded_rectangle(
        [px(size, 0.40), px(size, 0.155), px(size, 0.60), px(size, 0.30)],
        radius=max(4, px(size, 0.035)),
        fill=CLIP,
    )
    d.rounded_rectangle(
        [px(size, 0.455), px(size, 0.19), px(size, 0.545), px(size, 0.25)],
        radius=max(3, px(size, 0.02)),
        fill=BG,
    )

    rows = (0.42, 0.55, 0.68)
    checked = (True, True, False)
    r = max(5, px(size, 0.042))
    stroke = max(2, px(size, 0.012))
    line_w = max(3, px(size, 0.018))
    for yf, on in zip(rows, checked):
        cy = px(size, yf)
        cx = px(size, 0.40)
        if on:
            d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=GREEN)
            cw = max(2, int(round(r * 0.32)))
            d.line(
                [
                    (cx - int(r * 0.45), cy + int(r * 0.05)),
                    (cx - int(r * 0.05), cy + int(r * 0.42)),
                    (cx + int(r * 0.55), cy - int(r * 0.45)),
                ],
                fill=WHITE,
                width=cw,
                joint="curve",
            )
        else:
            d.ellipse([cx - r, cy - r, cx + r, cy + r], outline=LINE, width=stroke)
        y = cy
        color = (186, 198, 214) if on else LINE
        d.line([(px(size, 0.49), y), (px(size, 0.63), y)], fill=color, width=line_w)
    return img


def main():
    out = Path(__file__).resolve().parents[1] / "icons"
    out.mkdir(parents=True, exist_ok=True)
    for name, size in (
        ("icon-192.png", 192),
        ("icon-512.png", 512),
        ("apple-touch-icon.png", 180),
    ):
        path = out / name
        draw_icon(size).save(path, "PNG", optimize=True)
        print(f"{path} {size}x{size}")


if __name__ == "__main__":
    main()

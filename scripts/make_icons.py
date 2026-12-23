"""Generate the 拾帧 extension icon set from a single vector-like design.

The motif is a play triangle rotated into a download arrow above a tray:
orange squircle + warm cream glyph. Drawn at 4x and downsampled with LANCZOS.
"""
from pathlib import Path
from PIL import Image, ImageChops, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "assets" / "icons"
OUT.mkdir(parents=True, exist_ok=True)

BASE = 512  # 4x of the 128 master
S = BASE / 128.0


def p(x, y):
    return (round(x * S), round(y * S))


def lerp(a, b, t):
    return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(len(a)))


def build_master():
    # --- Gradient squircle background ---
    top_left = (246, 126, 88)
    bottom_right = (207, 62, 34)
    grad = Image.new("RGB", (BASE, BASE))
    px = grad.load()
    for y in range(BASE):
        for x in range(BASE):
            t = min(1.0, max(0.0, (x * 0.55 + y * 0.75) / (BASE * 1.15)))
            # slight middle brightness for a warm, luminous finish
            c = lerp(top_left, bottom_right, t)
            px[x, y] = c
    # soft sun glow top-left
    glow = Image.new("RGBA", (BASE, BASE), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    gd.ellipse([(-90 * S, -120 * S), (250 * S, 160 * S)], fill=(255, 225, 190, 62))
    glow = glow.filter(ImageFilter.GaussianBlur(46 * S))
    grad = Image.alpha_composite(grad.convert("RGBA"), glow)

    mask = Image.new("L", (BASE, BASE), 0)
    md = ImageDraw.Draw(mask)
    md.rounded_rectangle([0, 0, BASE - 1, BASE - 1], radius=round(29 * S), fill=255)
    icon = Image.new("RGBA", (BASE, BASE), (0, 0, 0, 0))
    icon.paste(grad, (0, 0), mask)

    # subtle darker bottom shading for depth inside the squircle
    shade = Image.new("RGBA", (BASE, BASE), (0, 0, 0, 0))
    sd = ImageDraw.Draw(shade)
    sd.ellipse([(10 * S), (86 * S), (118 * S), (160 * S)], fill=(96, 20, 8, 48))
    shade = shade.filter(ImageFilter.GaussianBlur(24 * S))
    shade.putalpha(Image.composite(shade.getchannel("A"), Image.new("L", (BASE, BASE), 0), mask))
    icon = Image.alpha_composite(icon, shade)

    # --- Subtle inner rim highlight ---
    rim = Image.new("RGBA", (BASE, BASE), (0, 0, 0, 0))
    rd = ImageDraw.Draw(rim)
    rd.rounded_rectangle([(2.2 * S), (2.2 * S), (125.8 * S), (125.8 * S)], radius=round(27 * S), outline=(255, 244, 230, 60), width=round(1.3 * S))
    icon = Image.alpha_composite(icon, rim)

    # --- Cream play-arrow + tray glyph ---
    glyph = Image.new("RGBA", (BASE, BASE), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glyph)
    cream = (255, 248, 235, 255)
    # Softly rounded triangle: draw a polygon mask, blur and re-threshold it.
    tri_points = [(37.0, 28.8), (91.0, 28.8), (64.0, 64.0)]
    tri_mask = Image.new("L", (BASE, BASE), 0)
    ImageDraw.Draw(tri_mask).polygon([p(x, y) for x, y in tri_points], fill=255)
    tri_mask = tri_mask.filter(ImageFilter.GaussianBlur(2.6 * S)).point(lambda v: 255 if v >= 124 else 0)
    gd.bitmap((0, 0), tri_mask, fill=cream)
    # tray bar with slightly thicker center, classic download underline
    gd.rounded_rectangle([(34.8 * S), (80.8 * S), (93.2 * S), (92.4 * S)], radius=round(5.8 * S), fill=cream)
    # small end caps: makes the tray feel like a film frame / download destination
    gd.rounded_rectangle([(34.8 * S), (74.2 * S), (41.4 * S), (92.4 * S)], radius=round(3.3 * S), fill=cream)
    gd.rounded_rectangle([(86.6 * S), (74.2 * S), (93.2 * S), (92.4 * S)], radius=round(3.3 * S), fill=cream)

    # soft drop shadow under glyph
    alpha = glyph.getchannel("A").filter(ImageFilter.GaussianBlur(2.3 * S))
    shifted = ImageChops.offset(alpha, round(1.1 * S), round(2.8 * S))
    shadow = Image.new("RGBA", (BASE, BASE), (99, 23, 9, 0))
    shadow.putalpha(ImageChops.multiply(shifted, Image.new("L", (BASE, BASE), 92)))
    icon = Image.alpha_composite(icon, shadow)
    icon = Image.alpha_composite(icon, glyph)
    return icon


def main():
    master = build_master()
    master.resize((256, 256), Image.Resampling.LANCZOS).save(OUT / "icon256.png", optimize=True)
    for size in (16, 32, 48, 128):
        master.resize((size, size), Image.Resampling.LANCZOS).save(OUT / f"icon{size}.png", optimize=True)
    print("Generated:", ", ".join(f"icon{s}.png" for s in (16, 32, 48, 128)))


if __name__ == "__main__":
    main()

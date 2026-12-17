# Draws build/icon.png: python3 build/icon.py build/icon.png
# Pilot app icon: an accent squircle with a white five-bar voice wave. 1024 px, drawn at 4x and scaled down (antialias).
import sys
from PIL import Image, ImageDraw
S = 4096
img = Image.new('RGBA', (S, S), (0, 0, 0, 0))
pad, r = 400, 740
top, bot = (0xe0, 0x85, 0x66), (0xb4, 0x51, 0x2e)
grad = Image.new('RGBA', (S, S))
gd = ImageDraw.Draw(grad)
for y in range(S):
    t = max(0, min(1, (y - pad) / (S - 2 * pad)))
    gd.line([(0, y), (S, y)], fill=tuple(round(a + (b - a) * t) for a, b in zip(top, bot)) + (255,))
mask = Image.new('L', (S, S), 0)
ImageDraw.Draw(mask).rounded_rectangle([pad, pad, S - pad, S - pad], radius=r, fill=255)
img.paste(grad, (0, 0), mask)
d = ImageDraw.Draw(img)
heights = [0.26, 0.50, 0.74, 0.50, 0.26]
body = S - 2 * pad
w, gap = 236, 150
x0 = (S - (5 * w + 4 * gap)) // 2
for i, h in enumerate(heights):
    hh = body * h
    x = x0 + i * (w + gap)
    d.rounded_rectangle([x, S / 2 - hh / 2, x + w, S / 2 + hh / 2], radius=w // 2, fill=(255, 255, 255, 255))
img.resize((1024, 1024), Image.LANCZOS).save(sys.argv[1])

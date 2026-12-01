#!/usr/bin/env python3
"""Builds the watermark frames in assets/watermark/: fade_00..17.png (blur+fade in over 0.6 s at 30 fps)
and hold.png (sharp logo). The server (watermark.ts) assembles them with ffmpeg into one 6-second slot
(fade in, hold 4.8 s, reversed fade = fade out), loops it and moves it between 3 positions every 6 s.
Same feel as the "Explore nind ai" heading (blur + opacity). Needs Pillow; only run when the logo changes."""
import os
from PIL import Image, ImageFilter, ImageChops

HERE = os.path.dirname(os.path.abspath(__file__))
ASSETS = os.path.join(HERE, '..', 'assets', 'watermark')
FPS, FADE = 30, 0.7
LOGO_W, PAD, MAX_BLUR, OPACITY = 480, 36, 24.0, 0.9

logo = Image.open(os.path.join(ASSETS, 'nind_logo_white.png')).convert('RGBA')
logo = logo.resize((LOGO_W, round(logo.height * LOGO_W / logo.width)), Image.LANCZOS)
alpha = logo.getchannel('A')
W, H = LOGO_W + 2 * PAD, logo.height + 2 * PAD
W += W % 2; H += H % 2

def base_frame():
    a = Image.new('L', (W, H), 0); a.paste(alpha, (PAD, PAD))
    shadow = a.filter(ImageFilter.GaussianBlur(6)).point(lambda v: int(v * 0.35))
    img = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    img.putalpha(shadow)                                       # soft dark halo for light backgrounds
    white = Image.new('RGBA', (W, H), (255, 255, 255, 0)); white.putalpha(a)
    return Image.alpha_composite(img, white)

BASE = base_frame()
def frame(k):  # k: 0 (hidden, fully blurred) .. 1 (sharp, visible)
    e = 1 - (1 - k) ** 2                                       # ease-out (blur stays visible a bit longer)
    img = BASE if e >= 0.999 else BASE.filter(ImageFilter.GaussianBlur(MAX_BLUR * (1 - e)))
    a = img.getchannel('A').point(lambda v: int(v * OPACITY * e))
    out = img.copy(); out.putalpha(a); return out

n = int(FPS * FADE)
for i in range(n):
    frame(i / n).save(os.path.join(ASSETS, f'fade_{i:02d}.png'), optimize=True)
frame(1.0).save(os.path.join(ASSETS, 'hold.png'), optimize=True)
print('frames', n, W, H)

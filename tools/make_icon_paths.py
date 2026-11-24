#!/usr/bin/env python3
"""Dev-only helper (NOT part of the runtime): write the SVG icon masters.

Why a generator: the π is drawn as thick/thin calligraphic strokes — a
centerline plus a width profile, offset on both sides. Expressing that as
bezier blobs by hand is unreadable, and the old icon WAS a <text> π, which
needed a font that may not exist (the app is offline and Windows rasterizes
the icon on install) and smeared into «ππ» at 24px. So the artwork lives as
readable numbers here (slant, widths, curves) and the masters in static/ are
regenerated artifacts — tweak numbers, rerun, do not hand-edit path data.

Two tiers, because one design cannot do both jobs:
  display  — thin whip entry, high contrast, swelling feet. For >=96px and
             the README; it is the version that looks like the old one.
  compact  — same skeleton, heavier, flatter contrast, tighter curves. It has
             to survive 16-48px (tab favicon, taskbar) where hairlines vanish.

    usage:  python3 tools/make_icon_paths.py        # writes the four masters
            python3 tools/make_icon_paths.py --info # prints glyph metrics only

After running this, regenerate the rasters with tools/make_icons.py.
"""
import math
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
STATIC = ROOT / "static"

ACCENT = "#6cb2ff"
PLATE_DARK = "#0f1115"
PLATE_LIGHT = "#171a21"
SKEW = -9.0            # the italic slant, in degrees
VIEW = 256             # master canvas size (arbitrary: vectors scale freely)


# --------------------------------------------------------------------------- #
# stroke geometry
# --------------------------------------------------------------------------- #
def sample(pts, n=24):
    """Catmull-Rom through pts -> n+1 points per segment."""
    P = [pts[0]] + list(pts) + [pts[-1]]
    out = []
    for i in range(1, len(P) - 2):
        p0, p1, p2, p3 = P[i - 1], P[i], P[i + 1], P[i + 2]
        for j in range(n):
            t = j / n
            t2, t3 = t * t, t * t * t

            def cr(a, b, c, d):
                return 0.5 * ((2 * b) + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2
                              + (-a + 3 * b - 3 * c + d) * t3)
            out.append((cr(p0[0], p1[0], p2[0], p3[0]), cr(p0[1], p1[1], p2[1], p3[1])))
    out.append(pts[-1])
    return out


def interp(ws, m):
    out = []
    for i in range(m):
        u = i / (m - 1) * (len(ws) - 1)
        k = min(int(u), len(ws) - 2)
        f = u - k
        out.append(ws[k] * (1 - f) + ws[k + 1] * f)
    return out


def _cap_to_y(side, base):
    """trim an offset edge so it ends on y=base: a letter stands on a baseline,
    and a foot cut square to the stroke reads as an unfinished stick."""
    out = []
    for a, b in zip(side, side[1:]):
        out.append(a)
        if (a[1] - base) * (b[1] - base) < 0:
            f = (base - a[1]) / (b[1] - a[1])
            out.append((a[0] + (b[0] - a[0]) * f, base))
            return out
    out.append(side[-1])
    return out


def ribbon(pts, ws, base=None):
    """a calligraphic stroke: the centerline offset by +-width/2 along the
    normal -> (path data, outline points)."""
    c = sample(pts)
    w = interp(ws, len(c))
    left, right = [], []
    for i, (x, y) in enumerate(c):
        a, b = c[max(0, i - 1)], c[min(len(c) - 1, i + 1)]
        dx, dy = b[0] - a[0], b[1] - a[1]
        L = math.hypot(dx, dy) or 1
        nx, ny = -dy / L, dx / L
        left.append((x + nx * w[i] / 2, y + ny * w[i] / 2))
        right.append((x - nx * w[i] / 2, y - ny * w[i] / 2))
    if base is not None:
        left, right = _cap_to_y(left, base), _cap_to_y(right, base)
    out = left + right[::-1]
    return "M%.1f %.1f " % out[0] + "".join("L%.1f %.1f " % p for p in out[1:]) + "Z", out


# --------------------------------------------------------------------------- #
# the letter
# --------------------------------------------------------------------------- #
BASE = 52.0   # baseline in letter coordinates (the π is drawn around the origin)


def letter(mode="display"):
    """The π skeleton. The crossbar and the right stem are ONE stroke: a
    broad-nib italic draws them in a single gesture, and the silhouette has no
    junction to snag on (three separate strokes gave me a ledge, a bubble and a
    notch before I got it right). The feet are a swell of the same stroke
    (last width > the one before) rather than welded-on serifs: bracketed feet
    turn to mush under 48px and left nubs at 48."""
    if mode == "compact":                     # 16-48px: heavier, flatter contrast
        arch_c = [(-70, -24), (-60, -35), (-28, -44), (4, -47), (26, -46),
                  (33, -37), (34, -24), (30, -6), (29, BASE)]
        arch_w = [6, 12, 19, 23, 23, 21, 20, 19, 22]
        legL_c = [(-48, -41), (-52, -12), (-56, 20), (-58, BASE)]
        legL_w = [23, 23, 22, 25]
    else:                                     # display: calligraphic contrast
        arch_c = [(-72, -22), (-60, -35), (-28, -45), (4, -49), (24, -48),
                  (32, -40), (34, -26), (30, -8), (29, BASE)]
        arch_w = [3, 10, 17, 21, 21, 19, 19, 18, 22]
        legL_c = [(-48, -41), (-52, -12), (-56, 20), (-58, BASE)]
        legL_w = [19, 19, 17, 21]
    return [ribbon(arch_c, arch_w, base=BASE), ribbon(legL_c, legL_w, base=BASE)]


def skewed(mode, skew=SKEW):
    """outline points with the italic slant applied analytically, so the
    composition (centre and scale) is computed instead of guessed"""
    t = math.tan(math.radians(skew))
    return [(x + t * y, y) for _d, pts in letter(mode) for x, y in pts]


def compose(mode="display", canvas=VIEW, fillw=0.66, fillh=0.60, skew=SKEW):
    """<g> holding the glyph, auto-centred and auto-scaled inside `canvas`"""
    pts = skewed(mode, skew)
    xs, ys = [p[0] for p in pts], [p[1] for p in pts]
    w, h = max(xs) - min(xs), max(ys) - min(ys)
    s = min(canvas * fillw / w, canvas * fillh / h)
    cx, cy = (max(xs) + min(xs)) / 2, (max(ys) + min(ys)) / 2
    body = "".join(f'<path d="{d}"/>' for d, _p in letter(mode))
    tr = (f"translate({canvas/2:.1f} {canvas/2:.1f}) scale({s:.4f}) "
          f"skewX({skew}) translate({-cx:.2f} {-cy:.2f})")
    return f'<g transform="{tr}">{body}</g>', {"scale": s, "w": w, "h": h}


def plate(canvas=VIEW, full_bleed=False, gradient=True):
    """the tile behind the glyph. Rounded for purpose:any (Windows rounds its
    own tiles but keeps the artwork's shape); full-bleed for maskable."""
    grad = (f'<defs><linearGradient id="p" x1="0" y1="0" x2="0" y2="1">'
            f'<stop offset="0" stop-color="{PLATE_LIGHT}"/>'
            f'<stop offset="1" stop-color="{PLATE_DARK}"/></linearGradient></defs>') if gradient else ""
    fill = 'url(#p)' if gradient else PLATE_DARK
    if full_bleed:
        art = (f'<rect width="{canvas}" height="{canvas}" fill="{PLATE_DARK}"/>'
               f'<rect width="{canvas}" height="{canvas}" fill="{fill}"/>')
    else:
        r = canvas * 0.226
        art = (f'<rect width="{canvas}" height="{canvas}" rx="{r:.0f}" fill="{PLATE_DARK}"/>'
               f'<rect x="{canvas*0.035:.0f}" y="{canvas*0.035:.0f}" '
               f'width="{canvas*0.93:.0f}" height="{canvas*0.93:.0f}" rx="{r*0.87:.0f}" fill="{fill}"/>')
    return grad + art


HEAD = ('<?xml version="1.0" encoding="UTF-8"?>\n'
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {v} {v}">\n')


def write(name, body, note):
    p = STATIC / name
    p.write_text(HEAD.format(v=VIEW) + f"  <!-- GENERATED by tools/make_icon_paths.py: {note}\n"
                 f"       edit the numbers there, not this file. -->\n" + body + "\n</svg>\n")
    print(f"  {name:22} {p.stat().st_size:>6} B")


def main():
    info = {}
    for mode in ("display", "compact"):
        _g, info[mode] = compose(mode)
        print(f"  {mode:8} glyph {info[mode]['w']:.0f}x{info[mode]['h']:.0f} "
              f"-> scale {info[mode]['scale']:.3f}")
    if "--info" in sys.argv:
        return
    # purpose: any — tab icon (the browser rasterizes the vector at the exact
    # size it needs, so the compact one is what a 16px tab gets) and the
    # >=96px rasters use the display one
    write("icon.svg",
          plate() + f'<g fill="{ACCENT}">' + compose("display")[0] + "</g>",
          "display π on a rounded plate")
    write("icon-compact.svg",
          plate() + f'<g fill="{ACCENT}">' + compose("compact")[0] + "</g>",
          "compact π: the 16-48px variant")
    # purpose: maskable — full-bleed, and the glyph shrunk to 0.86 so it stays
    # inside the mask's guaranteed circle (the bare glyph would reach r~72/128)
    write("icon-maskable.svg",
          plate(full_bleed=True) + '<g fill="' + ACCENT + '">'
          + compose("display", fillw=0.66 * 0.86, fillh=0.60 * 0.86)[0] + "</g>",
          "maskable: full-bleed plate, glyph inside the safe zone")
    # notification badge: Android tints the alpha, so flat white on clear, and
    # the compact skeleton because a status-bar glyph is ~24px
    write("icon-badge.svg",
          '<g fill="#ffffff">' + compose("compact", canvas=VIEW, fillw=0.52, fillh=0.46)[0] + "</g>",
          "status-bar silhouette: white on transparent")


main()

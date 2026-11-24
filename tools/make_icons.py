#!/usr/bin/env python3
"""Dev-only helper (NOT part of the runtime): regenerate the icon PNGs from the
SVG masters in static/ (which are themselves written by
 tools/make_icon_paths.py — edit the design there).

Why PNGs at all: Windows rasterizes the manifest icon once, at install time,
and an `sizes:"any"` SVG is not scaled well by it — the app ended up with a
tiny, blurry taskbar icon. So the manifest carries raster sizes generated here.

Why two masters by size: the display π has calligraphic hairlines that vanish
under ~64px, while the compact one is drawn heavy on purpose — so the small
rasters (favicons) come from the compact master and the >=96px ones from the
display master. Both are vectors of the same letter, so nothing looks foreign
when the OS swaps between them.

Why the two-step rasterization: Chromium's <img> path drops the artwork below
~128px, so the masters are rastered at 512 and every other size comes from a
LANCZOS downsample of that raster (which is what installers do anyway). Each
output is then checked for accent-blue pixels — a raster that silently came
out empty fails the run instead of shipping — AND for its alpha bounding box,
because an ink count is blind to a raster that has the art but lost a strip of
canvas (see raster(): that bug shipped cut icons).

    usage:  python3 tools/make_icons.py [--sheet]
            (--sheet writes /tmp/webpi-icons-sheet.png: the small sizes zoomed,
             for eyeballing them over a taskbar-coloured background)

Needs a headless Chromium and Pillow; both are optional, nothing else in the
project imports them.
"""
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
STATIC = ROOT / "static"
SIZES_ANY = [96, 128, 192, 256, 512]   # 32 and 48 ship as favicons-*only, no duplicate
SIZES_MASK = [192, 512]
# (master, size, file): the tiny sizes come from the compact master, whose
# strokes are heavy by construction; the display master starts at 96px
MASTERS = {"display": "icon.svg", "compact": "icon-compact.svg",
           "maskable": "icon-maskable.svg", "badge": "icon-badge.svg"}
PLAN = [("compact", 32, "favicon-32.png"), ("compact", 48, "favicon-48.png")]
PLAN += [("display", s, f"icon-{s}.png") for s in SIZES_ANY]
PLAN += [("maskable", s, f"icon-maskable-{s}.png") for s in SIZES_MASK]
PLAN += [("maskable", 180, "apple-touch-icon.png")]          # iOS: square, full-bleed
PLAN += [("badge", 96, "badge-96.png"), ("badge", 128, "badge-128.png")]
ACCENT = (0x6c, 0xb2, 0xff)
CHROME_CANDIDATES = ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable",
                     str(Path.home() / ".cache/ms-playwright/chromium-1148/chrome-linux/chrome")]


def find_browser():
    from shutil import which
    for c in CHROME_CANDIDATES:
        w = which(c) if not Path(c).is_absolute() else (c if Path(c).is_file() else None)
        if w:
            return w
    sys.exit("no headless chromium found (edit CHROME_CANDIDATES or install one)")


def raster(browser, svg: Path, size: int, tmp: Path, edges: bool = True):
    """render one master into an exact `size` x `size` RGBA raster.

    The window is deliberately bigger than the artwork: headless Chromium's
    --window-size includes the (invisible) window frame, so with
    `--window-size=512,512` the viewport comes out ~87px shorter and the
    bottom of the picture is never painted at all. The PNG is still 512 tall,
    so an ink count happily passes while the plate is cut — which is how every
    icon in this project shipped with its feet chopped off. Hence: paint into a
    generous window, crop the top-left square, then prove the edges are there.
    """
    from PIL import Image
    html = tmp / f"raster_{svg.stem}_{size}.html"
    html.write_text(
        f"<!doctype html><meta charset=utf-8><style>"
        f"html,body{{margin:0;padding:0;overflow:hidden;background:transparent}}"
        f"#box{{position:absolute;left:0;top:0;width:{size}px;height:{size}px}}"
        f"img{{display:block;width:{size}px;height:{size}px}}</style>"
        f"<body><div id=box><img src=\"file://{svg}\"></div></body>")
    png = tmp / f"raster_{svg.stem}_{size}.png"
    big = size + 384
    subprocess.run([browser, "--headless=new", "--no-sandbox", "--disable-gpu", "--hide-scrollbars",
                    "--force-device-scale-factor=1", "--default-background-color=00000000",
                    f"--window-size={big},{big}", f"--screenshot={png}", f"file://{html}"],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    im = Image.open(png).convert("RGBA")
    if im.size[0] < size or im.size[1] < size:
        sys.exit(f"{svg.name}: screenshot came out {im.size}, too small to crop {size}")
    im = im.crop((0, 0, size, size))
    if edges:
        a = im.getchannel("A")
        for where, box in (("top", (0, 0, size, 2)), ("bottom", (0, size - 2, size, size)),
                           ("left", (0, 0, 2, size)), ("right", (size - 2, 0, size, size))):
            if a.crop(box).getextrema()[1] <= 8:
                sys.exit(f"{svg.name}: nothing painted at the {where} edge of the {size}px "
                         f"crop — the crop is off, refusing to ship a cut icon")
    return im


def ink(im) -> int:
    """how many pixels carry the accent blue (proves the artwork rendered)"""
    b = im.convert("RGBA").tobytes()
    return sum(1 for i in range(0, len(b), 4)
               if b[i+3] > 8 and all(abs(x - y) < 46 for x, y in zip(b[i:i+3], ACCENT)))


def opaque(im) -> int:
    """any non-transparent pixel: what the white-on-clear badge is made of"""
    b = im.convert("RGBA").tobytes()
    return sum(1 for i in range(0, len(b), 4) if b[i+3] > 8)


def bbox(im):
    return im.getchannel("A").getbbox()


def check_bbox(name, im, src):
    """the artwork's bounding box, scaled from the master: catches what an ink
    count cannot — a raster that has the art but lost a strip of canvas.
    Growth is tolerated (LANCZOS leaves a faint alpha halo); shrink or a shift
    is not, because that is what a bad crop looks like."""
    src_bb, got = bbox(src), bbox(im)
    if src_bb is None:
        sys.exit(f"{name}: the master is fully transparent")
    if got is None:
        sys.exit(f"{name}: fully transparent")
    s = im.size[0] / src.size[0]
    sw, sh = (src_bb[2] - src_bb[0]) * s, (src_bb[3] - src_bb[1]) * s
    gw, gh = got[2] - got[0], got[3] - got[1]
    if gw < 0.97 * sw or gh < 0.97 * sh:
        sys.exit(f"{name}: artwork is {gw}x{gh} at {im.size[0]}px, expected ~{sw:.0f}x{sh:.0f} "
                 f"— a strip of canvas is missing")
    if gw > 1.2 * sw or gh > 1.2 * sh:
        sys.exit(f"{name}: artwork is {gw}x{gh}, master scaled is {sw:.0f}x{sh:.0f} — stray pixels?")
    off = max(2, 0.02 * im.size[0])
    cx, cy = (got[0] + got[2]) / 2, (got[1] + got[3]) / 2
    ex, ey = (src_bb[0] + src_bb[2]) / 2 * s, (src_bb[1] + src_bb[3]) / 2 * s
    if abs(cx - ex) > off or abs(cy - ey) > off:
        sys.exit(f"{name}: artwork centred at ({cx:.0f},{cy:.0f}), expected ({ex:.0f},{ey:.0f})")


def sheet(made, path):
    """eyeball sheet: every raster is composited over magenta and framed, so a
    missing strip of canvas can no longer hide against the plate colour"""
    from PIL import Image, ImageDraw
    def zoom(im, z):
        return im.resize((im.width * z, im.height * z), Image.BOX) if z > 1 else im
    def frame(im):
        flat = Image.new("RGBA", im.size, (255, 0, 255, 255))
        flat.alpha_composite(im)
        ImageDraw.Draw(flat).rectangle((0, 0, im.width - 1, im.height - 1), outline=(255, 255, 0, 255))
        return flat
    cell, gap, pad = 132, 16, 18
    rows = [("files", [made[n] for n in ("favicon-32.png", "favicon-48.png", "icon-192.png",
                                         "icon-512.png", "icon-maskable-512.png", "badge-96.png")]),
            ("24px (taskbar), x4", [made[n].resize((24, 24), Image.LANCZOS) for n in
             ("favicon-32.png", "favicon-48.png", "icon-192.png", "icon-512.png", "icon-maskable-512.png")])]
    out = Image.new("RGB", (pad * 2 + 6 * (cell + gap), (cell + 40) * 2 + 20), (31, 75, 122))
    for r, (_title, row) in enumerate(rows):
        x = pad
        for im in row:
            t = zoom(frame(im.convert("RGBA")), max(1, cell // max(im.size)))
            if t.width > cell or t.height > cell:
                t = t.resize((cell, cell), Image.BOX)
            out.paste(t, (x + (cell - t.width) // 2, 20 + r * (cell + 40)), t)
            x += cell + gap
    out.save(path)
    return path


def main():
    from PIL import Image
    tmp = Path(tempfile.mkdtemp(prefix="webpi_icons_"))
    browser = find_browser()
    src = {}
    for kind, fname in MASTERS.items():
        # the badge floats on transparent (no plate reaching the edges), so the
        # edge assertion is only meaningful for the plated masters
        im = raster(browser, STATIC / fname, 512, tmp, edges=(kind != "badge"))
        n = opaque(im) if kind == "badge" else ink(im)
        if n < (6000 if kind == "badge" else 4000):
            sys.exit(f"{fname}: rasterized nearly empty ({n} art pixels) — aborting")
        src[kind] = im
    made = {}
    for kind, size, name in PLAN:
        s0 = src[kind]
        im = s0 if s0.size == (size, size) else s0.resize((size, size), Image.LANCZOS)
        cnt, meas = (opaque(im), opaque) if kind == "badge" else (ink(im), ink)
        # counts grow with the area: compare against the 512 master scaled down
        expect = meas(s0) * (size / s0.size[0]) ** 2
        if cnt < 0.25 * expect:
            sys.exit(f"{name}: no artwork at {size}px (count {cnt}, expected ~{int(expect)})")
        check_bbox(name, im, s0)
        im.save(STATIC / name)
        made[name] = im.convert("RGBA")
        print(f"  {name:24} {size:>4}x{size:<4} <-{kind:9} art={cnt}")
    if "--sheet" in sys.argv:
        print("  sheet:", sheet(made, Path("/tmp/webpi-icons-sheet.png")))


main()

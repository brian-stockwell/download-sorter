"""Draws the app icon and the menu bar icon with no dependencies.

Outputs build/icon.icns (macOS app icon), build/icon.png (source for a Windows
.ico later), and assets/trayTemplate.png + @2x (menu bar).
"""
import os, struct, subprocess, zlib

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def png(path, size, pixel):
    rows = b"".join(b"\x00" + b"".join(bytes(pixel(x, y)) for x in range(size)) for y in range(size))
    chunk = lambda tag, data: struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data))
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
                + chunk(b"IDAT", zlib.compress(rows, 9)) + chunk(b"IEND", b""))


def arrow(u, v):
    """Down arrow dropping into a tray, in 0..1 coordinates."""
    shaft = abs(u - 0.5) < 0.07 and 0.18 < v < 0.50
    head = 0.44 < v < 0.66 and abs(u - 0.5) < (0.66 - v) * 1.0
    tray = (0.74 < v < 0.84 and 0.2 < u < 0.8) or (0.60 < v < 0.84 and (0.2 < u < 0.29 or 0.71 < u < 0.8))
    return shaft or head or tray


def app_pixel(size):
    pad, r = size * 0.1, size * 0.18
    lo, hi = pad, size - pad

    def pixel(x, y):
        cx, cy = min(max(x, lo + r), hi - r), min(max(y, lo + r), hi - r)
        if not (lo <= x <= hi and lo <= y <= hi) or (x - cx) ** 2 + (y - cy) ** 2 > r * r:
            return (0, 0, 0, 0)
        u, v = (x - lo) / (hi - lo), (y - lo) / (hi - lo)
        if arrow(u, v):
            return (255, 255, 255, 255)
        return (int(40 - 30 * v), int(140 - 50 * v), int(255 - 35 * v), 255)

    return pixel


def tray_pixel(size):
    return lambda x, y: (0, 0, 0, 255 if arrow((x + 0.5) / size, (y + 0.5) / size) else 0)


png(os.path.join(ROOT, "build", "icon.png"), 1024, app_pixel(1024))
png(os.path.join(ROOT, "assets", "trayTemplate.png"), 18, tray_pixel(18))
png(os.path.join(ROOT, "assets", "trayTemplate@2x.png"), 36, tray_pixel(36))

iconset = os.path.join(ROOT, "build", "icon.iconset")
os.makedirs(iconset, exist_ok=True)
for s in (16, 32, 128, 256, 512):
    for scale in (1, 2):
        name = f"icon_{s}x{s}{'@2x' if scale == 2 else ''}.png"
        subprocess.run(["sips", "-z", str(s * scale), str(s * scale), os.path.join(ROOT, "build", "icon.png"),
                        "--out", os.path.join(iconset, name)], check=True, capture_output=True)
subprocess.run(["iconutil", "-c", "icns", iconset, "-o", os.path.join(ROOT, "build", "icon.icns")], check=True)
print("icons written")

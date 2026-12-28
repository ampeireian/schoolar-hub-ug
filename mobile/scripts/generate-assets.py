#!/usr/bin/env python3
"""Generate Android and iOS launcher icons and splash screens from public/logo.png.

The original Schoolar Hub UG logo is preserved exactly; we only scale it and
centre it on the app's light background for Android adaptive icons and splash
screens. Run from the mobile folder after `npx cap add android` / `add ios`.
"""
from pathlib import Path
from PIL import Image, ImageDraw

MOBILE = Path(__file__).resolve().parent.parent
REPO = MOBILE.parent
LOGO_PATH = REPO / "public" / "logo.png"
ANDROID_RES = MOBILE / "android" / "app" / "src" / "main" / "res"
IOS_ASSETS = MOBILE / "ios" / "App" / "App" / "Assets.xcassets"
RESOURCES = MOBILE / "resources"

BG = (245, 246, 248)
ANDROID_ICON_SIZES = {
    "mdpi": 48,
    "hdpi": 72,
    "xhdpi": 96,
    "xxhdpi": 144,
    "xxxhdpi": 192,
}
ANDROID_FOREGROUND_SIZES = {
    "mdpi": 108,
    "hdpi": 162,
    "xhdpi": 216,
    "xxhdpi": 324,
    "xxxhdpi": 432,
}
ANDROID_SPLASH_SIZES = {
    "drawable": (480, 320),
    "drawable-land-mdpi": (480, 320),
    "drawable-land-hdpi": (800, 480),
    "drawable-land-xhdpi": (1280, 720),
    "drawable-land-xxhdpi": (1600, 960),
    "drawable-land-xxxhdpi": (1920, 1280),
    "drawable-port-mdpi": (320, 480),
    "drawable-port-hdpi": (480, 800),
    "drawable-port-xhdpi": (720, 1280),
    "drawable-port-xxhdpi": (960, 1600),
    "drawable-port-xxxhdpi": (1280, 1920),
}


def load_logo() -> Image.Image:
    if not LOGO_PATH.exists():
        raise SystemExit(f"Logo not found: {LOGO_PATH}")
    return Image.open(LOGO_PATH).convert("RGB")


def fit_square(source: Image.Image, size: int) -> Image.Image:
    return source.resize((size, size), Image.Resampling.LANCZOS)


def circular_icon(source: Image.Image, size: int) -> Image.Image:
    square = fit_square(source, size)
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).ellipse((0, 0, size - 1, size - 1), fill=255)
    canvas = Image.new("RGB", (size, size), BG)
    canvas.paste(square, (0, 0), mask)
    return canvas


def adaptive_foreground(source: Image.Image, size: int) -> Image.Image:
    """Transparent 108dp adaptive foreground with the logo inside the safe zone."""
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    logo_size = round(size * 0.68)
    logo = source.resize((logo_size, logo_size), Image.Resampling.LANCZOS).convert("RGBA")
    offset = (size - logo_size) // 2
    canvas.alpha_composite(logo, (offset, offset))
    return canvas


def splash_image(source: Image.Image, width: int, height: int, ratio: float) -> Image.Image:
    canvas = Image.new("RGB", (width, height), BG)
    logo_size = max(96, round(min(width, height) * ratio))
    logo = source.resize((logo_size, logo_size), Image.Resampling.LANCZOS)
    canvas.paste(logo, ((width - logo_size) // 2, (height - logo_size) // 2))
    return canvas


def main() -> None:
    logo = load_logo()
    RESOURCES.mkdir(parents=True, exist_ok=True)
    logo.resize((1024, 1024), Image.Resampling.LANCZOS).save(RESOURCES / "icon.png", "PNG", optimize=True)

    if ANDROID_RES.exists():
        for density, size in ANDROID_ICON_SIZES.items():
            folder = ANDROID_RES / f"mipmap-{density}"
            folder.mkdir(parents=True, exist_ok=True)
            fit_square(logo, size).save(folder / "ic_launcher.png", "PNG", optimize=True)
            circular_icon(logo, size).save(folder / "ic_launcher_round.png", "PNG", optimize=True)
        for density, size in ANDROID_FOREGROUND_SIZES.items():
            folder = ANDROID_RES / f"mipmap-{density}"
            folder.mkdir(parents=True, exist_ok=True)
            adaptive_foreground(logo, size).save(folder / "ic_launcher_foreground.png", "PNG", optimize=True)
        for folder_name, (width, height) in ANDROID_SPLASH_SIZES.items():
            folder = ANDROID_RES / folder_name
            folder.mkdir(parents=True, exist_ok=True)
            splash_image(logo, width, height, 0.34).save(folder / "splash.png", "PNG", optimize=True)
        # Remove the default Capacitor template vectors that are no longer used.
        for unused in (ANDROID_RES / "drawable" / "ic_launcher_background.xml", ANDROID_RES / "drawable-v24" / "ic_launcher_foreground.xml"):
            if unused.exists():
                unused.unlink()
        print("Android launcher icons and splash screens updated.")
    else:
        print("Android project not found; skipped Android assets.")

    if IOS_ASSETS.exists():
        app_icon = IOS_ASSETS / "AppIcon.appiconset"
        app_icon.mkdir(parents=True, exist_ok=True)
        fit_square(logo, 1024).save(app_icon / "AppIcon-512@2x.png", "PNG", optimize=True)
        splash_set = IOS_ASSETS / "Splash.imageset"
        splash_set.mkdir(parents=True, exist_ok=True)
        ios_splash = splash_image(logo, 2732, 2732, 0.24)
        for name in ("splash-2732x2732.png", "splash-2732x2732-1.png", "splash-2732x2732-2.png"):
            ios_splash.save(splash_set / name, "PNG", optimize=True)
        print("iOS app icon and splash screens updated.")
    else:
        print("iOS project not found; skipped iOS assets.")


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""Prepare Anywhere assets from the approved Logo and rounded desktop icon without changing their artwork."""
import argparse
import shutil
import subprocess
import tempfile
from pathlib import Path


def copy_asset(source: Path, target: Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    if source.resolve() != target.resolve():
        shutil.copyfile(source, target)


def main() -> None:
    root = Path(__file__).resolve().parents[1]
    branding = root / "public" / "branding"
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, default=branding / "logo_dark.png")
    parser.add_argument("--app-icon-source", type=Path, default=branding / "app-icon.png")
    parser.add_argument("--preview-dir", type=Path, required=True)
    args = parser.parse_args()
    for source in (args.source, args.app_icon_source):
        if not source.is_file():
            parser.error(f"Approved Anywhere image does not exist: {source}")
    if not shutil.which("sips") or not shutil.which("iconutil"):
        parser.error("macOS sips and iconutil are required to prepare the desktop icon")
    copy_asset(args.source, branding / "logo_dark.png")
    copy_asset(args.app_icon_source, branding / "app-icon.png")
    copy_asset(branding / "logo_dark.png", args.preview_dir / "anywhere-logo.png")
    copy_asset(branding / "app-icon.png", args.preview_dir / "anywhere-app-icon.png")
    with tempfile.TemporaryDirectory(prefix="anywhere-icon-") as temporary:
        iconset = Path(temporary) / "Anywhere.iconset"
        iconset.mkdir()
        for size in (16, 32, 128, 256, 512):
            for scale in (1, 2):
                suffix = "@2x" if scale == 2 else ""
                destination = iconset / f"icon_{size}x{size}{suffix}.png"
                subprocess.run([
                    "sips", "-z", str(size * scale), str(size * scale),
                    str(branding / "app-icon.png"), "--out", str(destination),
                ], check=True, stdout=subprocess.DEVNULL)
        subprocess.run([
            "iconutil", "-c", "icns", str(iconset), "-o", str(branding / "app-icon.icns"),
        ], check=True)
    print(f"Anywhere Logo: {branding / 'logo_dark.png'}")
    print(f"Anywhere desktop icons: {branding / 'app-icon.png'}, {branding / 'app-icon.icns'}")
    print(f"Preview copies: {args.preview_dir}")


if __name__ == "__main__":
    main()

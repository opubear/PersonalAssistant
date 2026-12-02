#!/usr/bin/env python3
"""Manage this standalone GNOME plugin without building or importing Qiyi."""
import argparse
import json
from pathlib import Path
import subprocess
import sys
import zipfile

ROOT = Path(__file__).resolve().parent
SOURCE = ROOT / "extension"
METADATA = json.loads((SOURCE / "metadata.json").read_text())


def pack(output):
    output.mkdir(parents=True, exist_ok=True)
    bundle = output / (METADATA["uuid"] + ".shell-extension.zip")
    with zipfile.ZipFile(bundle, "w", zipfile.ZIP_DEFLATED) as archive:
        for name in ("metadata.json", "extension.js", "capture-service.js"):
            archive.write(SOURCE / name, name)
        archive.write(ROOT / "COPYING", "COPYING")
    return bundle


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["pack", "install", "enable", "disable", "uninstall", "status", "test"])
    parser.add_argument("--output", type=Path, default=ROOT / "dist", help="Bundle output directory")
    args = parser.parse_args()
    if args.command == "pack":
        print(pack(args.output))
    elif args.command == "install":
        bundle = pack(args.output)
        subprocess.run(["gnome-extensions", "install", "--force", str(bundle)], check=True)
        print("已安装。首次安装请注销并重新登录，再执行 enable；更新已加载的代码也需要重新登录。")
    elif args.command == "test":
        subprocess.run(["node", "--test", str(ROOT / "tests" / "capture-service.test.mjs")], check=True)
        subprocess.run([sys.executable, "-m", "unittest", "discover", "-s", str(ROOT / "tests"), "-p", "test_*.py"], check=True)
    else:
        command = "info" if args.command == "status" else args.command
        subprocess.run(["gnome-extensions", command, METADATA["uuid"]], check=True)


if __name__ == "__main__":
    try:
        main()
    except (OSError, subprocess.CalledProcessError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)

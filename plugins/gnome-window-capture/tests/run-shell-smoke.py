#!/usr/bin/env python3
"""Exercise the real extension in an isolated, headless GNOME desktop."""
import argparse
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import signal

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import manage


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--helper", type=Path, help="Optional qiyi-linux-platform executable to verify the app bridge")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="qiyi-gnome-test-") as directory:
        root = Path(directory)
        runtime = root / "runtime"
        runtime.mkdir(mode=0o700)
        environment = dict(os.environ)
        for name in ("DISPLAY", "WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS", "SESSION_MANAGER",
                     "GNOME_KEYRING_CONTROL", "SSH_AUTH_SOCK", "DBUS_STARTER_ADDRESS", "DBUS_STARTER_BUS_TYPE"):
            environment.pop(name, None)
        environment.update({
            "XDG_RUNTIME_DIR": str(runtime),
            "XDG_SESSION_TYPE": "wayland",
            "XDG_CURRENT_DESKTOP": "GNOME",
            "LIBGL_ALWAYS_SOFTWARE": "1",
            "GSETTINGS_BACKEND": "keyfile",
        })
        if args.helper:
            environment["QIYI_TEST_PLATFORM_HELPER"] = str(args.helper.resolve(strict=True))
        bundle = manage.pack(root)
        process = subprocess.Popen([
            "dbus-run-session", "--", "gnome-shell-test-tool", "--headless", "--disable-animations",
            "--extension", str(bundle), str(ROOT / "tests" / "shell-smoke.js"),
        ], env=environment, start_new_session=True)
        try:
            code = process.wait(timeout=60)
            if code:
                raise subprocess.CalledProcessError(code, process.args)
        finally:
            # All test daemons belong to this group; never leave a test desktop
            # running, even when the automation script fails or times out.
            try:
                os.killpg(process.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait()


if __name__ == "__main__":
    main()

import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
import zipfile

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("manage", ROOT / "manage.py")
manage = importlib.util.module_from_spec(spec)
spec.loader.exec_module(manage)


class PackageTests(unittest.TestCase):
    def test_bundle_is_standalone_and_contains_only_runtime_files(self):
        with tempfile.TemporaryDirectory() as directory:
            bundle = manage.pack(Path(directory))
            with zipfile.ZipFile(bundle) as archive:
                self.assertEqual(set(archive.namelist()), {
                    "metadata.json", "extension.js", "capture-service.js", "COPYING"
                })
                metadata = json.loads(archive.read("metadata.json"))
                self.assertEqual(metadata["uuid"], "qiyi-window-capture@local.qiyi")
                self.assertEqual(metadata["shell-version"], ["50"])
                self.assertNotIn(b"apps/", archive.read("extension.js"))
            # A second build replaces the bundle instead of appending entries.
            self.assertEqual(manage.pack(Path(directory)), bundle)


if __name__ == "__main__":
    unittest.main()

import importlib.util
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("ops", Path(__file__).resolve().parents[1] / "src/main/linux-operations.py")
ops = importlib.util.module_from_spec(spec)
# Locate Homebrew's GNU du before the remote helper sets its Linux PATH.
du = shutil.which("gdu" if sys.platform == "darwin" else "du")
spec.loader.exec_module(ops)


class DiskEntries(unittest.TestCase):
    @unittest.skipUnless(du, "requires GNU du")
    def test_immediate_files_and_directory_usage(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            directory = base / "sub"
            directory.mkdir()
            (directory / "nested").write_bytes(b"nested")
            empty = base / "a.txt"
            empty.touch()
            hidden = base / ".a file"
            hidden.write_bytes(b"x")
            (base / "link").symlink_to(directory)
            run = ops.run
            with patch.object(ops, "run", side_effect=lambda args, timeout: run([du, *args[1:]], timeout)):
                rows = ops.handle("directories", {"path": tmp})
            self.assertEqual({e["path"] for e in rows}, {str(directory), str(empty), str(hidden)})
            self.assertEqual(rows, sorted(rows, key=lambda e: -e["size"]))
            by_path = {Path(row["path"]): row for row in rows}
            self.assertEqual(by_path[directory]["kind"], "directory")
            self.assertEqual(by_path[empty]["size"], 0)
            self.assertEqual(by_path[hidden]["kind"], "file")
            self.assertEqual(by_path[hidden]["size"], hidden.stat().st_blocks * 512)

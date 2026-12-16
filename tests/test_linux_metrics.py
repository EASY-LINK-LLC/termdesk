import importlib.util
import unittest
from pathlib import Path
from unittest.mock import mock_open, patch

spec = importlib.util.spec_from_file_location("metrics", Path(__file__).resolve().parents[1] / "src/main/linux-metrics.py")
metrics = importlib.util.module_from_spec(spec)
spec.loader.exec_module(metrics)


class LinuxMetrics(unittest.TestCase):
    def snapshot(self, memory):
        stat = "cpu  100 20 30 200 10 5 7 8 22 11\ncpu0 0\ncpu1 0\nintr 0\n"
        with patch.object(metrics.sys, "platform", "linux"), \
             patch("builtins.open", mock_open(read_data=stat)), \
             patch.object(metrics, "contents", return_value=memory), \
             patch.object(metrics, "network", return_value={}), \
             patch.object(metrics, "mounts", return_value=[]) as mounts:
            result = metrics.performance()
            mounts.assert_called_once_with(local_only=True)
            return result

    def test_no_guest_double_count_and_reclaimable_memory(self):
        result = self.snapshot("MemTotal: 1024 kB\nMemFree: 48 kB\nMemAvailable: 256 kB\n")
        self.assertEqual(result["cpu"], dict(total=380, idle=210, cores=2))
        self.assertEqual(result["memory"], dict(total=1024**2, used=768*1024))

    def test_legacy_memory_fallback(self):
        result = self.snapshot("MemTotal: 1000 kB\nMemFree: 100 kB\nBuffers: 10 kB\nCached: 50 kB\nShmem: 20 kB\n")
        self.assertEqual(result["memory"]["used"], 860*1024)

    def test_skip_remote_and_overlay_mounts_before_stat(self):
        paths = ["1 1 0:1 / / rw - overlay overlay rw", "2 1 1:2 / /data rw - ext4 /dev/vdb rw",
                 "3 1 1:3 / /mnt rw - nfs server:/share rw", "4 1 0:2 / /nested rw - overlay overlay rw"]
        with patch.object(metrics, "contents", return_value="\n".join(paths)), \
             patch.object(metrics.os.path, "isdir", return_value=True), \
             patch.object(metrics.os, "statvfs") as stat:
            self.assertEqual([d['path'] for d in metrics.mounts(local_only=True)], ['/', '/data'])
            self.assertEqual(stat.call_count, 2)
            self.assertEqual(len(metrics.mounts()), 4)

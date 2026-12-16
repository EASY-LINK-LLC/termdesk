import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch

source = Path(__file__).resolve().parents[1] / "src/main"
ops = types.ModuleType("tuning_tests")
for name in ("linux-metrics.py", "linux-tuning.py", "linux-operations.py"):
    exec(compile((source / name).read_text(), name, "exec"), ops.__dict__)


class LinuxTuning(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.path = self.root / "99-termdesk.conf"
        self.change = dict(setting="nofile", login="demo", unit="example.service", soft=2048, hard=8192,
                           previous=["1024", "4096"], restart=False, version="absent")
        self.props = dict(LimitNOFILESoft="1024", LimitNOFILE="4096", ActiveState="active")
        self.loaded = dict(self.props, LimitNOFILESoft="2048", LimitNOFILE="8192")

    def test_service_save_readback_without_restart(self):
        with patch.object(ops, "limit_target", return_value=(self.path, self.props)), \
             patch.object(ops, "contents", return_value="65536"), patch.object(ops, "run") as run, \
             patch.object(ops, "properties", return_value=self.loaded):
            self.assertIn("待服务重启", ops.change_limits(self.change))
            self.assertIn("LimitNOFILE=2048:8192", self.path.read_text())
            run.assert_called_once_with(["systemctl", "daemon-reload"])
            with self.assertRaisesRegex(ValueError, "已变化"):
                ops.change_limits(self.change)

    def test_conflicting_dropin_restores_previous_file(self):
        previous = ops.HEADER + "[Service]\nLimitNOFILE=1024:4096\n"
        self.path.write_text(previous)
        with patch.object(ops, "limit_target", return_value=(self.path, self.props)), \
             patch.object(ops, "contents", return_value="65536"), patch.object(ops, "run") as run, \
             patch.object(ops, "properties", return_value=self.props):
            with self.assertRaisesRegex(ValueError, "加载值"):
                ops.change_limits(dict(self.change, version=ops.revision(previous)))
            self.assertEqual(self.path.read_text(), previous)
            self.assertEqual(run.call_count, 2)

    def test_restart_verifies_live_limits(self):
        with patch.object(ops, "limit_target", return_value=(self.path, self.props)), \
             patch.object(ops, "contents", return_value="65536"), patch.object(ops, "run") as run, \
             patch.object(ops, "properties", return_value=self.loaded), \
             patch.object(ops, "service_pids", return_value=["12"]), \
             patch.object(ops, "process_limit", return_value=dict(soft="1000", hard="8192")):
            result = ops.change_limits(dict(self.change, restart=True))
            self.assertIn("实际限制与配置不同", result)
            run.assert_any_call(["systemctl", "try-restart", "--", "example.service"], timeout=60)

    def test_login_validation_and_managed_file_ownership(self):
        with patch.object(ops, "limit_target", return_value=(self.path, None)), patch.object(ops, "contents", return_value="65536"):
            for soft, hard in [(0, 4096), (1024, 65537), (4097, 4096), (True, 4096)]:
                with self.assertRaises(ValueError):
                    ops.change_limits(dict(self.change, soft=soft, hard=hard))
            self.path.write_text("# local administrator config\n")
            with self.assertRaisesRegex(ValueError, "非 TermDesk"):
                ops.change_limits(dict(self.change, version=ops.revision(self.path.read_text())))
            self.path.unlink()
            ops.change_limits(self.change)
            self.assertIn("demo soft nofile 2048\ndemo hard nofile 8192\n", self.path.read_text())

    def test_congestion_conflict_persistence_and_failure_rollback(self):
        current = self.root / "tcp_congestion_control"
        current.write_text("cubic\n")
        (self.root / "tcp_available_congestion_control").write_text("reno cubic bbr\n")
        change = dict(algorithm="bbr", previous="cubic", persist=True, version="absent")
        with patch.object(ops, "TCP", self.root), patch.object(ops, "SYSCTL_FILE", self.path):
            with patch.object(ops, "replace_config", side_effect=OSError("read only")), self.assertRaises(OSError):
                ops.change_algorithm(change)
            self.assertEqual(current.read_text().strip(), "cubic")
            ops.change_algorithm(change)
            self.assertEqual(current.read_text().strip(), "bbr")
            self.assertIn("net.ipv4.tcp_congestion_control = bbr", self.path.read_text())
            with self.assertRaisesRegex(ValueError, "已变化"):
                ops.change_algorithm(change)

    def test_rejects_service_paths_and_foreign_targets(self):
        for unit in ("../../system.conf", "*.service", "--help", "/tmp/web.service"):
            with self.assertRaisesRegex(ValueError, "有效"):
                ops.properties(unit)
        with patch.object(ops.os, "geteuid", return_value=1000), self.assertRaisesRegex(ValueError, "root"):
            ops.apply_tuning(self.change)

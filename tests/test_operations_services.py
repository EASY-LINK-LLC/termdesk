import importlib.util
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("ops", Path(__file__).resolve().parents[1] / "src/main/linux-operations.py")
ops = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ops)


class Services(unittest.TestCase):
    def test_stop_docker_includes_its_active_activation_socket(self):
        with patch.object(ops.os, "geteuid", return_value=0), patch.object(ops.os.path, "isdir", return_value=True), \
             patch.object(ops, "run", side_effect=["LoadState=loaded\nActiveState=active", "active\n", ""]) as run:
            self.assertTrue(ops.handle("serviceAction", {"product":"docker","action":"stop"}))
            self.assertEqual(run.call_args.args[0], ["systemctl", "stop", "docker.service", "docker.socket"])

    def test_supervisord_rpm_unit_and_stale_request(self):
        replies = ["LoadState=not-found\n", "LoadState=loaded\nActiveState=inactive\n"]
        with patch.object(ops.os, "geteuid", return_value=0), patch.object(ops.os.path, "isdir", return_value=True), \
             patch.object(ops, "run", side_effect=replies * 2 + [""]) as run:
            with self.assertRaisesRegex(ValueError, "状态已变化"):
                ops.handle("serviceAction", {"product":"supervisor","action":"restart"})
            self.assertTrue(ops.handle("serviceAction", {"product":"supervisor","action":"start"}))
            self.assertEqual(run.call_args.args[0], ["systemctl", "start", "supervisord.service"])

    def test_container_host_uses_packaged_supervisor_init_script(self):
        with patch.object(ops.os.path, "isdir", return_value=False), patch.object(ops.os, "access", return_value=True), \
             patch.object(ops.os, "geteuid", return_value=0), patch.object(ops, "run", side_effect=[
                 ops.CommandError(3,"stopped"), "", "", ""
             ]) as run:
            self.assertEqual(ops.handle("serviceOverview", {"product":"supervisor"}), {
                "state":"stopped","manager":"/etc/init.d/supervisor"})
            self.assertTrue(ops.handle("serviceAction", {"product":"supervisor","action":"restart"}))
            self.assertEqual(run.call_args.args[0], ["/etc/init.d/supervisor", "restart"])

    def test_rejects_unprivileged_or_arbitrary_service_commands(self):
        with patch.object(ops.os, "geteuid", return_value=1000), patch.object(ops, "run") as run:
            with self.assertRaisesRegex(ValueError, "root"):
                ops.handle("serviceAction", {"product":"docker","action":"stop"})
            with self.assertRaisesRegex(ValueError, "未知"):
                ops.handle("serviceAction", {"product":"docker","action":"disable"})
            with self.assertRaisesRegex(ValueError, "未知"):
                ops.handle("serviceOverview", {"product":"ssh"})
            run.assert_not_called()

    def test_services_distinguishes_missing_tool_inactive_manager_and_empty_list(self):
        with patch.object(ops.shutil, "which", return_value=None) as which, \
             patch.object(ops.os.path, "isdir", return_value=False) as active, \
             patch.object(ops, "run", return_value="") as run:
            self.assertEqual(ops.handle("services", {}), {"status": "missing", "rows": []})
            which.return_value = "/usr/bin/systemctl"
            self.assertEqual(ops.handle("services", {}), {"status": "inactive", "rows": []})
            run.assert_not_called()
            active.return_value = True
            self.assertEqual(ops.handle("services", {}), {"status": "ready", "rows": []})
            run.assert_called_once()

    def test_systemd_configuration_paths(self):
        output = "DropInPaths=/etc/demo.d/10-a.conf /etc/demo.d/20-b c.conf\nFragmentPath=/usr/lib/demo.service\n"
        with patch.object(ops, "run", return_value=output) as run:
            self.assertEqual(ops.handle("unitConfig", {"unit": "demo@a.service"}),
                             ["/usr/lib/demo.service", "/etc/demo.d/10-a.conf", "/etc/demo.d/20-b c.conf"])
            self.assertEqual(run.call_args.args[0][-2:], ["--", "demo@a.service"])
            with self.assertRaises(ValueError):
                ops.handle("unitConfig", {"unit": "*.service"})
            self.assertEqual(run.call_count, 1)

    def test_supervisor_resolves_main_and_included_groups(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder) / "supervisord.conf"
            child = Path(folder) / "worker.ini"
            root.write_text("[include]\nfiles=%(here)s/*.ini\n[program:web]\n[group:queue]\nprograms=worker\n")
            child.write_text("[program:worker]\nprocess_name=%(program_name)s_%(process_num)02d\nnumprocs=2\n")
            self.assertEqual(ops.supervisor_sources(str(root)), {
                "web": str(root), "queue:worker_00": str(child), "queue:worker_01": str(child)})

    def test_supervisor_status_with_stopped_or_unmatched_process(self):
        with patch.object(ops.shutil, "which", return_value=True), patch.object(ops.os.path, "isfile", return_value=True), \
             patch.object(ops, "run", return_value="web RUNNING pid 123\nworker STOPPED Not started") as run, \
             patch.object(ops, "supervisor_sources", return_value={"web": "/etc/web.conf"}):
            self.assertEqual(ops.supervisor_services(), [
                dict(name="web", state="RUNNING", config="/etc/web.conf"),
                dict(name="worker", state="STOPPED", config="")])
            self.assertIn(3, run.call_args.kwargs["accepted"])

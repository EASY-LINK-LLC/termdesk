import importlib.util
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("ops", Path(__file__).resolve().parents[1] / "src/main/linux-operations.py")
ops = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ops)


class Services(unittest.TestCase):
    def test_metrics_are_scoped_to_running_managed_instances(self):
        cid = "c" * 64
        with patch.object(ops.os, "geteuid", return_value=0), patch.object(ops, "docker") as docker:
            for product, output, key in (("mysql", "5\t151\t0\t2", "readonly"),
                                         ("postgresql", "5|100|0|2", "recovery"),
                                         ("redis", "connected_clients:2\nused_memory:44\naof_enabled:1\nevicted_keys:0", "evicted_keys")):
                docker.side_effect = [f"{cid}|/termdesk-{product}|{product}|running", output]
                result = ops.handle("databaseMetrics", dict(id=cid, product=product, sql="arbitrary"))
                self.assertEqual(result[key], 0)
                self.assertEqual(docker.call_args.args[:2], ("exec", cid))
                self.assertNotIn("arbitrary", docker.call_args.args)
            docker.reset_mock()
            docker.side_effect = [f"{cid}|/external|redis|running"]
            with self.assertRaisesRegex(ValueError, "已变化"):
                ops.handle("databaseMetrics", dict(id=cid, product="redis"))
            self.assertEqual(docker.call_count, 1)

    def test_docker_actions_validate_id_permissions_and_current_state(self):
        cid = "a" * 64
        with patch.object(ops.os, "geteuid", return_value=0), patch.object(ops, "docker") as docker:
            for action, state in (("start", "created"), ("start", "exited"), ("stop", "running"), ("restart", "running")):
                docker.return_value = cid + "|" + state + "|0|2"
                self.assertTrue(ops.handle("dockerContainerAction", dict(id=cid, action=action)))
                docker.assert_called_with(action, cid, timeout=100)
            for reply in (cid + "|paused|0|0", "b"*64 + "|running|0|0"):
                docker.reset_mock()
                docker.return_value = reply
                with self.assertRaisesRegex(ValueError, "已变化"):
                    ops.handle("dockerContainerAction", dict(id=cid, action="stop"))
                self.assertEqual(docker.call_count, 1)
                self.assertEqual(docker.call_args.args[0], "inspect")
            docker.reset_mock()
            for invalid in (cid[:12], "all", "--help", ""):
                with self.assertRaises(ValueError):
                    ops.handle("dockerContainerAction", dict(id=invalid, action="start"))
            with self.assertRaises(ValueError):
                ops.handle("dockerContainerAction", dict(id=cid, action="remove"))
            with patch.object(ops.os, "geteuid", return_value=1000), self.assertRaisesRegex(ValueError, "root"):
                ops.handle("dockerContainerAction", dict(id=cid, action="start"))
            docker.assert_not_called()

    def test_docker_list_and_combined_history(self):
        cid = "a" * 64
        with patch.object(ops, "docker", return_value=cid+"|web|web:v2|exited|Exited (1)|app") as docker:
            rows = ops.handle("containers", {})
            self.assertEqual(rows, [dict(id=cid, name="web", image="web:v2", state="exited", status="Exited (1)", project="app")])
            self.assertIn("--no-trunc", docker.call_args.args)
            docker.return_value = cid+"|exited|1|2"
            with patch.object(ops, "run", return_value="out\nerr\n") as run:
                self.assertEqual(ops.handle("logs", dict(id=cid, lines=100)),
                                 dict(lines=["out","err"], exit=1, restarts=2, running=False))
                self.assertTrue(run.call_args.kwargs["combined"])
                self.assertEqual(run.call_args.args[0][-3:], ["--tail","100",cid])

    def test_only_one_supervisor_instance_can_be_targeted(self):
        ctl = ["supervisorctl", "-c", "/etc/supervisord.conf"]
        name = "jobs:worker_02"
        with patch.object(ops, "supervisor_config", return_value=ctl[-1]), \
             patch.object(ops.os, "geteuid", return_value=0), patch.object(ops, "run") as run:
            for action, state in (("start", "STOPPED"), ("stop", "RUNNING"), ("restart", "RUNNING")):
                run.return_value = name + " " + state
                self.assertTrue(ops.handle("supervisorProcessAction", dict(process=name, action=action)))
                self.assertEqual(run.call_args.args[0], ctl + [action, name])
            run.reset_mock()
            with self.assertRaisesRegex(ValueError, "状态已变化"):
                ops.handle("supervisorProcessAction", dict(process=name, action="start"))
            run.assert_called_once_with(ctl + ["status", name], accepted=(0, 3))
            run.reset_mock()
            for target in ("all", "jobs:*", "jobs:", "a b", "-f", "jobs:foo:bar", "srv\n", ""):
                with self.assertRaises(ValueError):
                    ops.handle("supervisorProcessAction", dict(process=target, action="restart"))
                with self.assertRaises(ValueError):
                    ops.handle("supervisorLog", dict(process=target, stream="stdout"))
            with self.assertRaises(ValueError):
                ops.handle("supervisorProcessAction", dict(process=name, action="reload"))
            with patch.object(ops.os, "geteuid", return_value=1000), self.assertRaisesRegex(ValueError, "root"):
                ops.handle("supervisorProcessAction", dict(process=name, action="start"))
            run.assert_not_called()

    def test_bounded_supervisor_logs(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(ops, "run") as run:
            path = Path(folder) / "worker.log"
            path.write_bytes(b"a" * 70000 + b"end")
            result = ops.handle("supervisorLog", dict(process="web", stream="stdout", logFile=str(path)))
            self.assertEqual(len(result), 65536)
            self.assertTrue(result.endswith("end"))
            run.assert_not_called()
        with patch.object(ops, "supervisor_config", return_value="/etc/supervisord.conf"), \
             patch.object(ops, "run", return_value="one\ntwo\n") as run:
            for stream in ("stdout", "stderr"):
                self.assertEqual(ops.handle("supervisorLog", dict(process="web", stream=stream)), "one\ntwo")
                self.assertEqual(run.call_args.args[0], ["supervisorctl", "-c", "/etc/supervisord.conf", "tail", "-65536", "web", stream])
            run.side_effect = ops.CommandError(1, "web: ERROR (no log file)")
            self.assertEqual(ops.handle("supervisorLog", dict(process="web", stream="stderr")), "")
            with self.assertRaises(ValueError):
                ops.handle("supervisorLog", dict(process="web", stream="anything"))

    def test_supervisor_reload_applies_changes_without_daemon_restart(self):
        request = {"product": "supervisor", "action": "reload"}
        ctl = ["supervisorctl", "-c", "/etc/supervisor/supervisord.conf"]
        with patch.object(ops.os, "geteuid", return_value=0), \
             patch.object(ops, "service_status", return_value={"state": "running"}) as status, \
             patch.object(ops, "supervisor_config", return_value=ctl[-1]), patch.object(ops, "run") as run:
            self.assertTrue(ops.handle("serviceAction", request))
            self.assertEqual([call.args[0] for call in run.call_args_list], [ctl + ["reread"], ctl + ["update"]])
            run.reset_mock()
            run.side_effect = ops.CommandError(1, "invalid config")
            with self.assertRaisesRegex(ValueError, "invalid config"):
                ops.handle("serviceAction", request)
            run.assert_called_once_with(ctl + ["reread"])
            run.reset_mock()
            status.return_value = {"state": "stopped"}
            with self.assertRaisesRegex(ValueError, "状态已变化"):
                ops.handle("serviceAction", request)
            with self.assertRaisesRegex(ValueError, "未知"):
                ops.handle("serviceAction", {"product": "docker", "action": "reload"})
            with patch.object(ops.os, "geteuid", return_value=1000), self.assertRaisesRegex(ValueError, "root"):
                ops.handle("serviceAction", request)
            run.assert_not_called()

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
             patch.object(ops, "supervisor_log_paths", return_value={}), \
             patch.object(ops, "supervisor_sources", return_value={"web": "/etc/web.conf"}):
            self.assertEqual(ops.supervisor_services(), [
                dict(name="web", state="RUNNING", config="/etc/web.conf"),
                dict(name="worker", state="STOPPED", config="")])
            self.assertIn(3, run.call_args.kwargs["accepted"])


class SupervisorWrite(unittest.TestCase):
    text = "[program:pingpong]\ncommand=/opt/pingpong -listen :8080\ndirectory=/opt\nuser=devops\nstdout_logfile=/var/log/pingpong.log\n; 注释\n"

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.config = self.base / "supervisord.conf"
        self.config.write_text("[include]\nfiles=conf.d/*.conf\n")
        self.folder = self.base / "conf.d"
        self.folder.mkdir()
        self.file = self.folder / "pingpong.conf"
        for mock in (patch.object(ops, "supervisor_config", return_value=str(self.config)),
                     patch.object(ops.os, "geteuid", return_value=0)):
            mock.start()
            self.addCleanup(mock.stop)

    def write(self, **kw):
        return ops.handle("writeSupervisorConfig", {"text": self.text, **kw})

    def test_edit_selected_process_in_custom_file_preserves_path_permissions_and_comments(self):
        path = self.folder / "10-web.conf"
        target = {"process": "pingpong", "path": str(path)}
        path.write_bytes((self.text + "; keep\n").replace("\n", "\r\n").encode())
        path.chmod(0o640)
        original = ops.handle("readSupervisorConfig", target)
        self.assertEqual(original["text"].encode(), path.read_bytes())
        modified = original["text"].replace("\r\n", "\n").replace(":8080", ":9090")
        request = dict(target, revision=original["revision"], text=modified)
        with patch.object(ops, "run") as run:
            self.assertEqual(ops.handle("updateSupervisorConfig", request), dict(written=True, path=str(path)))
            run.assert_not_called()
        self.assertEqual(path.read_bytes(), modified.replace("\n", "\r\n").encode())
        self.assertEqual(path.stat().st_mode & 0o777, 0o640)
        self.assertFalse(self.file.exists())
        with self.assertRaisesRegex(ValueError, "已变化"):
            ops.handle("updateSupervisorConfig", request)

    def test_edit_rejects_unrelated_paths_and_invalid_or_unauthorized_changes(self):
        self.file.write_text(self.text)
        target = dict(process="pingpong", path=str(self.file))
        original = ops.handle("readSupervisorConfig", target)
        request = dict(target, revision=original["revision"], text=self.text + "startsecs=5\n")
        for change in [dict(process="other"), dict(path=str(self.config)), dict(path=str(self.base / "other"))]:
            with self.assertRaises(ValueError):
                ops.handle("readSupervisorConfig", dict(target, **change))
            with self.assertRaises(ValueError):
                ops.handle("updateSupervisorConfig", dict(request, **change))
        with patch.object(ops.os, "geteuid", return_value=1000), self.assertRaisesRegex(ValueError, "root"):
            ops.handle("updateSupervisorConfig", request)
        for text in ("", "[program:other]\ncommand=/bin/true", self.text + "broken\n",
                     self.text.replace("devops", "{{用户}}"), self.text.replace("user=devops", "")):
            with self.assertRaises(ValueError):
                ops.handle("updateSupervisorConfig", dict(request, text=text))
        self.assertEqual(self.file.read_text(), self.text)
        self.file.unlink()
        with self.assertRaises(ValueError):
            ops.handle("updateSupervisorConfig", request)
        self.assertFalse(self.file.exists())

    def test_edit_group_instance_without_overwriting_other_sections(self):
        self.file.write_text("[group:queue]\nprograms=web\n[program:web]\ncommand=/bin/true\n"
                             "process_name=%(program_name)s_%(process_num)02d\nnumprocs=2\n")
        target = dict(process="queue:web_01", path=str(self.file))
        original = ops.handle("readSupervisorConfig", target)
        request = dict(target, revision=original["revision"])
        with self.assertRaises(ValueError):
            ops.handle("updateSupervisorConfig", dict(request, text=original["text"].replace("programs=web", "programs=other")))
        edited = original["text"].replace("/bin/true", "/bin/false")
        ops.handle("updateSupervisorConfig", dict(request, text=edited))
        self.assertEqual(self.file.read_text(), edited)

    def test_writes_only_the_resolved_include_and_never_restarts(self):
        with patch.object(ops, "run") as run:
            self.assertEqual(self.write(), {"written": True, "path": str(self.file)})
            self.assertEqual(self.file.read_bytes(), self.text.encode())
            self.assertEqual(self.file.stat().st_mode & 0o777, 0o600)
            self.config.write_text("[include]\nfiles=%(here)s/conf.d/*.ini\n")
            self.assertEqual(self.write()["path"], str(self.file.with_suffix(".ini")))
            run.assert_not_called()

    def test_custom_filename_keeps_program_and_uses_include_suffix(self):
        for filename in ("10-api", "10-api.conf", "10-api.ini", "代理_01.conf"):
            path = self.folder / (filename.split(".")[0] + ".conf")
            self.assertEqual(self.write(filename=filename)["path"], str(path))
            self.assertEqual(path.read_text(), self.text)
            revision = self.write(filename=filename)["revision"]
            self.assertTrue(self.write(filename=filename, revision=revision)["written"])
            path.unlink()
        for filename in ("../api", "/tmp/api", "x\\y", ".hidden", "a.ini.conf", "x"*251, False):
            with self.assertRaisesRegex(ValueError, "文件名"):
                self.write(filename=filename)
        self.assertEqual(list(self.folder.iterdir()), [])

    def test_confirm_overwrite_only_if_unchanged(self):
        self.file.write_text(self.text + "; old")
        self.file.chmod(0o640)
        check = self.write()
        self.assertFalse(check["written"])
        self.assertEqual(self.file.read_text(), self.text + "; old")
        self.file.write_text(self.text + "; changed")
        with self.assertRaisesRegex(ValueError, "已变化"):
            self.write(revision=check["revision"])
        self.assertEqual(self.file.read_text(), self.text + "; changed")
        self.assertTrue(self.write(revision=self.write()["revision"])["written"])
        self.assertEqual(self.file.read_text(), self.text)
        self.assertEqual(self.file.stat().st_mode & 0o777, 0o640)
        self.assertEqual(list(self.folder.iterdir()), [self.file])

    def test_rejects_malformed_or_unsafe_writes(self):
        with patch.object(ops.os, "geteuid", return_value=1000), self.assertRaisesRegex(ValueError, "root"):
            self.write()
        for text in ["", self.text.replace("pingpong]", "../pingpong]"), self.text.replace("devops", "{{运行用户}}"),
                     self.text + "[program:second]\n", self.text.replace("directory=/opt", "directory=")]:
            with self.assertRaises(ValueError):
                self.write(text=text)
        for files in ["", "conf.d/*.ini conf.d/*.conf", "conf.d/*.txt", "missing/*.conf"]:
            self.config.write_text("[include]\nfiles=" + files)
            with self.assertRaises(ValueError):
                self.write()
        self.assertEqual(list(self.folder.iterdir()), [])

    def test_protects_other_programs_and_links(self):
        self.file.write_text(self.text + "[program:other]\n")
        with self.assertRaisesRegex(ValueError, "其他配置"):
            self.write()
        other = self.folder / "other.conf"
        self.file.rename(other)
        with self.assertRaisesRegex(ValueError, "同名程序"):
            self.write()
        other.write_text("[program:other]\n")
        self.file.symlink_to(other)
        with self.assertRaisesRegex(ValueError, "链接"):
            self.write()
        self.assertEqual(other.read_text(), "[program:other]\n")

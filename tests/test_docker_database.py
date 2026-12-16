import importlib.util
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("db", Path(__file__).resolve().parents[1] / "src/main/docker-database.py")
db = importlib.util.module_from_spec(spec)
spec.loader.exec_module(db)


class DockerDatabase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.addCleanup(os.umask, os.umask(0o077))
        for target, attr, value in [(db, "PROJECT_ROOT", self.root), (db, "ROOT_UID", os.geteuid())]:
            mock = patch.object(target, attr, value)
            mock.start()
            self.addCleanup(mock.stop)
        env = patch.dict(os.environ)
        env.start()
        self.addCleanup(env.stop)

    def test_deploy_then_reuse_data_and_password(self):
        compose = "services:\n  database:\n    image: postgres:17\n"
        with patch.object(db.subprocess, "run") as run, patch.object(db.subprocess, "check_output", return_value=""):
            db.manage_database("postgresql", "deploy", compose, "")
            project = self.root / "postgresql"
            password = (project / ".env").read_text()
            self.assertEqual((project / ".env").stat().st_mode & 0o777, 0o600)
            self.assertEqual((project / "compose.yaml").read_text(), compose)
            self.assertEqual(run.call_args_list[-2].args[0][-3:], ["-", "config", "--quiet"])
            self.assertEqual(run.call_args.args[0][-8:], ["up", "-d", "--no-build", "--no-recreate", "--wait", "--wait-timeout", "180", "database"])
            (project / "data").mkdir()
            (project / "data" / "PG_VERSION").write_text("17")
            db.manage_database("postgresql", "deploy", compose, "")
            self.assertEqual((project / ".env").read_text(), password)
            with self.assertRaisesRegex(SystemExit, "原镜像"):
                db.manage_database("postgresql", "deploy", compose.replace("17", "16"), "")

    def test_conflicting_container_is_never_replaced(self):
        with patch.object(db.subprocess, "run") as run, patch.object(db.subprocess, "check_output", return_value="existing"):
            with self.assertRaisesRegex(SystemExit, "已存在"):
                db.manage_database("redis", "deploy", "", "")
            self.assertEqual(run.call_count, 1)
            self.assertFalse((self.root / "redis" / ".env").exists())

    def test_removal_checks_identity_and_keeps_data(self):
        cid = "a" * 64
        with patch.object(db.subprocess, "run") as run, patch.object(db.subprocess, "check_output") as inspect:
            inspect.return_value = cid + " /external redis"
            with self.assertRaisesRegex(SystemExit, "刷新"):
                db.manage_database("redis", "remove", "", cid)
            run.assert_not_called()
            inspect.return_value = cid + " /termdesk-redis redis"
            db.manage_database("redis", "remove", "", cid)
            self.assertEqual([call.args[0][-2:] for call in run.call_args_list], [["stop", cid], ["rm", cid]])

    def test_validation_failure_preserves_manifest_and_does_not_start(self):
        project = self.root / "mysql"
        project.mkdir()
        original = project / "compose.yaml"
        original.write_text("existing")
        with patch.object(db.subprocess, "check_output", return_value=""), \
             patch.object(db.subprocess, "run", side_effect=[None, ValueError("invalid")]) as run:
            with self.assertRaisesRegex(ValueError, "invalid"):
                db.manage_database("mysql", "deploy", "broken", "")
            self.assertEqual(original.read_text(), "existing")
            self.assertEqual(run.call_count, 2)

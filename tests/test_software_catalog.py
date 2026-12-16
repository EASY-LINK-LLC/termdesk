import importlib.util
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("software", Path(__file__).resolve().parents[1] / "src/main/linux-software.py")
software = importlib.util.module_from_spec(spec)
spec.loader.exec_module(software)


class SoftwareCatalog(unittest.TestCase):
    def test_apt_policy_honors_candidate_and_installed_only_version(self):
        policy = """nginx:
  Installed: 1.25
  Candidate: 1.26
  Version table:
     1.26 500
 *** 1.25 100
        100 /var/lib/dpkg/status
     1.24 500
"""
        with patch.object(software, "query", side_effect=["nginx | 1.26 | mirror Packages\nnginx | 1.24 | mirror Packages", policy]):
            result = software.apt_packages(["nginx"])["nginx"]
        self.assertEqual(result, dict(installed="1.25", default="1.26", versions=[("1.26", "upgrade"), ("1.24", "downgrade")]))

    def test_docker_includes_compose_and_rejects_standalone_v1(self):
        def packages(names):
            info = {n: software.package_info() for n in names}
            info["docker.io"] = dict(installed="28.0", default="28.0", versions=[("28.0", "same")])
            info["docker-compose"] = dict(installed="", default="1.29", versions=[("1.29", "install")])
            return info
        with patch.object(software.shutil, "which", return_value=True), patch.object(software, "apt_packages", side_effect=packages):
            self.assertFalse(software.catalog("docker")["choices"])
        def with_plugin(names):
            info = packages(names)
            info["docker-compose-v2"] = dict(installed="", default="2.40", versions=[("2.40", "install")])
            return info
        with patch.object(software.shutil, "which", return_value=True), patch.object(software, "apt_packages", side_effect=with_plugin):
            choice = software.catalog("docker")["choices"][0]
        self.assertEqual(choice["packages"], {"docker.io": "28.0", "docker-compose-v2": "2.40"})
        self.assertEqual(choice["action"], "complete")

    @patch.object(software, "database_inventory", return_value={})
    def test_inventory_uses_installed_state_and_native_architecture(self, _db):
        patterns = dict.fromkeys(software.PRODUCTS, "never")
        patterns["nginx"] = "nginx(?:-core)?"
        rows = "nginx|1.26|arm64|installed\nnginx|1.25|i386|installed\nnginx-core|1.26|arm64|config-files\n"
        with patch.object(software.shutil, "which", return_value=True), patch.object(software, "query", side_effect=["arm64", rows]):
            inventory = software.inventory(patterns)
        self.assertEqual(inventory["manager"], "apt")
        self.assertEqual(inventory["products"]["nginx"], {"nginx": "1.26"})
        self.assertEqual(inventory["products"]["docker"], {})

    @patch.object(software, "database_inventory", return_value={})
    def test_rpm_inventory_preserves_nonzero_epoch(self, _db):
        patterns = dict.fromkeys(software.PRODUCTS, "never")
        patterns["nginx"] = "nginx"
        with patch.object(software.shutil, "which", side_effect=lambda name: name in ("rpm", "dnf")), \
             patch.object(software, "query", side_effect=["aarch64", "nginx|2:1.26-1|aarch64|installed"]):
            inventory = software.inventory(patterns)
        self.assertEqual(inventory["products"]["nginx"], {"nginx": "2:1.26-1"})

    def test_only_requested_products(self):
        self.assertEqual(set(software.PRODUCTS), {"docker", "nginx", "supervisor", "systemd"})
        with self.assertRaisesRegex(ValueError, "未知软件"):
            software.catalog("caddy")

    def test_inventory_lists_managed_and_external_containers_including_stopped(self):
        rows = "\n".join(["1|termdesk-mysql|mysql:8.4|running|mysql|Up 5 hours (healthy)|127.0.0.1:3306->3306/tcp",
                          "2|external|docker.io/library/postgres:17|exited||Exited (0)|",
                          "3|unrelated|registry.test:5000/redis:8|running||Up 1 hour|6379/tcp",
                          "4|cache|redis:8|running||Up 1 hour|6379/tcp"])
        with patch.object(software.shutil, "which", side_effect=lambda name: name=="docker"), patch.object(software, "query", return_value=rows):
            db = software.database_inventory()["containers"]
        self.assertEqual(db["mysql"][0]["ports"], "127.0.0.1:3306->3306/tcp")
        self.assertIn("(healthy)", db["mysql"][0]["status"])
        self.assertTrue(db["mysql"][0]["managed"])
        self.assertEqual(db["postgresql"][0]["state"], "exited")
        self.assertFalse(db["postgresql"][0]["managed"])
        self.assertEqual([c["name"] for c in db["redis"]], ["cache"])

    def test_inventory_does_not_wake_a_stopped_socket_activated_engine(self):
        with patch.object(software.os.path, "isdir", return_value=True), patch.object(software.shutil, "which", return_value=True), \
             patch.object(software, "query", side_effect=["active\n", "inactive\n"]) as query:
            self.assertIn("启动 Docker", software.database_inventory()["error"])
            self.assertTrue(all(call.args[0][0]=="systemctl" for call in query.call_args_list))

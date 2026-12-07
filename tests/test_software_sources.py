import importlib.util
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("sources", Path(__file__).resolve().parents[1] / "src/main/official-software.py")
sources = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sources)


class OfficialSources(unittest.TestCase):
    def test_empty_debian_cache_downloads_signed_indexes_then_reuses_them(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(sources, "official_key"), patch.object(sources, "run_source") as update:
            path = Path(tmp)
            options = sources.apt_source(path, "debian", "bookworm", "arm64", "docker")
            update.assert_called_once()
            self.assertIn("Dir::Etc::sourceparts=-", options)
            entries = (path / "official.list").read_text().splitlines()
            self.assertTrue(all("signed-by=" in entry and "https://" in entry for entry in entries))
            self.assertIn("https://download.docker.com/linux/debian", entries[-1])
            (path / "lists" / "debian_Packages.lz4").touch()
            sources.apt_source(path, "debian", "bookworm", "arm64", "docker")
            update.assert_called_once()

    def test_dnf_uses_only_generated_signed_repo_definitions(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            for distro in ("centos", "rocky"):
                opts = sources.rpm_source(path, distro, "9", "aarch64", "epel")
                self.assertIn("--disablerepo=*", opts)
                self.assertIn("--enablerepo=td-*", opts)
                repo = (path / "official.repo").read_text()
                self.assertIn("https://dl.fedoraproject.org/pub/epel/", repo)
                self.assertEqual(repo.count("gpgcheck=1"), 4)
                self.assertNotIn("skip_if_unavailable=1", repo)

    def test_confirmed_install_pins_versions_and_checks_compose(self):
        with patch.object(sources, "prepare_official", return_value=("apt", ["-o", "Dir::Etc::sourceparts=-"])), patch.object(sources.subprocess, "run") as run:
            sources.install_official("docker", "apt", {"docker-ce": "5:29.0", "docker-compose-plugin": "2.40"}, True)
            args = run.call_args_list[0].args[0]
            self.assertIn("-y", args)
            self.assertIn("--allow-downgrades", args)
            self.assertEqual(args[-2:], ["docker-ce=5:29.0", "docker-compose-plugin=2.40"])
            self.assertEqual(run.call_args_list[1].args[0], ["docker","compose","version"])

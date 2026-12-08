import importlib.util
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("nginx", Path(__file__).resolve().parents[1] / "src/main/linux-nginx.py")
nginx = importlib.util.module_from_spec(spec)
spec.loader.exec_module(nginx)


class NginxManagement(unittest.TestCase):
    def test_dump_expands_includes_in_context(self):
        dump = """# configuration file /etc/nginx/nginx.conf:
worker_processes auto;
events {}
stream { server { listen 53; } }
http { include sites-enabled/*; }
# configuration file /etc/nginx/sites-enabled/example:
server {
    server_name example.test www.example.test;
    listen 443 ssl; listen [::]:443 ssl;
    location / { include snippets/proxy.conf; }
}
server { listen 80 default_server; root "/var/www/a b"; }
# configuration file /etc/nginx/snippets/proxy.conf:
# server { listen 9999; }
proxy_pass http://backend/${uri};
add_header Example 'a; b { c }';
"""
        result = nginx.parse_dump(dump)
        self.assertEqual(result["workers"], "auto")
        self.assertNotIn("proxy_pass", result["text"])
        api, default = result["sites"]
        self.assertEqual(api["names"], ["example.test", "www.example.test"])
        self.assertEqual(api["listen"], ["443/tcp"])
        self.assertEqual(api["proxies"], ["http://backend/${uri}"])
        self.assertEqual(api["file"], "/etc/nginx/sites-enabled/example")
        self.assertTrue(default["default"])
        self.assertEqual(default["roots"], ["/var/www/a b"])

    def test_empty_http_and_unreadable_config_are_distinct(self):
        self.assertEqual(nginx.parse_dump("# configuration file /etc/nginx/nginx.conf:\nevents {}\n")["sites"], [])
        with self.assertRaises(ValueError):
            nginx.parse_dump("")

    def test_systemd_refuses_restart_if_config_is_invalid(self):
        with patch.object(nginx.shutil, "which", return_value="/usr/sbin/nginx"), \
             patch.object(nginx, "service", return_value=("systemd", "running", "/usr/sbin/nginx -c /etc/custom.conf")), \
             patch.object(nginx, "master_commands", return_value=[]), patch.object(nginx.os, "geteuid", return_value=0), \
             patch.object(nginx, "run", side_effect=ValueError("invalid directive")) as run:
            for action in ["restart", "reload"]:
                with self.assertRaisesRegex(ValueError, "invalid directive"):
                    nginx.operation("nginxAction", {"action": action})
                run.assert_called_once_with(["/usr/sbin/nginx", "-c", "/etc/custom.conf", "-t"])
                run.reset_mock()

    def test_systemd_dispatch_is_limited_to_nginx(self):
        with patch.object(nginx.shutil, "which", return_value="/usr/sbin/nginx"), \
             patch.object(nginx, "service", return_value=("systemd", "running", "")), \
             patch.object(nginx, "master_commands", return_value=[]), patch.object(nginx.os, "geteuid", return_value=0), \
             patch.object(nginx, "run") as run:
            nginx.operation("nginxAction", {"action": "reload"})
            self.assertEqual([call.args[0] for call in run.call_args_list],
                             [["/usr/sbin/nginx", "-t"], ["systemctl", "reload", "nginx.service"]])
            run.reset_mock()
            for invalid in ("start", "reload ssh", "enable"):
                with self.assertRaises(ValueError):
                    nginx.operation("nginxAction", {"action": invalid})
            run.assert_not_called()

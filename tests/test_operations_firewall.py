import importlib.util
import os
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("ops", Path(__file__).resolve().parents[1] / "src/main/linux-operations.py")
ops = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ops)


class FirewallOperations(unittest.TestCase):
    @patch.object(ops, "firewall_manager", return_value="firewalld")
    def test_change_selected_zone_target(self, _manager):
        data = dict(zone="work", previous="default", target="DROP", confirmReload=True)
        zone = ["firewall-cmd", "--zone=work"]
        live = "work (active)\n  target: "
        with patch.object(ops, "run", side_effect=["running", live+"default", "default", "", "", live+"DROP"]) as run:
            self.assertEqual(ops.handle("setZoneTarget", data), {"target": "DROP"})
            self.assertEqual([call.args[0] for call in run.call_args_list], [
                ["firewall-cmd", "--state"], zone+["--list-all"], zone+["--permanent", "--get-target"],
                zone+["--permanent", "--set-target=DROP"], ["firewall-cmd", "--reload"], zone+["--list-all"]])
        with patch.object(ops, "run", side_effect=["running", live+"ACCEPT", "ACCEPT"]) as run:
            with self.assertRaisesRegex(ValueError, "已变化"):
                ops.handle("setZoneTarget", data)
            self.assertEqual(run.call_count, 3)
        with patch.object(ops, "run", side_effect=["running", live+"default", "DROP", ValueError("timeout")]) as run:
            with self.assertRaisesRegex(ValueError, "永久策略已保存"):
                ops.handle("setZoneTarget", data)
            self.assertEqual(run.call_args.args[0], ["firewall-cmd", "--reload"])
        with patch.object(ops, "run", side_effect=["running", live+"DROP", "DROP"]) as run:
            self.assertEqual(ops.handle("setZoneTarget", data), {"target": "DROP"})
            self.assertEqual(run.call_count, 3)

    def test_zone_target_requires_valid_selection_and_reload_confirmation(self):
        data = dict(zone="public", previous="ACCEPT", target="default", confirmReload=True)
        with patch.object(ops, "run") as run:
            for change in ({"zone": "public;invalid"}, {"target": "CONTINUE"}, {"confirmReload": False}):
                with self.assertRaisesRegex(ValueError, "重新确认"):
                    ops.handle("setZoneTarget", dict(data, **change))
            with patch.object(ops, "firewall_manager", return_value="ufw"), self.assertRaisesRegex(ValueError, "firewalld"):
                ops.handle("setZoneTarget", data)
            run.assert_not_called()

    def test_manager(self):
        for distro, expected in (("ubuntu", "ufw"), ("debian", "ufw"), ("rocky", "firewalld"), ("centos", "firewalld")):
            with self.subTest(distro=distro), patch.object(ops.shutil, "which", return_value=True), patch.object(ops, "contents", return_value="ID=" + distro):
                self.assertEqual(ops.firewall_manager(), expected)
        with patch.object(ops.shutil, "which", side_effect=lambda cmd: cmd == "firewall-cmd"):
            self.assertEqual(ops.firewall_manager(), "firewalld")

    @patch.dict(os.environ, SSH_CONNECTION="192.0.2.1 10000 192.0.2.2 22")
    @patch.object(ops, "firewall_manager", return_value="firewalld")
    def test_read_and_apply(self, _manager):
        status = "public (active)\n  target: default\n  ports: 443/tcp"
        rule = dict(port=443, action="allow", protocol="tcp", source="192.0.2.1", note="")
        data = dict(manager="firewalld", zone="public", rules=[rule])
        with patch.object(ops, "run", side_effect=["running", status, "", ""]) as run:
            self.assertEqual(ops.handle("apply", data)["done"], 1)
            calls = [args[0][0] for args in run.call_args_list]
            self.assertEqual(calls[:2], [["firewall-cmd", "--state"], ["firewall-cmd", "--list-all"]])
            self.assertIn("--zone=public", calls[2])
            self.assertIn('source address="192.0.2.1" port port="443" protocol="tcp" accept', calls[2][-1])
            self.assertEqual(calls[3], calls[2] + ["--permanent"])
        with patch.object(ops, "run", side_effect=["running", status]) as run:
            with self.assertRaisesRegex(ValueError, "区域已变化"):
                ops.handle("apply", dict(data, zone="home"))
            self.assertEqual(run.call_count, 2)
        with patch.object(os, "geteuid", return_value=0), patch.object(ops, "run", side_effect=[
                ops.CommandError(252, "not running"), "public", status]):
            offline = ops.handle("firewall", {})
            self.assertIs(offline["active"], False)
            self.assertEqual(offline["zone"], "public")
            self.assertEqual(offline["zoneStatus"], status)

    @patch.dict(os.environ, SSH_CONNECTION="192.0.2.8 50000 192.0.2.42 32221")
    @patch.object(os, "geteuid", return_value=0)
    def test_inactive_ufw_protects_actual_ssh_before_start(self, _uid):
        fw = dict(active=False, manager="ufw", port=32221, peer="192.0.2.8")
        rule = dict(direction="in", action="allow", protocol="tcp", port=443, source="0.0.0.0/0", note="")
        data = dict(manager="ufw", enable=True, token="a"*64, rules=[rule])
        events = []
        def run(args, *unused):
            events.append(args)
            return ""
        with patch.object(ops, "contents", return_value=""), patch.object(ops, "firewall_status", side_effect=[fw, fw, dict(fw, active=True)]), patch.object(
                ops, "run", side_effect=run), patch.object(ops, "arm_rollback", side_effect=lambda *args: events.append("armed")):
            self.assertEqual(ops.handle_request("apply", data), dict(done=1, error=""))
        self.assertEqual(events[-3:], [
            ["ufw", "prepend", "allow", "in", "proto", "tcp", "from", "192.0.2.8", "to", "192.0.2.42", "port", "32221"],
            "armed", ["ufw", "--force", "enable"]])
        with patch.object(ops, "firewall_status", return_value=fw), patch.object(ops, "run") as command:
            with self.assertRaisesRegex(ValueError, "SSH"):
                ops.handle_request("apply", dict(data, rules=[rule,dict(rule, action="deny", port=32221)]))
            command.assert_not_called()
            with self.assertRaisesRegex(ValueError, "重新审查"):
                ops.handle_request("apply", dict(data, enable=False))
            command.assert_not_called()

    def test_existing_ufw_allow_must_cover_the_peer_and_win_in_rule_order(self):
        peer, local = map(ops.ipaddress.ip_address, ("192.0.2.10", "192.0.2.42"))
        prefix = "-A ufw-user-input -p tcp --dport 32221 "
        for rules, expected in [
                ([prefix + "-j ACCEPT"], True),
                ([prefix + "-s 192.0.2.0/24 -j ACCEPT"], True),
                ([prefix + "-s 198.51.100.8 -j ACCEPT"], False),
                ([prefix + "-j DROP", prefix + "-j ACCEPT"], False),
                ([prefix + "-i eth2 -j ACCEPT"], False)]:
            with self.subTest(rules=rules), patch.object(ops, "contents", return_value="\n".join(rules)):
                self.assertEqual(ops.ufw_allows_ssh(peer, local, 32221), expected)

    def test_outbound_ufw_uses_remote_destination(self):
        fw = dict(active=True, manager="ufw", port=22)
        rule = dict(direction="out", action="deny", protocol="tcp", port=22, source="192.0.2.1", note="")
        with patch.object(ops, "firewall_status", return_value=fw), patch.object(ops, "run") as run:
            self.assertEqual(ops.handle("apply", dict(manager="ufw", rules=[rule]))["done"], 1)
            run.assert_called_once_with(["ufw", "deny", "out", "proto", "tcp", "from", "0.0.0.0/0",
                                         "to", "192.0.2.1", "port", "22"])
            with self.assertRaisesRegex(ValueError, "SSH"):
                ops.handle("apply", dict(rules=[dict(rule, direction="in")]))

    def test_firewalld_outbound_scope_and_persistence(self):
        info = "td-host-out (active)\n  ingress-zones: HOST\n  egress-zones: ANY\n  target: CONTINUE"
        fw = dict(active=True, manager="firewalld", zone="public", port=22)
        rule = dict(direction="out", action="deny", protocol="udp", port=53, source="192.0.2.0/24", note="")
        with patch.object(ops, "firewall_status", return_value=fw), patch.object(
                ops, "run", side_effect=["td-host-out", info, "td-host-out", info, "", ""]) as run:
            self.assertEqual(ops.handle("apply", dict(manager="firewalld", zone="public", rules=[rule]))["done"], 1)
            commands = [c.args[0] for c in run.call_args_list]
            self.assertIn("--policy=td-host-out", commands[-2])
            self.assertIn('destination address="192.0.2.0/24"', commands[-2][-1])
            self.assertEqual(commands[-1], commands[-2] + ["--permanent"])
        with patch.object(ops, "run", side_effect=["td-host-out", info.replace("HOST", "internal")]):
            with self.assertRaisesRegex(ValueError, "作用范围"):
                ops.prepare_outbound_policy(True)

    def test_first_use_requires_reload_consent(self):
        with patch.object(ops, "run", side_effect=["", ""]) as run:
            with self.assertRaisesRegex(ValueError, "需要重载"):
                ops.prepare_outbound_policy(False)
            self.assertEqual(run.call_count, 2)
        calls = []
        def run(args):
            calls.append(args)
            if any(arg.startswith("--new-policy-from-file=") for arg in args):
                xml = Path(args[2].split("=", 1)[1]).read_text()
                self.assertIn('<ingress-zone name="HOST"/>', xml)
                self.assertIn('<egress-zone name="ANY"/>', xml)
            if args[-1] == "--get-policies" and len(calls) > 4:
                return "td-host-out"
            if args[-1].startswith("--info-policy="):
                return "td-host-out\n  ingress-zones: HOST\n  egress-zones: ANY\n  target: CONTINUE"
            return ""
        with patch.object(ops, "run", side_effect=run):
            ops.prepare_outbound_policy(True)
        self.assertEqual(calls[3], ["firewall-cmd", "--reload"])

    def test_all_protocols_keep_the_port_and_ssh_guard(self):
        rule = dict(direction="in", action="allow", protocol="all", port=22, source="192.0.2.1", note="")
        for manager in ("ufw", "firewalld"):
            with self.subTest(manager=manager):
                fw = dict(manager=manager, active=True, port=22, peer=rule["source"])
                data = dict(manager=manager, rules=[rule])
                if manager == "firewalld":
                    data["zone"] = fw["zone"] = "public"
                with patch.object(ops, "firewall_status", return_value=fw), patch.object(ops, "run") as run:
                    self.assertEqual(ops.handle("apply", data), dict(done=1, error=""))
                    if manager == "ufw":
                        run.assert_called_once_with(["ufw", "allow", "in", "from", "192.0.2.1", "to", "0.0.0.0/0", "port", "22"])
                    else:
                        expected = []
                        for proto in ("tcp", "udp", "sctp", "dccp"):
                            rich = 'rule family="ipv4" source address="192.0.2.1" port port="22" protocol="{}" accept'.format(proto)
                            args = ["firewall-cmd", "--zone=public", "--add-rich-rule=" + rich]
                            expected.extend([args, args + ["--permanent"]])
                        self.assertEqual([call.args[0] for call in run.call_args_list], expected)
                    run.reset_mock()
                    with self.assertRaisesRegex(ValueError, "SSH"):
                        ops.handle("apply", dict(data, rules=[dict(rule, action="deny")]))
                    run.assert_not_called()

    def test_all_protocols_partial_failure_keeps_logical_rule_for_retry(self):
        fw = dict(manager="firewalld", zone="public", active=True, port=22)
        rule = dict(action="allow", protocol="all", port=22, source="192.0.2.1", note="")
        with patch.object(ops, "firewall_status", return_value=fw), patch.object(
                ops, "run", side_effect=["", "", ValueError("failed")]):
            result = ops.handle("apply", dict(manager="firewalld", zone="public", rules=[rule]))
        self.assertEqual(result["done"], 0)
        self.assertIn("1/4 个协议，UDP 失败", result["error"])

    def test_address_list_scopes_and_ssh_guard(self):
        rule = dict(direction="in", action="deny", protocol="tcp", port=None, source="192.0.2.0/24",
                    iface="eth1", blocklist=True, note="")
        fw = dict(manager="ufw", active=True, port=22, peer="198.51.100.5")
        with patch.object(ops, "firewall_status", return_value=fw), patch.object(
                ops.socket, "if_nameindex", return_value=[(2,"eth1")]), patch.object(ops,"run") as run:
            self.assertEqual(ops.handle("apply", dict(rules=[rule]))["done"], 1)
            run.assert_called_once_with(["ufw", "prepend", "deny", "in", "on", "eth1", "from", "192.0.2.0/24", "to", "0.0.0.0/0"])
            with self.assertRaisesRegex(ValueError,"SSH"):
                ops.handle("apply", dict(rules=[dict(rule,source="198.51.100.0/24")]))
            with self.assertRaisesRegex(ValueError,"网卡"):
                ops.handle("apply", dict(rules=[dict(rule,iface="eth9")]))
        del rule["iface"]
        rule["zone"]="work"
        fw.update(manager="firewalld",zone="public")
        for port, suffix in ((None, 'drop'), (443, 'port port="443" protocol="tcp" drop')):
            with patch.object(ops, "firewall_status", return_value=fw), patch.object(
                    ops,"run",side_effect=["public work","",""]) as run:
                self.assertEqual(ops.handle("apply",dict(manager="firewalld",zone="public",rules=[dict(rule,port=port)]))["done"], 1)
                args=run.call_args_list[1].args[0]
                self.assertEqual(args,["firewall-cmd","--zone=work",
                    '--add-rich-rule=rule priority="-10" family="ipv4" source address="192.0.2.0/24" '+suffix])
                self.assertEqual(run.call_args_list[2].args[0],args+["--permanent"])


if __name__ == "__main__":
    unittest.main()

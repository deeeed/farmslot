#!/usr/bin/env python3
import importlib.util
import json
import sys
import tempfile
import unittest
from pathlib import Path


SCRIPT = Path(__file__).resolve().parents[1] / "bulk-resolve-retros.py"
SPEC = importlib.util.spec_from_file_location("bulk_resolve_retros", SCRIPT)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


def write_run(runs_dir: Path, run_id: str, decision: dict, status: str = "done") -> dict:
    run = {"id": run_id, "status": status, "flowType": "pr-complete", "project": "p", "decisions": [decision]}
    (runs_dir / f"{run_id}.json").write_text(json.dumps(run))
    return run


class BulkResolveRetrosTest(unittest.TestCase):
    def run_main(self, argv, runs_dir: Path, digest_dir: Path):
        calls = []

        def fake_resolve(run_id, decision_id, dry_run, *, action_id=MODULE.DEFAULT_ACTION_ID):
            calls.append((run_id, decision_id, dry_run, action_id))
            return True, "ok"

        original = (MODULE.RUNS_DIR, MODULE.DIGEST_DIR, MODULE.resolve_one, sys.argv)
        MODULE.RUNS_DIR, MODULE.DIGEST_DIR, MODULE.resolve_one = runs_dir, digest_dir, fake_resolve
        sys.argv = ["bulk-resolve-retros.py", *argv]
        try:
            code = MODULE.main()
        finally:
            MODULE.RUNS_DIR, MODULE.DIGEST_DIR, MODULE.resolve_one, sys.argv = original
        return code, calls

    def test_plan_mode_resolves_only_matching_decisions_with_a_recorded_destination(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            runs = root / "runs"
            runs.mkdir()
            matching = {"id": "dec-match", "type": "retrospective", "resolvedAt": None, "payload": {"outcome": "success"}}
            drifted = {"id": "dec-drift", "type": "retrospective", "resolvedAt": None, "payload": {"outcome": "success"}}
            undecided = {"id": "dec-nodest", "type": "retrospective", "resolvedAt": None, "payload": {}}
            active = {"id": "dec-active", "type": "retrospective", "resolvedAt": None, "payload": {}}
            resolved = {"id": "dec-done", "type": "retrospective", "resolvedAt": "2026-09-16T00:00:00Z", "payload": {}}
            write_run(runs, "run-match", matching)
            write_run(runs, "run-drift", drifted)
            write_run(runs, "run-nodest", undecided)
            write_run(runs, "run-active", active, status="monitoring")
            write_run(runs, "run-done", resolved)
            plan = {
                "version": 1,
                "decisions": [
                    {"runId": "run-match", "decisionId": "dec-match", "decisionHash": MODULE.decision_hash(matching), "destination": "lib:review/antipatterns.md"},
                    # Audited hash captured before the decision changed on disk.
                    {"runId": "run-drift", "decisionId": "dec-drift", "decisionHash": "0" * 64, "destination": "lib:review/antipatterns.md"},
                    {"runId": "run-nodest", "decisionId": "dec-nodest", "decisionHash": MODULE.decision_hash(undecided)},
                    {"runId": "run-active", "decisionId": "dec-active", "decisionHash": MODULE.decision_hash(active), "destination": "lib:x"},
                    {"runId": "run-done", "decisionId": "dec-done", "decisionHash": MODULE.decision_hash(resolved), "destination": "lib:x"},
                    {"runId": "run-missing", "decisionId": "dec-missing", "decisionHash": "1" * 64, "destination": "lib:x"},
                ],
            }
            plan_path = root / "plan.json"
            plan_path.write_text(json.dumps(plan))
            receipt = root / "receipt.jsonl"

            code, calls = self.run_main(
                ["--from-plan", str(plan_path), "--dry-run", "--receipt", str(receipt), "--reason", "test"],
                runs,
                root / "digest",
            )
            self.assertEqual(code, 0)
            self.assertEqual(calls, [("run-match", "dec-match", True, "batch-extracted")])
            rows = [json.loads(line) for line in receipt.read_text().splitlines()]
            outcomes = {(row["runId"], row["decisionId"]): (row["status"], row["reason"]) for row in rows}
            self.assertEqual(outcomes[("run-match", "dec-match")], ("DRY", "test"))
            self.assertEqual(outcomes[("run-drift", "dec-drift")], ("SKIP", "changed-since-audit"))
            self.assertEqual(outcomes[("run-nodest", "dec-nodest")], ("SKIP", "no-recorded-destination"))
            self.assertEqual(outcomes[("run-active", "dec-active")], ("SKIP", "run-active:monitoring"))
            self.assertEqual(outcomes[("run-done", "dec-done")], ("SKIP", "already-resolved-or-missing"))
            self.assertEqual(outcomes[("run-missing", "dec-missing")], ("SKIP", "run-missing"))
            self.assertEqual(rows[0]["actionId"], "batch-extracted")
            self.assertEqual(rows[0]["destination"], "lib:review/antipatterns.md")
            self.assertTrue(all(row["dryRun"] for row in rows))

    def test_plan_rejects_malformed_rows(self):
        with self.assertRaises(ValueError):
            MODULE._snapshot_rows({"version": 1, "decisions": [{"runId": "a", "decisionId": "b", "decisionHash": "zz"}]}, require_destination=True)
        with self.assertRaises(ValueError):
            MODULE._snapshot_rows({"version": 1, "decisions": [{"runId": "a", "decisionId": "b", "decisionHash": "0" * 64, "destination": " "}]}, require_destination=True)

    def test_digest_mode_skips_changed_decisions_without_a_destination_requirement(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            runs = root / "runs"
            runs.mkdir()
            decision = {"id": "dec-1", "type": "retrospective", "resolvedAt": None, "payload": {}}
            write_run(runs, "run-1", decision)
            digest = root / "2026-09-16-p.md"
            digest.write_text("# digest")
            digest.with_suffix(".json").write_text(json.dumps({
                "version": 1,
                "decisions": [{"runId": "run-1", "decisionId": "dec-1", "decisionHash": MODULE.decision_hash(decision)}],
            }))
            code, calls = self.run_main(["--from-digest", str(digest), "--dry-run"], runs, root / "digest")
            self.assertEqual(code, 0)
            self.assertEqual(calls, [("run-1", "dec-1", True, "batch-extracted")])

            code, calls = self.run_main(
                ["--from-digest", str(digest), "--action", "dismiss", "--dry-run"],
                runs,
                root / "digest",
            )
            self.assertEqual(code, 0)
            self.assertEqual(calls, [("run-1", "dec-1", True, "dismiss")])

            (runs / "run-1.json").write_text(json.dumps({**json.loads((runs / "run-1.json").read_text()), "decisions": [{**decision, "payload": {"outcome": "changed"}}]}))
            code, calls = self.run_main(["--from-digest", str(digest), "--dry-run"], runs, root / "digest")
            self.assertEqual(code, 0)
            self.assertEqual(calls, [])

    def test_all_pending_refuses_live_batch_extracted_without_plan(self):
        from unittest import mock

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            runs = root / "runs"
            runs.mkdir()
            write_run(runs, "run-1", {"id": "dec-1", "type": "retrospective", "resolvedAt": None, "payload": {}})
            fake_target = {"transport": "cli", "cli_cmd": ["/usr/local/bin/farmslot"], "args": [], "label": "test"}
            with (
                mock.patch.object(MODULE, "_resolve_transport_target", return_value=(fake_target, None)),
                mock.patch.object(MODULE, "preflight_gateway", return_value=(True, "test")),
            ):
                code, calls = self.run_main(["--all-pending"], runs, root / "digest")
                self.assertEqual(code, 2)
                self.assertEqual(calls, [])

                code, calls = self.run_main(["--all-pending", "--action", "dismiss"], runs, root / "digest")
                self.assertEqual(code, 0)
                self.assertEqual(calls, [("run-1", "dec-1", False, "dismiss")])

            code, calls = self.run_main(["--all-pending", "--dry-run"], runs, root / "digest")
            self.assertEqual(code, 0)
            self.assertEqual(calls, [("run-1", "dec-1", True, "batch-extracted")])

    def test_resolve_cli_cmd_prefers_checkout_over_path_and_supports_cdp_fallback(self):
        import os
        from unittest import mock

        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("FARMSLOT_CLI", None)
            os.environ.pop("FARMSLOT_BULK_RESOLVE_TRANSPORT", None)
            with mock.patch.object(MODULE.shutil, "which", return_value="/opt/homebrew/bin/farmslot"):
                cmd = MODULE._resolve_cli_cmd()
                self.assertEqual(cmd, ["node", str(MODULE.LOCAL_CLI_BIN)])

        with mock.patch.dict(os.environ, {"FARMSLOT_CLI": "/usr/local/bin/farmslot"}, clear=False):
            os.environ.pop("FARMSLOT_GATEWAY", None)
            os.environ.pop("FARMSLOT_GATEWAY_PROFILE", None)
            os.environ.pop("GW_URL", None)
            os.environ.pop("FARMSLOT_BULK_RESOLVE_TRANSPORT", None)
            ok, detail = MODULE.resolve_one("run-1", "dec-1", dry_run=True)
            self.assertTrue(ok)
            self.assertIn("/usr/local/bin/farmslot --json rpc run.resolveDecision", detail)
            self.assertIn('"actionId": "batch-extracted"', detail)
            self.assertNotIn("--url", detail)

            ok, dismiss_detail = MODULE.resolve_one("run-1", "dec-1", dry_run=True, action_id="dismiss")
            self.assertTrue(ok)
            self.assertIn('"actionId": "dismiss"', dismiss_detail)

        with mock.patch.dict(
            os.environ,
            {"FARMSLOT_CLI": "/usr/local/bin/farmslot", "FARMSLOT_GATEWAY": "ws://macpro.local:7801/ws"},
            clear=False,
        ):
            os.environ.pop("FARMSLOT_GATEWAY_PROFILE", None)
            os.environ.pop("FARMSLOT_BULK_RESOLVE_TRANSPORT", None)
            ok, detail = MODULE.resolve_one("run-1", "dec-1", dry_run=True)
            self.assertTrue(ok)
            self.assertIn("--url ws://macpro.local:7801/ws rpc run.resolveDecision", detail)

        with mock.patch.dict(
            os.environ,
            {"FARMSLOT_BULK_RESOLVE_TRANSPORT": "cdp", "FARMSLOT_GATEWAY": "ws://localhost:7801"},
            clear=False,
        ):
            ok, detail = MODULE.resolve_one("run-1", "dec-1", dry_run=True)
            self.assertTrue(ok)
            self.assertIn("cdp.mjs gateway run.resolveDecision", detail)

    def test_profile_selection_validates_url_and_pins_gateway_for_batch(self):
        import os
        from unittest import mock

        profiles = {
            "active": "primary",
            "gateways": [
                {"name": "primary", "url": "ws://macpro.local:7801/ws", "active": True},
                {"name": "automation", "url": "ws://macpro.local:7801/ws", "active": False},
            ],
        }

        # Explicit FARMSLOT_GATEWAY_PROFILE targets --gateway <name>, not --url, even when URLs collide.
        with mock.patch.dict(
            os.environ,
            {
                "FARMSLOT_CLI": "/usr/local/bin/farmslot",
                "FARMSLOT_GATEWAY_PROFILE": "automation",
                "FARMSLOT_GATEWAY": "ws://macpro.local:7801/ws/",
            },
            clear=False,
        ):
            os.environ.pop("FARMSLOT_BULK_RESOLVE_TRANSPORT", None)
            with mock.patch.object(MODULE, "_list_cli_profiles", return_value=(profiles, None)):
                target, err = MODULE._resolve_transport_target(pin=True)
                self.assertIsNone(err)
                self.assertEqual(target["args"], ["--gateway", "automation"])
                ok, detail = MODULE.resolve_one("run-1", "dec-1", dry_run=True, target=target)
                self.assertTrue(ok)
                self.assertIn("--gateway automation rpc run.resolveDecision", detail)
                self.assertNotIn("--url", detail)

        # Conflicting FARMSLOT_GATEWAY and FARMSLOT_GATEWAY_PROFILE is rejected.
        with mock.patch.dict(
            os.environ,
            {
                "FARMSLOT_CLI": "/usr/local/bin/farmslot",
                "FARMSLOT_GATEWAY_PROFILE": "automation",
                "FARMSLOT_GATEWAY": "ws://other-host:7777",
            },
            clear=False,
        ):
            os.environ.pop("FARMSLOT_BULK_RESOLVE_TRANSPORT", None)
            with mock.patch.object(MODULE, "_list_cli_profiles", return_value=(profiles, None)):
                target, err = MODULE._resolve_transport_target(pin=True)
                self.assertIsNone(target)
                self.assertIn("does not match", err)

        # Unspecified target resolves through CLI status first and pins the matching active profile.
        with mock.patch.dict(os.environ, {"FARMSLOT_CLI": "/usr/local/bin/farmslot"}, clear=False):
            os.environ.pop("FARMSLOT_GATEWAY_PROFILE", None)
            os.environ.pop("FARMSLOT_GATEWAY", None)
            os.environ.pop("GW_URL", None)
            os.environ.pop("FARMSLOT_BULK_RESOLVE_TRANSPORT", None)
            with (
                mock.patch.object(
                    MODULE,
                    "_probe_cli_status",
                    return_value=(True, "default CLI target", {"url": "ws://macpro.local:7801/ws", "reachable": True}),
                ),
                mock.patch.object(MODULE, "_list_cli_profiles", return_value=(profiles, None)),
            ):
                target, err = MODULE._resolve_transport_target(pin=True)
                self.assertIsNone(err)
                self.assertEqual(target["args"], ["--gateway", "primary"])
                self.assertEqual(target["pinned_url"], "ws://macpro.local:7801/ws")

        # Worker/sandbox GW_URL delegates to the CLI without --url so stored-profile enforcement holds.
        with mock.patch.dict(
            os.environ,
            {"FARMSLOT_CLI": "/usr/local/bin/farmslot", "GW_URL": "ws://127.0.0.1:7899/ws"},
            clear=False,
        ):
            os.environ.pop("FARMSLOT_GATEWAY_PROFILE", None)
            os.environ.pop("FARMSLOT_GATEWAY", None)
            os.environ.pop("FARMSLOT_BULK_RESOLVE_TRANSPORT", None)
            with mock.patch.object(
                MODULE,
                "_probe_cli_status",
                return_value=(True, "default CLI target", {"url": "ws://127.0.0.1:7899/ws", "reachable": True}),
            ):
                target, err = MODULE._resolve_transport_target(pin=True)
                self.assertIsNone(err)
                self.assertEqual(target["args"], [])

        # Query-routing URL returned by CLI preflight is preserved verbatim for routing while redacted in labels.
        with mock.patch.dict(os.environ, {"FARMSLOT_CLI": "/usr/local/bin/farmslot"}, clear=False):
            os.environ.pop("FARMSLOT_GATEWAY_PROFILE", None)
            os.environ.pop("FARMSLOT_GATEWAY", None)
            os.environ.pop("GW_URL", None)
            os.environ.pop("FARMSLOT_BULK_RESOLVE_TRANSPORT", None)
            with (
                mock.patch.object(
                    MODULE,
                    "_probe_cli_status",
                    return_value=(
                        True,
                        "default CLI target",
                        {"url": "wss://user:pass@proxy.example.com/ws?farm=staging", "reachable": True},
                    ),
                ),
                mock.patch.object(MODULE, "_list_cli_profiles", return_value=({"active": None, "gateways": []}, None)),
            ):
                target, err = MODULE._resolve_transport_target(pin=True)
                self.assertIsNone(err)
                self.assertEqual(target["args"], ["--url", "wss://proxy.example.com/ws?farm=staging"])
                self.assertNotIn("pass", target["label"])
                self.assertNotIn("user:", target["label"])

        # Mid-batch profile URL change is rejected before calling RPC.
        pinned_target = {
            "transport": "cli",
            "cli_cmd": ["/usr/local/bin/farmslot"],
            "args": ["--gateway", "automation"],
            "profile": "automation",
            "pinned_url": "ws://macpro.local:7801/ws",
            "url": "ws://macpro.local:7801/ws",
            "label": "profile 'automation' (ws://macpro.local:7801/ws)",
        }
        mutated_profiles = {
            "active": "primary",
            "gateways": [{"name": "automation", "url": "ws://user:secret@other.local:9999/ws", "active": False}],
        }
        with mock.patch.object(MODULE, "_list_cli_profiles", return_value=(mutated_profiles, None)):
            ok, detail = MODULE.resolve_one("run-1", "dec-1", dry_run=False, target=pinned_target)
            self.assertFalse(ok)
            self.assertIn("changed URL", detail)
            self.assertNotIn("secret", detail)
            self.assertNotIn("user:", detail)

        # Userinfo in stored profile URLs is redacted from mismatch diagnostics.
        secret_profiles = {
            "active": "automation",
            "gateways": [{"name": "automation", "url": "wss://alice:topsecret@farm.example.com/ws", "active": True}],
        }
        with mock.patch.dict(
            os.environ,
            {
                "FARMSLOT_CLI": "/usr/local/bin/farmslot",
                "FARMSLOT_GATEWAY_PROFILE": "automation",
                "FARMSLOT_GATEWAY": "ws://other-host:7777",
            },
            clear=False,
        ):
            os.environ.pop("FARMSLOT_BULK_RESOLVE_TRANSPORT", None)
            with mock.patch.object(MODULE, "_list_cli_profiles", return_value=(secret_profiles, None)):
                target, err = MODULE._resolve_transport_target(pin=True)
                self.assertIsNone(target)
                self.assertIn("does not match", err)
                self.assertNotIn("topsecret", err)
                self.assertNotIn("alice:", err)

    def test_preflight_preserves_actual_cli_failure(self):
        from unittest import mock

        target = {
            "transport": "cli",
            "cli_cmd": ["/nonexistent/farmslot"],
            "args": ["--gateway", "remote-prod"],
            "url": "wss://farm.example.com",
            "label": "profile 'remote-prod' (wss://farm.example.com)",
        }
        with mock.patch.object(MODULE.subprocess, "run", side_effect=FileNotFoundError("No such file")):
            ok, detail = MODULE.preflight_gateway(target)
            self.assertFalse(ok)
            self.assertIn("No such file", detail)
            self.assertIn("remote-prod", detail)
            self.assertNotIn("localhost:7777", detail)

        fake_proc = mock.Mock(
            returncode=1,
            stdout=json.dumps({"error": {"code": "AUTH_REQUIRED", "message": "Invalid gateway token"}}),
            stderr="",
        )
        with mock.patch.object(MODULE.subprocess, "run", return_value=fake_proc):
            ok, detail = MODULE.preflight_gateway(target)
            self.assertFalse(ok)
            self.assertIn("Invalid gateway token", detail)
            self.assertNotIn("localhost:7777", detail)

        # Malformed JSON or missing reachable=true must fail preflight even with exit code 0.
        for bad_stdout in ("not-json", json.dumps({"status": "ok"}), json.dumps({"reachable": False})):
            bad_proc = mock.Mock(returncode=0, stdout=bad_stdout, stderr="")
            with mock.patch.object(MODULE.subprocess, "run", return_value=bad_proc):
                ok, detail = MODULE.preflight_gateway(target)
                self.assertFalse(ok, f"expected preflight failure for {bad_stdout!r}")
                self.assertIn("gateway preflight failed", detail)


if __name__ == "__main__":
    unittest.main()

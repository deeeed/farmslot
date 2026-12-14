"""Failure-focused review protocol checks, with no model or tmux processes."""

import argparse
import concurrent.futures
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import common
import lead
import review


def reviewer_command(argv):
    return argv[0] in review.REVIEWERS


def git(cwd, *args):
    return subprocess.check_output([
        "git", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false",
        "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
        *args], cwd=cwd, text=True).strip()


class RuleSourceTests(unittest.TestCase):
    def test_foreign_targets_receive_committed_owner_rules_and_self_review_uses_target(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            owner, target = root / "owner", root / "target"
            rules = Path("projects/farmslot-farm/fixtures/runtime/review-quality.md")
            for repo in (owner, target):
                repo.mkdir()
                git(repo, "init", "-q", "-b", "main")
                (repo / "README.md").write_text("fixture\n")
                if repo == owner:
                    (owner / rules).parent.mkdir(parents=True)
                    (owner / rules).write_text("FSR-01 owner committed rules\n")
                git(repo, "add", ".")
                git(repo, "commit", "-qm", "test: fixture")
            owner_sha = git(owner, "rev-parse", "HEAD")
            target_sha = git(target, "rev-parse", "HEAD")
            (owner / rules).write_text("uncommitted rules must not leak\n")
            prompts = []
            def command(argv, **kwargs):
                if argv[0] == "node":
                    return subprocess.CompletedProcess(argv, 0, "## Diff scope\n", "")
                return common.run(argv, **kwargs)
            def reviewer(_config, _name, prompt, _file, _cwd, fields, _prior):
                prompts.append(prompt)
                return f"VERDICT: APPROVE\nCOMMIT: {fields['head']}\n", {"transport": "fixture"}
            config = {"state_dir": str(root / "state")}
            args = argparse.Namespace(pr=12, cwd=str(target), report=str(root / "REPORT.md"),
                                      base="main", conflict_only=False)
            script = owner / ".agents/skills/cross-model-orchestrator/scripts/review.py"
            with patch.object(review, "__file__", str(script)), \
                    patch.object(review, "run", side_effect=command), \
                    patch.object(review, "_reviewer", side_effect=reviewer):
                for pack in ("core", "extension", "mobile"):
                    args.repo = f"MetaMask/experimental-metamask-{pack}-farm"
                    review.review(config, args)
                    for prompt in prompts[-2:]:
                        self.assertIn("FSR-01 owner committed rules", prompt)
                        self.assertIn(owner_sha, prompt)
                        self.assertNotIn("uncommitted rules must not leak", prompt)
                        self.assertNotIn(f"git show {target_sha}:{rules}", prompt)
                (target / rules).parent.mkdir(parents=True)
                (target / rules).write_text("FSR-01 reviewed target rules\n")
                git(target, "add", ".")
                git(target, "commit", "-qm", "test: target rules")
                args.repo = "deeeed/farmslot"
                review.review(config, args)
                for prompt in prompts[-2:]:
                    self.assertIn("FSR-01 reviewed target rules", prompt)
                    self.assertNotIn("FSR-01 owner committed rules", prompt)


class ProjectReviewRulesTests(unittest.TestCase):
    def setUp(self):
        self.started = time.monotonic()
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.owner, self.target = self.root / "owner", self.root / "target"
        self.farmslot_rules = Path("projects/farmslot-farm/fixtures/runtime/review-quality.md")
        for repo in (self.owner, self.target):
            repo.mkdir()
            git(repo, "init", "-q", "-b", "main")
            (repo / "README.md").write_text("fixture\n")
        (self.owner / self.farmslot_rules).parent.mkdir(parents=True)
        (self.owner / self.farmslot_rules).write_text("FSR-01 generic rules\n")
        (self.target / "docs").mkdir()
        (self.target / "docs/review.md").write_text("Domain rule A1 from the base\n")
        for repo in (self.owner, self.target):
            git(repo, "add", ".")
            git(repo, "commit", "-qm", "test: fixture")
        self.base = git(self.target, "rev-parse", "HEAD")
        # The PR branch tries to weaken its own rules; reviews must keep the base copy.
        git(self.target, "checkout", "-qb", "change")
        (self.target / "docs/review.md").write_text("PR rewrote its own rules\n")
        git(self.target, "commit", "-qam", "test: change")
        self.sha = git(self.target, "rev-parse", "HEAD")
        self.prompts = []
        self.verdict = "APPROVE"
        self.during_review = lambda: None
        self.config = {"state_dir": str(self.root / "state"), "reviews": {}}
        self.args = argparse.Namespace(repo="example/app", pr=7, cwd=str(self.target),
                                       report=str(self.root / "REPORT.md"), base="main", conflict_only=False)

    def tearDown(self):
        print(f"{self.id().split('.')[-1]}: {time.monotonic() - self.started:.3f}s")

    def review(self, rules=None):
        if rules is not None:
            self.config["reviews"]["rules"] = rules
        def command(argv, **kwargs):
            if argv[0] == "node":
                return subprocess.CompletedProcess(argv, 0, "## Diff scope\n", "")
            return common.run(argv, **kwargs)
        def reviewer(_config, _name, prompt, _file, _cwd, fields, _prior):
            self.prompts.append(prompt)
            self.during_review()
            return f"VERDICT: {self.verdict}\nCOMMIT: {fields['head']}\n", {"transport": "fixture"}
        with self.owner_checkout(), patch.object(review, "run", side_effect=command), \
                patch.object(review, "_reviewer", side_effect=reviewer):
            return review.review(self.config, self.args)

    def owner_checkout(self):
        return patch.object(review, "__file__", str(self.owner / ".agents/skills/cross-model-orchestrator/scripts/review.py"))

    def test_default_prompt_keeps_generic_rules_without_section_headers(self):
        self.review()
        self.assertEqual(2, len(self.prompts))
        for prompt in self.prompts:
            self.assertIn(review.GENERIC_RULES_INTRO, prompt)
            self.assertNotIn("## Review rules", prompt)
            self.assertTrue(prompt.endswith(f"{self.farmslot_rules}\n\nFSR-01 generic rules\n\n"))

    def test_generic_rules_and_file_from_the_review_base_are_concatenated(self):
        (self.target / "docs/review.md").write_text("uncommitted rules must not leak\n")
        self.review({"example/app": ["farmslot", {"path": "docs/review.md"}], "default": []})
        self.assertEqual(2, len(self.prompts))
        for prompt in self.prompts:
            self.assertIn(review.CONFIGURED_RULES_INTRO, prompt)
            self.assertIn("## Review rules 1 of 2", prompt)
            self.assertIn("FSR-01 generic rules", prompt)
            self.assertIn(f"## Review rules 2 of 2\nRules source: docs/review.md@{self.base}", prompt)
            self.assertIn("Domain rule A1 from the base", prompt)
            self.assertNotIn("PR rewrote its own rules", prompt)
            self.assertNotIn("uncommitted rules must not leak", prompt)

    def ready(self):
        with self.owner_checkout():
            return all(lead.approvals(self.config, "example/app", 7, git(self.target, "rev-parse", "HEAD")).values())

    def state(self):
        return json.loads(review.review_state_path(self.config, "example/app", 7).read_text())

    def commit(self, name):
        (self.target / name).write_text(f"{name}\n")
        git(self.target, "add", name)
        git(self.target, "commit", "-qm", f"test: {name}")

    def test_changed_rules_on_the_same_head_void_the_approval_and_rerun_in_full(self):
        self.review()
        self.assertTrue(self.ready())
        self.assertEqual("frozen", self.review()["status"])
        self.assertEqual(1, self.state()["round"])
        self.config["reviews"]["rules"] = {"example/app": ["farmslot", {"path": "docs/review.md"}]}
        self.assertFalse(self.ready())
        self.verdict = "REQUEST_CHANGES"
        state = self.review()
        self.assertEqual((2, "full", self.base), (state["round"], state["rounds"][-1]["mode"], state["rounds"][-1]["base"]))
        self.assertIn("Review the complete PR diff in this round", self.prompts[-1])
        self.assertFalse(self.ready())
        self.verdict = "APPROVE"
        self.assertEqual("frozen", self.review()["status"])
        self.assertTrue(self.ready())

    def stale_freeze_runs_a_full_round(self, case, mode):
        self.review()
        if case == "changed":
            self.config["reviews"]["rules"] = {"default": [{"path": "docs/review.md"}]}
        else:
            state = self.state()
            state["rounds"][-1].pop("rules_digest")
            state.pop("verdict_round")
            common.write_json(review.review_state_path(self.config, "example/app", 7), state)
        self.commit("fix.txt")
        self.assertFalse(self.ready())
        if mode:
            setattr(self.args, mode, True)
        self.verdict = "REQUEST_CHANGES"
        state = self.review()
        self.assertEqual((2, "full"), (state["round"], state["rounds"][-1]["mode"]))
        self.assertNotIn("frozen_sha", state)
        self.assertFalse(self.ready())
        vars(self.args).update(conflict_only=False, approved_delta=False)
        self.verdict = "APPROVE"
        self.assertEqual("frozen", self.review()["status"])
        self.assertTrue(self.ready())

    def test_frozen_pr_with_a_new_head_and_changed_rules_runs_a_full_conflict_round(self):
        self.stale_freeze_runs_a_full_round("changed", "conflict_only")

    def test_frozen_pr_with_a_new_head_and_no_recorded_digest_runs_a_full_delta_round(self):
        self.stale_freeze_runs_a_full_round("legacy", "approved_delta")

    def test_frozen_pr_with_a_new_head_and_no_recorded_digest_runs_a_full_plain_round(self):
        self.stale_freeze_runs_a_full_round("legacy", None)

    def test_moving_the_same_text_to_another_source_counts_as_a_rule_change(self):
        git(self.target, "checkout", "-q", "main")
        (self.target / "docs/copy.md").write_text((self.target / "docs/review.md").read_text())
        git(self.target, "add", ".")
        git(self.target, "commit", "-qm", "test: copy rules")
        git(self.target, "checkout", "-q", "change")
        git(self.target, "rebase", "-q", "main")
        self.review({"example/app": [{"path": "docs/review.md"}]})
        self.assertTrue(self.ready())
        before = self.state()["verdict_round"]["rules_digest"]
        self.config["reviews"]["rules"] = {"example/app": [{"path": "docs/copy.md"}]}
        self.assertFalse(self.ready())
        state = self.review()
        self.assertEqual((2, "full"), (state["round"], state["rounds"][-1]["mode"]))
        self.assertNotEqual(before, state["verdict_round"]["rules_digest"])
        self.assertEqual(self.prompts[0].split("\n\n")[-2], self.prompts[-1].split("\n\n")[-2])
        self.assertTrue(self.ready())

    def gate_reason(self):
        self.config["projects"] = {"example/app": {}}
        pr = {"state": "OPEN", "headRefOid": self.sha, "isDraft": False, "mergeable": "MERGEABLE"}
        with self.owner_checkout(), patch.object(lead, "pr_view", return_value=pr):
            return lead.gate(self.config, "example/app", 7, self.sha)["reason"]

    def status_error(self):
        self.config.update(projects={"example/app": {}}, lanes=[])
        pr = {"state": "OPEN", "headRefOid": self.sha, "isDraft": False, "statusCheckRollup": []}
        with self.owner_checkout(), patch.object(lead, "pr_view", return_value=pr), \
                patch("lanes.status", return_value=[]):
            return lead.heartbeat(self.config, read_only=True)["reviews"][0].get("error", "")

    def test_readiness_names_changed_rules(self):
        self.review()
        self.config["reviews"]["rules"] = {"example/app": [{"path": "docs/review.md"}]}
        self.assertEqual("review rules changed since the approved round", self.gate_reason())

    def test_readiness_and_status_surface_unresolvable_rules(self):
        self.review()
        shutil.rmtree(self.target)
        self.assertRegex(self.gate_reason(), r"^review rules unresolvable: .*target")
        self.assertIn("target", self.status_error())

    def test_rule_read_timeout_is_an_unresolvable_reason_and_a_status_error(self):
        self.review()
        def stalled(argv, **kwargs):
            raise subprocess.TimeoutExpired(argv, 60)
        with patch.object(review, "run", side_effect=stalled):
            self.assertRegex(self.gate_reason(), r"^review rules unresolvable: timed out reading review rules")
            self.assertIn("timed out reading review rules", self.status_error())

    def test_stale_top_level_approvals_never_pair_with_a_rejecting_rerun(self):
        self.review()
        stale = {name: (review.review_dir(self.config, "example/app", 7) / f"{name}.md").read_text()
                 for name in review.REVIEWERS}
        self.config["reviews"]["rules"] = {"example/app": ["farmslot", {"path": "docs/review.md"}]}
        self.verdict = "REQUEST_CHANGES"
        during = []
        self.during_review = lambda: during.append(self.gate_reason())
        self.review()
        self.assertTrue(during)
        self.assertTrue(all(reason == "no completed review round with recorded rules for this head"
                            for reason in during))
        # A reader holding the old approval files still sees the rejecting round record.
        for name, text in stale.items():
            (review.review_dir(self.config, "example/app", 7) / f"{name}.md").write_text(text)
        self.assertEqual("both latest verdicts must approve exact head", self.gate_reason())

    def test_changed_rules_after_a_final_round_approval_stop_with_their_reason(self):
        self.review()
        state = self.state()
        state["round"] = 5
        common.write_json(review.review_state_path(self.config, "example/app", 7), state)
        self.config["reviews"]["rules"] = {"default": [{"path": "docs/review.md"}]}
        with self.assertRaisesRegex(RuntimeError, "maximum 5"):
            self.review()
        self.assertEqual("stopped", self.state()["status"])
        self.assertTrue(Path(self.args.report).read_text().startswith(
            "STOPPED example/app#7 r5: review rules changed after the final-round approval"))

    def test_changed_rules_after_a_rejected_final_round_keep_the_stop_diagnosis(self):
        self.verdict = "REQUEST_CHANGES"
        self.review()
        state = self.state()
        state.update(round=5, status="stopped")
        common.write_json(review.review_state_path(self.config, "example/app", 7), state)
        self.config["reviews"]["rules"] = {"default": [{"path": "docs/review.md"}]}
        with self.assertRaisesRegex(RuntimeError, "maximum 5"):
            self.review()
        self.assertEqual(2, len(self.prompts))
        self.assertEqual("stopped", self.state()["status"])
        self.assertNotIn("stop_reason", self.state())
        self.assertNotIn("final-round approval", Path(self.args.report).read_text())

    def test_missing_unsafe_or_command_sources_stop_before_any_round(self):
        cases = (([], ValueError, "nonempty"),
                 ([{"path": "docs/missing.md"}], RuntimeError, "not a regular file"),
                 ([{"path": "docs"}], RuntimeError, "not a regular file"),
                 ([{"path": "../outside.md"}], ValueError, "normalized"),
                 ([{"command": ["/bin/sh", "-c", "echo rules"]}], ValueError, "unknown"),
                 ([{"path": "docs/review.md", "command": ["/bin/echo"]}], ValueError, "unknown"))
        for sources, error, message in cases:
            with self.subTest(sources=sources), self.assertRaisesRegex(error, message):
                self.review({"example/app": sources})
        self.assertEqual([], self.prompts)
        self.assertFalse(review.review_state_path(self.config, self.args.repo, self.args.pr).exists())


class WorkerReviewRulesTests(unittest.TestCase):
    def test_worker_quality_step_stops_when_rules_are_missing_and_reads_present_rules(self):
        root = Path(__file__).resolve().parents[4]
        template = (root / "projects/farmslot-farm/templates/worker/review.md").read_text()
        step = template.split("**2. Read quality rules**", 1)[1].split("```bash", 1)[1].split("```", 1)[0]
        with tempfile.TemporaryDirectory(prefix="review rules ") as directory:
            runtime = Path(directory) / "runtime"
            runtime.mkdir()
            command = step.replace("{{REPO}}", directory).replace("{{RUNTIME_DIR}}", str(runtime))
            # A later command must never run when the required rules read fails.
            missing = subprocess.run(["bash", "-c", command + "\nprintf 'review continued'"],
                                     capture_output=True, text=True, timeout=2)
            self.assertNotEqual(0, missing.returncode)
            self.assertIn("Required review rules", missing.stderr)
            self.assertNotIn("review continued", missing.stdout)
            rules = "# Canonical rules\nFSR-01\n"
            (runtime / "review-quality.md").write_text(rules)
            present = subprocess.run(["bash", "-c", command], capture_output=True, text=True, timeout=2)
            self.assertEqual(0, present.returncode, present.stderr)
            self.assertEqual(rules, present.stdout)


class ReviewTests(unittest.TestCase):
    def test_existing_legacy_pr_cannot_restart_new_rounds(self):
        legacy = self.root / 'legacy' / 'project-12'
        legacy.mkdir(parents=True)
        self.config['reviews'] = {'legacy_root': str(legacy.parent)}
        with self.assertRaisesRegex(RuntimeError, 'legacy verdict'):
            review.review(self.config, self.args)
        self.assertFalse(review.review_state_path(self.config, self.args.repo, self.args.pr).exists())

    def setUp(self):
        self.started = time.monotonic()
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.config = {"state_dir": str(self.root / "state")}
        self.args = argparse.Namespace(repo="example/project", pr=12, cwd=str(self.root),
                                       report=str(self.root / "REPORT.md"), base="main", conflict_only=False)
        self.head = "a" * 40
        self.base = "0" * 40
        self.verdicts = {"codex": "REQUEST_CHANGES", "claude": "APPROVE"}
        self.prompts = []
        self.commands = []
        self.conflict_paths = ["example.py"]
        self.runner = patch.object(review, "run", side_effect=self.run_command)
        self.runner.start()
        self.addCleanup(self.runner.stop)

    def tearDown(self):
        print(f"{self.id().split('.')[-1]}: {time.monotonic() - self.started:.3f}s")

    def run_command(self, argv, **kwargs):
        self.commands.append(argv)
        if argv[:2] == ["git", "rev-parse"]:
            output = self.head
        elif argv[:2] == ["git", "ls-tree"]:
            output = "projects/farmslot-farm/fixtures/runtime/review-quality.md"
        elif argv[:2] == ["git", "show"]:
            output = "FSR-01 frozen fixture rules"
        elif argv[:2] == ["git", "merge-base"]:
            output = self.base
        elif argv[0] == "node" and argv[1].endswith("review-diff-scope.cjs"):
            output = "## Diff scope\nShared packet for entire contribution"
        elif argv[:3] == ["git", "diff", "--name-only"]:
            output = "\0".join(self.conflict_paths) + ("\0" if self.conflict_paths else "")
        else:
            self.assertTrue(reviewer_command(argv), f"Unexpected test subprocess: {argv}")
            reviewer = argv[0]
            self.prompts.append(kwargs["input"])
            verdict = self.verdicts[reviewer]
            if isinstance(verdict, Exception):
                raise verdict
            output = f"VERDICT: {verdict}\nCOMMIT: {self.head}\nBlockers: example.py:4 fails on a real request.\n"
        return subprocess.CompletedProcess(argv, 0, output, "")

    def state(self):
        return json.loads(review.review_state_path(self.config, self.args.repo, self.args.pr).read_text())

    def directory(self):
        return review.review_dir(self.config, self.args.repo, self.args.pr)

    def test_nested_or_stale_verdicts_never_approve(self):
        directory = self.directory()
        (directory / "r1").mkdir(parents=True)
        history = directory / "r1" / "codex.md"
        approved = f"VERDICT: APPROVE\nCOMMIT: {self.head}\n"
        history.write_text(approved)
        self.assertFalse(review.parse_verdict(history, self.head))
        (directory / "archive").mkdir()
        archived = directory / "archive" / "codex.md"
        archived.write_text(approved)
        self.assertFalse(review.parse_verdict(archived, self.head))
        path = directory / "codex.md"
        self.assertFalse(review.parse_verdict(path, self.head))
        for text in ("Summary\n" + approved,
                     approved.replace(self.head, self.base),
                     approved.replace("VERDICT: APPROVE", "VERDICT: APPROVE with nits"),
                     approved.replace("COMMIT:", "HEAD:")):
            with self.subTest(text=text):
                path.write_text(text)
                self.assertFalse(review.parse_verdict(path, self.head))
        path.write_text(approved + "IMPROVEMENTS: a nit\n")
        self.assertTrue(review.parse_verdict(path, self.head))

    def test_round_five_stops_and_restart_cannot_review_six(self):
        for number in range(1, 6):
            self.head = f"{number:040x}"
            state = review.review(self.config, self.args)
            self.assertEqual(number, state["round"])
            if number == 4:
                self.assertTrue(Path(self.args.report).read_text().startswith("ESCALATE example/project#12 r4:"))
        self.assertEqual("stopped", state["status"])
        self.assertTrue(Path(self.args.report).read_text().startswith("STOPPED example/project#12 r5:"))
        model_calls = len([command for command in self.commands if reviewer_command(command)])
        with self.assertRaisesRegex(RuntimeError, "maximum 5"):
            review.review(self.config, self.args)
        self.assertEqual(model_calls, len([command for command in self.commands if reviewer_command(command)]))
        self.assertFalse((self.directory() / "r6").exists())

    def test_approvals_freeze_without_ci_and_new_head_is_rejected(self):
        self.verdicts = {name: "APPROVE" for name in review.REVIEWERS}
        state = review.review(self.config, self.args)
        self.assertEqual("frozen", state["status"])
        self.assertEqual(self.head, state["frozen_sha"])
        self.assertNotIn("MERGE-READY", Path(self.args.report).read_text())
        state = review.review(self.config, self.args)
        self.assertEqual(1, state["round"])
        self.head = "b" * 40
        with self.assertRaisesRegex(RuntimeError, "frozen"):
            review.review(self.config, self.args)
        self.assertEqual(1, self.state()["round"])

    def test_delta_history_is_immutable_and_prompt_carries_settled_rules(self):
        review.review(self.config, self.args)
        prior_sha = self.head
        history = {path: path.read_bytes() for path in (self.directory() / "r1").iterdir()}
        self.head = "b" * 40
        state = review.review(self.config, self.args)
        self.assertEqual(prior_sha, state["rounds"][-1]["base"])
        self.assertEqual("delta", state["rounds"][-1]["mode"])
        for path, content in history.items():
            self.assertEqual(content, path.read_bytes())
        prompt = self.prompts[-1]
        self.assertIn(f"Saved range: {prior_sha}..{self.head}", prompt)
        self.assertIn("Review ONLY this saved delta", prompt)
        self.assertIn("Do not reopen settled issues", prompt)
        self.assertIn("user-data loss", prompt)
        self.assertIn("Apply the shared approval policy", prompt)
        self.assertIn("Round 1, claude", prompt)
        self.assertIn("## Diff scope", prompt)
        scope_commands = [command for command in self.commands if command[0] == "node"]
        self.assertTrue(all(command[4] == "main" for command in scope_commands))

    def test_active_prompts_require_frozen_farmslot_rules_in_every_round(self):
        self.args.repo = "deeeed/farmslot"
        rules = "projects/farmslot-farm/fixtures/runtime/review-quality.md"
        for number in (1, 2):
            self.head = f"{number:040x}"
            review.review(self.config, self.args)
            saved = (self.directory() / f"r{number}" / "prompt.md").read_text()
            for prompt in (saved, *self.prompts[-2:]):
                self.assertIn(f"Rules source: {self.root.resolve()}@{self.head}:{rules}", prompt)
                self.assertIn("Rule ID | Applies and why | Outcome | Frozen source/test evidence or gap", prompt)
                self.assertIn("rules are retained below", prompt)
                self.assertIn("Confirmed applicable rule violations require REQUEST_CHANGES", prompt)

    def test_comment_is_a_valid_nonapproval_and_project_policy_reaches_the_renderer(self):
        self.config["projects"] = {self.args.repo: {"approvalPolicy": {"maxNits": 0}}}
        self.verdicts["codex"] = "COMMENT"
        state = review.review(self.config, self.args)
        self.assertEqual("needs_changes", state["status"])
        self.assertEqual("COMMENT", state["reviewers"]["codex"]["verdict"])
        self.assertFalse(review.parse_verdict(self.directory() / "codex.md", self.head))
        packet = next(command for command in self.commands if command[0] == "node")
        self.assertEqual({"maxNits": 0}, json.loads(packet[-1]))

    def test_real_reviewer_failure_cannot_inherit_prior_approval(self):
        review.review(self.config, self.args)
        self.assertTrue(review.parse_verdict(self.directory() / "claude.md", self.head))
        self.verdicts["claude"] = RuntimeError("reviewer process exited")
        state = review.review(self.config, self.args)
        self.assertEqual("review_error", state["status"])
        self.assertFalse((self.directory() / "claude.md").exists())
        self.assertEqual("reviewer process exited", (self.directory() / "r2" / "claude.error.txt").read_text())
        self.assertEqual(2, self.state()["round"])

    def test_head_changed_during_review_never_freezes(self):
        self.verdicts = {name: "APPROVE" for name in review.REVIEWERS}
        original = self.run_command
        head_reads = 0

        def moving_head(argv, **kwargs):
            nonlocal head_reads
            if argv == ["git", "rev-parse", "HEAD"]:
                head_reads += 1
                if head_reads == 2:
                    return subprocess.CompletedProcess(argv, 0, "e" * 40, "")
            return original(argv, **kwargs)

        with patch.object(review, "run", side_effect=moving_head):
            state = review.review(self.config, self.args)
        self.assertEqual("review_error", state["status"])
        self.assertNotIn("frozen_sha", state)
        result = json.loads((self.directory() / "r1" / "result.json").read_text())
        self.assertIn("HEAD changed", result["error"])

    def test_claude_lead_context_does_not_block_independent_subprocess(self):
        original = self.run_command
        observed = {}

        def inspect_environment(argv, **kwargs):
            if reviewer_command(argv):
                observed[argv[0]] = kwargs["env"]
            return original(argv, **kwargs)

        with patch.dict("os.environ", {"CLAUDECODE": "1"}):
            with patch.object(review, "run", side_effect=inspect_environment):
                review.review(self.config, self.args)
        self.assertCountEqual(["codex", "claude"], observed)
        self.assertNotIn("CLAUDECODE", observed["claude"])

    def test_reserved_round_survives_crash_and_still_stops(self):
        for _ in range(4):
            review.review(self.config, self.args)
        state = self.state()
        state.update(round=5, status="running")
        review.write_json(review.review_state_path(self.config, self.args.repo, self.args.pr), state)
        with self.assertRaisesRegex(RuntimeError, "maximum 5"):
            review.review(self.config, self.args)
        self.assertEqual("stopped", self.state()["status"])
        self.assertTrue(Path(self.args.report).read_text().startswith("STOPPED example/project#12 r5:"))

    def test_conflict_only_saves_frozen_to_new_head_range(self):
        self.verdicts = {name: "APPROVE" for name in review.REVIEWERS}
        review.review(self.config, self.args)
        frozen = self.head
        self.head = "c" * 40
        self.args.conflict_only = True
        self.args.conflict_files = ["example.py"]
        state = review.review(self.config, self.args)
        self.assertEqual("conflict-only", state["rounds"][-1]["mode"])
        self.assertEqual(frozen, state["rounds"][-1]["base"])
        self.assertIn("Review ONLY merge-conflict resolutions", self.prompts[-1])
        self.assertEqual(self.head, state["frozen_sha"])

    def test_failed_conflict_round_still_requires_conflict_scope_and_next_delta(self):
        self.verdicts = {name: "APPROVE" for name in review.REVIEWERS}
        review.review(self.config, self.args)
        self.verdicts["codex"] = "REQUEST_CHANGES"
        self.head = "c" * 40
        self.args.conflict_only = True
        self.args.conflict_files = ["example.py"]
        review.review(self.config, self.args)
        previous = self.head
        self.head = "d" * 40
        self.args.conflict_only = False
        self.args.conflict_files = None
        with self.assertRaisesRegex(RuntimeError, "conflict-only"):
            review.review(self.config, self.args)
        self.args.conflict_only = True
        state = review.review(self.config, self.args)
        self.assertEqual(previous, state["rounds"][-1]["base"])
        self.assertEqual("conflict-only", state["rounds"][-1]["mode"])

    def test_conflict_only_rejects_undeclared_changes_before_spawning_reviewers(self):
        self.verdicts = {name: "APPROVE" for name in review.REVIEWERS}
        review.review(self.config, self.args)
        self.head = "c" * 40
        self.args.conflict_only = True
        with self.assertRaisesRegex(RuntimeError, "--conflict-files"):
            review.review(self.config, self.args)
        self.args.conflict_files = ["example.py"]
        self.conflict_paths = ["example.py", "extra.py"]
        model_calls = len([command for command in self.commands if reviewer_command(command)])
        with self.assertRaisesRegex(RuntimeError, "outside saved manifest"):
            review.review(self.config, self.args)
        self.assertEqual(model_calls, len([command for command in self.commands if reviewer_command(command)]))
        self.assertEqual(1, self.state()["round"])

    def test_saved_conflict_tree_excludes_changes_imported_from_main(self):
        self.verdicts = {"codex": "APPROVE", "claude": "APPROVE"}
        review.review(self.config, self.args)
        self.head = "b" * 40
        self.args.conflict_only = True
        self.args.conflict_files = ["example.py"]
        self.args.conflict_base = "c" * 40
        self.verdicts["codex"] = "REQUEST_CHANGES"
        state = review.review(self.config, self.args)
        self.assertEqual(state["rounds"][-1]["base"], "c" * 40)
        self.assertIn(["git", "diff", "--name-only", "-z", "c" * 40, self.head], self.commands)
        self.head = "d" * 40
        self.args.conflict_base = "e" * 40
        with self.assertRaisesRegex(RuntimeError, "baseline cannot change"):
            review.review(self.config, self.args)

    def test_conflict_manifest_cannot_widen_after_failed_resolution(self):
        self.verdicts = {name: "APPROVE" for name in review.REVIEWERS}
        review.review(self.config, self.args)
        self.verdicts["codex"] = "REQUEST_CHANGES"
        self.head = "c" * 40
        self.args.conflict_only = True
        self.args.conflict_files = ["example.py"]
        review.review(self.config, self.args)
        self.head = "d" * 40
        self.args.conflict_files = ["example.py", "extra.py"]
        with self.assertRaisesRegex(RuntimeError, "cannot widen"):
            review.review(self.config, self.args)
        self.assertEqual(["example.py"], self.state()["conflict_manifest"]["files"])

    def configure_lanes(self):
        self.config["lanes"] = [{"id": f"{model}-lane", "runner": model, "cwd": str(self.root)}
                                for model in review.REVIEWERS]
        self.config["reviews"] = {"lanes": {model: f"{model}-lane" for model in review.REVIEWERS},
                                  "clean_sessions": {model: f"{model}-session" for model in review.REVIEWERS},
                                  "timeout": 0.2}

        def observe(config, lane_id):
            model = lane_id.split("-")[0]
            return {"id": lane_id, "state": model, "status": "idle", "phase": "idle",
                    "observation": {"session_id": f"{model}-session", "source": "native-session"}}

        def send(config, lane_id, message):
            model = lane_id.split("-")[0]
            current = self.state()["round"]
            output = self.directory() / f"r{current}" / f"{model}.lane-output.md"
            self.assertIn(str(output), message)
            self.assertIn("Do not edit implementation files", message)
            output.write_text(f"VERDICT: {self.verdicts[model]}\nCOMMIT: {self.head}\n")
            return {"delivery": {"verification": "submitted"}}

        observed = patch.object(review.lanes, "observe", side_effect=observe)
        sent = patch.object(review.lanes, "send", side_effect=send)
        mocked_observe, mocked_send = observed.start(), sent.start()
        self.addCleanup(observed.stop)
        self.addCleanup(sent.stop)
        return mocked_observe, mocked_send, observe, send

    def test_retained_lanes_keep_native_identity_and_skip_goal_dispatch(self):
        _, sent, _, _ = self.configure_lanes()
        state = review.review(self.config, self.args)
        self.assertEqual("declared-clean-session", state["reviewers"]["codex"]["continuity"])
        self.config["reviews"].pop("clean_sessions")
        self.head = "b" * 40
        state = review.review(self.config, self.args)
        self.assertEqual("retained", state["reviewers"]["codex"]["continuity"])
        self.assertEqual("claude-session", state["reviewer_bindings"]["claude"]["session_id"])
        self.assertEqual(4, sent.call_count)
        self.assertEqual([], [command for command in self.commands if reviewer_command(command)])

    def test_approved_delta_keeps_warm_sessions_and_records_new_head(self):
        _, sent, _, _ = self.configure_lanes()
        self.verdicts = {name: "APPROVE" for name in review.REVIEWERS}
        first = review.review(self.config, self.args)
        bindings = first["reviewer_bindings"]
        frozen = self.head
        self.head = "b" * 40
        self.args.approved_delta = True
        state = review.review(self.config, self.args)
        self.assertEqual("approved-delta", state["rounds"][-1]["mode"])
        self.assertEqual(frozen, state["rounds"][-1]["base"])
        self.assertEqual(self.head, state["frozen_sha"])
        self.assertEqual(bindings, state["reviewer_bindings"])
        prompt = (self.directory() / "r2" / "prompt.md").read_text()
        self.assertIn("WARM", prompt)
        self.assertIn("CI/test fixes", prompt)
        for name in review.REVIEWERS:
            self.assertEqual("retained", state["reviewers"][name]["continuity"])
            self.assertTrue(review.parse_verdict(self.directory() / f"{name}.md", self.head))
            self.assertFalse(review.parse_verdict(self.directory() / f"{name}.md", frozen))
        self.assertEqual(4, sent.call_count)
        self.assertEqual([], [command for command in self.commands if reviewer_command(command)])

    def test_approved_delta_requires_prior_approval_and_a_real_new_delta(self):
        _, sent, _, _ = self.configure_lanes()
        self.args.approved_delta = True
        with self.assertRaisesRegex(RuntimeError, "existing frozen approval"):
            review.review(self.config, self.args)
        self.assertEqual(0, sent.call_count)
        self.args.approved_delta = False
        self.verdicts = {name: "APPROVE" for name in review.REVIEWERS}
        review.review(self.config, self.args)
        self.args.approved_delta = True
        with self.assertRaisesRegex(RuntimeError, "changed head"):
            review.review(self.config, self.args)
        self.head = "b" * 40
        self.conflict_paths = []
        with self.assertRaisesRegex(RuntimeError, "changed review inputs"):
            review.review(self.config, self.args)
        self.assertEqual(2, sent.call_count)
        self.assertEqual(1, self.state()["round"])
        self.assertFalse((self.directory() / "r2").exists())

    def test_approved_delta_never_falls_back_to_fresh_commands(self):
        self.verdicts = {name: "APPROVE" for name in review.REVIEWERS}
        review.review(self.config, self.args)
        self.head = "b" * 40
        self.args.approved_delta = True
        before = len([argv for argv in self.commands if reviewer_command(argv)])
        with self.assertRaisesRegex(RuntimeError, "saved retained reviewers"):
            review.review(self.config, self.args)
        self.assertEqual(before, len([argv for argv in self.commands if reviewer_command(argv)]))
        self.assertEqual(1, self.state()["round"])

    def test_approved_delta_checks_both_retained_sessions_before_dispatch(self):
        observed, sent, observe, _ = self.configure_lanes()
        self.verdicts = {name: "APPROVE" for name in review.REVIEWERS}
        review.review(self.config, self.args)
        self.head = "b" * 40
        self.args.approved_delta = True
        for problem in ["missing", "foreign-session", "busy", "question", "queued"]:
            with self.subTest(problem=problem):
                def unavailable(config, lane_id):
                    item = observe(config, lane_id)
                    if lane_id == "claude-lane":
                        if problem == "missing":
                            return {"status": "missing", "state": "missing"}
                        if problem == "foreign-session":
                            item["observation"]["session_id"] = "another-pr-session"
                        else:
                            item["phase"] = problem
                    return item
                observed.side_effect = unavailable
                with patch.object(review.lanes, "launch") as launched:
                    with self.assertRaises(RuntimeError):
                        review.review(self.config, self.args)
                self.assertEqual(0, launched.call_count)
                self.assertEqual(2, sent.call_count)
                self.assertEqual(1, self.state()["round"])
                self.assertFalse((self.directory() / "r2").exists())

    def test_approved_delta_fix_round_uses_last_reviewed_head(self):
        self.configure_lanes()
        self.verdicts = {name: "APPROVE" for name in review.REVIEWERS}
        review.review(self.config, self.args)
        self.args.approved_delta = True
        self.head = "b" * 40
        self.verdicts["codex"] = "COMMENT"
        state = review.review(self.config, self.args)
        self.assertEqual("needs_changes", state["status"])
        self.assertEqual("a" * 40, state["frozen_sha"])
        self.head = "c" * 40
        self.verdicts["codex"] = "APPROVE"
        state = review.review(self.config, self.args)
        self.assertEqual("b" * 40, state["rounds"][-1]["base"])
        self.assertEqual(self.head, state["frozen_sha"])

    def test_approved_delta_keeps_the_round_limit_and_excludes_conflict_mode(self):
        self.configure_lanes()
        for number in range(1, 5):
            self.head = f"{number:040x}"
            review.review(self.config, self.args)
        self.verdicts = {name: "APPROVE" for name in review.REVIEWERS}
        review.review(self.config, self.args)
        self.head = "b" * 40
        self.args.approved_delta = True
        self.args.conflict_only = True
        with self.assertRaisesRegex(ValueError, "cannot be combined"):
            review.review(self.config, self.args)
        self.args.conflict_only = False
        with self.assertRaisesRegex(RuntimeError, "maximum 5"):
            review.review(self.config, self.args)
        self.assertEqual(5, self.state()["round"])

    def test_approved_delta_uses_real_git_history_without_reviewing_a_rewrite(self):
        def git(*args):
            return subprocess.check_output([
                "git", "-c", "user.name=fixture", "-c", "user.email=fixture@example.com",
                "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", *args,
            ], cwd=self.root, text=True, stderr=subprocess.DEVNULL).strip()

        git("init", "-b", "main")
        source = self.root / "example.test.py"
        source.write_text("assert True\n")
        git("add", source.name)
        git("commit", "-m", "initial fixture")
        self.head = git("rev-parse", "HEAD")
        frozen = self.head
        _, sent, _, _ = self.configure_lanes()
        self.verdicts = {name: "APPROVE" for name in review.REVIEWERS}
        original = self.run_command

        def real_git(argv, **kwargs):
            return common.run(argv, **kwargs) if argv[0] == "git" else original(argv, **kwargs)

        with patch.object(review, "run", side_effect=real_git):
            review.review(self.config, self.args)
            source.write_text("assert True\nassert 1 == 1\n")
            git("add", source.name)
            git("commit", "-m", "fix fixture assertion")
            self.head = git("rev-parse", "HEAD")
            self.args.approved_delta = True
            state = review.review(self.config, self.args)
            self.assertEqual(frozen, state["rounds"][-1]["base"])
            self.assertEqual(self.head, state["frozen_sha"])
            git("checkout", "--orphan", "rewrite")
            source.write_text("assert 2 == 2\n")
            git("add", source.name)
            git("commit", "-m", "unrelated fixture history")
            self.head = git("rev-parse", "HEAD")
            with self.assertRaisesRegex(RuntimeError, "git failed"):
                review.review(self.config, self.args)
        self.assertEqual(4, sent.call_count)
        self.assertEqual(2, self.state()["round"])
        self.assertFalse((self.directory() / "r3").exists())

    def test_lane_session_cannot_be_rebound_to_another_pr(self):
        _, sent, _, _ = self.configure_lanes()
        review.review(self.config, self.args)
        self.args.pr = 13
        state = review.review(self.config, self.args)
        self.assertEqual("review_error", state["status"])
        self.assertIn("another canonical PR", state["reviewers"]["codex"]["error"])
        self.assertEqual(2, sent.call_count)

    def test_existing_lane_needs_clean_context_and_question_is_never_answered(self):
        observed, sent, observe, _ = self.configure_lanes()
        self.config["reviews"].pop("clean_sessions")
        state = review.review(self.config, self.args)
        self.assertIn("clean_sessions", state["reviewers"]["codex"]["error"])
        self.assertEqual(0, sent.call_count)
        self.config["reviews"]["clean_sessions"] = {model: f"{model}-session" for model in review.REVIEWERS}

        def question(config, lane_id):
            result = observe(config, lane_id)
            result.update(phase="question", status="question")
            result["observation"]["question"] = {"text": "Which scope?"}
            return result

        observed.side_effect = question
        state = review.review(self.config, self.args)
        self.assertIn("pending question", state["reviewers"]["claude"]["error"])
        self.assertEqual(0, sent.call_count)

    def test_missing_lane_launches_without_worker_goal_and_records_fresh_context(self):
        observed, _, observe, _ = self.configure_lanes()
        self.config["reviews"].pop("clean_sessions")
        missing = set(review.REVIEWERS)

        def first_missing(config, lane_id):
            model = lane_id.split("-")[0]
            if model in missing:
                return {"status": "missing", "state": "missing", "phase": "missing"}
            return observe(config, lane_id)

        def launch(config, lane_id, **kwargs):
            self.assertFalse(kwargs["submit_goal"])
            missing.remove(lane_id.split("-")[0])
            return {"status": "launched", "resume_id": None}

        observed.side_effect = first_missing
        with patch.object(review.lanes, "launch", side_effect=launch) as launched:
            state = review.review(self.config, self.args)
        self.assertEqual(2, launched.call_count)
        self.assertEqual("fresh-lane", state["reviewers"]["claude"]["continuity"])

    def test_lane_session_change_invalidates_even_written_approval(self):
        observed, sent, observe, send = self.configure_lanes()
        submitted = set()

        def tracking_send(config, lane_id, message):
            result = send(config, lane_id, message)
            submitted.add(lane_id)
            return result

        def switched(config, lane_id):
            item = observe(config, lane_id)
            if lane_id in submitted:
                item["observation"]["session_id"] = "unrelated-session"
            return item

        sent.side_effect = tracking_send
        observed.side_effect = switched
        state = review.review(self.config, self.args)
        self.assertEqual("review_error", state["status"])
        self.assertIn("session changed", state["reviewers"]["codex"]["error"])
        self.assertFalse((self.directory() / "codex.md").exists())

    def test_lane_disappearance_never_promotes_written_verdict(self):
        observed, sent, observe, send = self.configure_lanes()
        submitted = set()

        def tracking_send(config, lane_id, message):
            result = send(config, lane_id, message)
            submitted.add(lane_id)
            return result

        observed.side_effect = lambda config, lane_id: (
            {"status": "missing", "state": "missing"} if lane_id in submitted else observe(config, lane_id)
        )
        sent.side_effect = tracking_send
        state = review.review(self.config, self.args)
        self.assertEqual("review_error", state["status"])
        self.assertIn("disappeared", state["reviewers"]["claude"]["error"])
        self.assertFalse((self.directory() / "claude.md").exists())

    def test_lane_artifact_requires_native_idle_completion(self):
        observed, sent, observe, send = self.configure_lanes()
        self.config["reviews"]["timeout"] = 0.01
        submitted = set()

        def tracking_send(config, lane_id, message):
            result = send(config, lane_id, message)
            submitted.add(lane_id)
            return result

        def busy(config, lane_id):
            item = observe(config, lane_id)
            if lane_id in submitted:
                item.update(phase="busy", status="busy")
            return item

        sent.side_effect = tracking_send
        observed.side_effect = busy
        state = review.review(self.config, self.args)
        self.assertEqual("review_error", state["status"])
        self.assertIn("did not finish", state["reviewers"]["claude"]["error"])
        self.assertEqual(1, state["round"])

    def test_two_independent_commands_launch_before_either_finishes(self):
        barrier = threading.Barrier(2)
        original = self.run_command

        def concurrent_runner(argv, **kwargs):
            if reviewer_command(argv):
                barrier.wait(timeout=0.5)
            return original(argv, **kwargs)

        with patch.object(review, "run", side_effect=concurrent_runner):
            state = review.review(self.config, self.args)
        self.assertEqual("needs_changes", state["status"])
        models = [command[0] for command in self.commands if reviewer_command(command)]
        self.assertCountEqual(["codex", "claude"], models)

    def test_simultaneous_same_pr_review_is_rejected(self):
        entered = threading.Event()
        release = threading.Event()
        original = self.run_command

        def blocked_runner(argv, **kwargs):
            if reviewer_command(argv):
                entered.set()
                if not release.wait(timeout=0.5):
                    raise RuntimeError("test did not release review")
            return original(argv, **kwargs)

        with patch.object(review, "run", side_effect=blocked_runner):
            with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
                first = pool.submit(review.review, self.config, self.args)
                try:
                    self.assertTrue(entered.wait(timeout=0.5))
                    with self.assertRaisesRegex(RuntimeError, "already has a review"):
                        review.review(self.config, self.args)
                finally:
                    release.set()
                first.result(timeout=0.5)
        self.assertEqual(1, self.state()["round"])

    def test_configured_two_round_cap_stops_at_round_two_with_antislop_prompt(self):
        self.config.setdefault("reviews", {})["max_rounds"] = 2
        r1 = review.review(self.config, self.args)
        self.assertEqual("needs_changes", r1["status"])
        self.assertIn("hard maximum 2", self.prompts[-1])
        self.assertIn("Anti-slop rule:", self.prompts[-1])
        self.assertIn("E2E-over-unit-tests rule:", self.prompts[-1])
        r2 = review.review(self.config, self.args)
        self.assertEqual("stopped", r2["status"])
        self.assertEqual(2, r2["round"])
        self.assertIn("do not open net-new architectural", self.prompts[-1])
        self.assertTrue(Path(self.args.report).read_text().startswith("STOPPED example/project#12 r2:"))
        with self.assertRaisesRegex(RuntimeError, "maximum 2"):
            review.review(self.config, self.args)


if __name__ == "__main__":
    unittest.main()

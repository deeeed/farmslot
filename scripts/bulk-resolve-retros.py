#!/usr/bin/env python3
"""Bulk-resolve pending retros after their learnings have been consolidated.

Prefers the authenticated `farmslot` CLI (`farmslot --json rpc run.resolveDecision`),
honoring the active gateway profile (or `--url $FARMSLOT_GATEWAY` when explicitly set),
with `apps/command-center/scripts/cdp.mjs` kept as fallback (`FARMSLOT_BULK_RESOLVE_TRANSPORT=cdp`
or when no CLI binary is available). Uses actionId='batch-extracted' by default
(`--action dismiss` remains available as a compatibility fallback for older gateways;
improvement-engine only fires on 'accept').

Inputs (any one):
  --run-ids id1 id2 ...        Explicit list of run IDs.
  --from-digest <path>         Resolve the decisions captured in a Pass-1 digest's `.json`
                               snapshot; a decision whose hash changed since extraction is skipped.
  --from-plan <path>           Resolve only audited decisions with a recorded `destination`
                               (`{"version":1,"decisions":[{runId,decisionId,decisionHash,destination}]}`).
                               Changed, missing, already-resolved or still-active decisions are skipped.
  --all-pending                Process every pending retro on disk. Never against a live farm
                               without a curated destination for each decision.

Always appends an audit log (`.omc/retro-digest/<YYYY-MM-DD>-resolved.log`); `--receipt <path>`
also appends one JSON line per decision with its outcome and reason.

Refuses to run if the gateway is not reachable.
"""
from __future__ import annotations

import argparse
import json
import hashlib
import os
import re
import shutil
import subprocess
import sys
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from glob import glob
from pathlib import Path

REPO = Path(os.environ.get("FARMSLOT_ROOT", Path(__file__).resolve().parent.parent)).expanduser().resolve()
RUNS_DIR = Path(os.environ.get("FARMSLOT_RUNS_DIR", REPO / ".runs")).expanduser().resolve()
DIGEST_DIR = Path(os.environ.get("FARMSLOT_RETRO_DIGEST_DIR", REPO / ".omc" / "retro-digest")).expanduser().resolve()
CDP_BIN = REPO / "apps" / "command-center" / "scripts" / "cdp.mjs"
LOCAL_CLI_BIN = REPO / "packages" / "cli" / "bin" / "farmslot.mjs"
CLI_TIMEOUT_SECONDS = max(1, int(os.environ.get("FARMSLOT_BULK_RESOLVE_TIMEOUT", "90")))
DEFAULT_ACTION_ID = "batch-extracted"
ALLOWED_ACTION_IDS = ("batch-extracted", "dismiss")

_PINNED_TARGET: dict | None = None


def _explicit_gateway() -> str:
    return os.environ.get("FARMSLOT_GATEWAY", "").strip()


def _explicit_profile() -> str:
    return os.environ.get("FARMSLOT_GATEWAY_PROFILE", "").strip()


def _resolve_cli_cmd() -> list[str] | None:
    """Locate the farmslot CLI binary unless cdp transport was explicitly requested.

    Follows scripts/lib/resolve-farmslot-cli.sh: explicit FARMSLOT_CLI override,
    then checkout-local packages/cli/bin/farmslot.mjs, then PATH farmslot.
    """
    transport = os.environ.get("FARMSLOT_BULK_RESOLVE_TRANSPORT", "").strip().lower()
    if transport == "cdp":
        return None
    override = os.environ.get("FARMSLOT_CLI", "").strip()
    if override:
        return [override]
    if LOCAL_CLI_BIN.exists():
        return ["node", str(LOCAL_CLI_BIN)]
    found = shutil.which("farmslot")
    if found:
        return [found]
    return None


def _normalize_gateway_url(raw: str) -> tuple[str, str]:
    """Normalize a gateway URL into (ws url, health url). Userinfo is dropped;
    wss maps to https for the probe; IPv6 hosts re-bracket."""
    parts = urllib.parse.urlsplit(raw)
    if not parts.netloc:
        # Bare host:port without a scheme — reparse so netloc populates.
        parts = urllib.parse.urlsplit(f"ws://{raw}")
    ws_scheme = "wss" if parts.scheme.lower() in ("wss", "https") else "ws"
    host = (parts.hostname or "localhost").lower()
    if ":" in host:
        host = f"[{host}]"
    port = f":{parts.port}" if parts.port else ""
    authority = f"{host}{port}"
    http_scheme = "https" if ws_scheme == "wss" else "http"
    # The WS path survives (path-routing proxies serve RPC at e.g. /ws);
    # only query/fragment/userinfo are dropped. Health stays authority-rooted.
    path = parts.path if parts.path not in ("", "/") else ""
    return f"{ws_scheme}://{authority}{path}", f"{http_scheme}://{authority}/health"


def _comparable_gateway_url(raw: str) -> str:
    """Canonical comparable form matching packages/cli/src/gateway-profiles.ts."""
    ws_url, _ = _normalize_gateway_url(raw)
    parts = urllib.parse.urlsplit(ws_url)
    host = (parts.hostname or "localhost").lower()
    if ":" in host:
        host = f"[{host}]"
    port = parts.port
    default_port = 443 if parts.scheme == "wss" else 80
    port_suffix = "" if port is None or port == default_port else f":{port}"
    path = parts.path.rstrip("/")
    return f"{parts.scheme}://{host}{port_suffix}{path}"


def _gateway_endpoints() -> tuple[str, str]:
    """Normalize FARMSLOT_GATEWAY ONCE into (ws url, health url) so the
    reachability gate and RPC target the same instance."""
    raw = _explicit_gateway() or "ws://localhost:7777"
    return _normalize_gateway_url(raw)


GATEWAY_WS, GATEWAY_HEALTH = _gateway_endpoints()


def _cli_error_detail(result: subprocess.CompletedProcess) -> str:
    for stream in (result.stdout, result.stderr):
        text = (stream or "").strip()
        if not text:
            continue
        try:
            parsed = json.loads(text)
            if isinstance(parsed, dict):
                err = parsed.get("error")
                if isinstance(err, dict):
                    msg = err.get("message") or err.get("code")
                    if msg:
                        return str(msg)[:300]
                elif isinstance(err, str) and err.strip():
                    return err.strip()[:300]
                data = parsed.get("data")
                if isinstance(data, dict) and data.get("error"):
                    return str(data["error"])[:300]
        except Exception:
            pass
    raw = (result.stderr or "").strip() or (result.stdout or "").strip()
    return raw[:300] if raw else f"exit code {result.returncode}"


def _list_cli_profiles(cli_cmd: list[str]) -> tuple[dict | None, str | None]:
    cmd = [*cli_cmd, "--json", "gateway", "list"]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=CLI_TIMEOUT_SECONDS, env=os.environ.copy())
    except OSError as exc:
        return None, f"failed to run farmslot CLI ({' '.join(cli_cmd)}): {exc}"
    except subprocess.TimeoutExpired:
        return None, f"timed out listing gateway profiles via {' '.join(cli_cmd)}"
    if r.returncode != 0:
        return None, f"failed to load gateway profiles: {_cli_error_detail(r)}"
    try:
        parsed = json.loads(r.stdout)
    except Exception as exc:
        return None, f"invalid JSON from gateway list: {exc}"
    if isinstance(parsed, dict) and isinstance(parsed.get("data"), dict):
        parsed = parsed["data"]
    if not isinstance(parsed, dict) or not isinstance(parsed.get("gateways"), list):
        return None, "unexpected response from gateway list"
    return parsed, None


def _strip_userinfo(raw: str) -> str:
    """Drop userinfo and fragment from a URL while preserving scheme, authority, path, and query."""
    text = raw.strip()
    if not text:
        return ""
    parts = urllib.parse.urlsplit(text)
    if not parts.netloc:
        parts = urllib.parse.urlsplit(f"ws://{text}")
    ws_scheme = "wss" if parts.scheme.lower() in ("wss", "https") else "ws"
    host = (parts.hostname or "localhost").lower()
    if ":" in host:
        host = f"[{host}]"
    port = f":{parts.port}" if parts.port else ""
    path = parts.path if parts.path not in ("", "/") else ""
    query = f"?{parts.query}" if parts.query else ""
    return f"{ws_scheme}://{host}{port}{path}{query}"


def _redact_url(raw: str) -> str:
    """Strip userinfo, query, and fragment before interpolating a URL into diagnostics."""
    text = raw.strip()
    if not text:
        return ""
    ws_url, _ = _normalize_gateway_url(text)
    return ws_url


def _resolve_transport_target(*, pin: bool) -> tuple[dict | None, str | None]:
    """Resolve and optionally pin the gateway transport target for a batch."""
    cli_cmd = _resolve_cli_cmd()
    if cli_cmd is None:
        ws_url, health_url = _gateway_endpoints()
        return {
            "transport": "cdp",
            "ws_url": ws_url,
            "health_url": health_url,
            "url": ws_url,
            "label": health_url,
        }, None

    profile = _explicit_profile()
    explicit_url = _explicit_gateway()

    if profile:
        if pin or explicit_url:
            data, err = _list_cli_profiles(cli_cmd)
            if err:
                return None, err
            entry = next((g for g in data["gateways"] if isinstance(g, dict) and g.get("name") == profile), None)
            if entry is None:
                return None, f"Unknown gateway profile '{profile}'"
            profile_url = str(entry.get("url") or "")
            safe_profile_url = _redact_url(profile_url)
            if explicit_url:
                ws_url, _ = _gateway_endpoints()
                if _comparable_gateway_url(profile_url) != _comparable_gateway_url(ws_url):
                    return (
                        None,
                        f"Selected profile '{profile}' ({safe_profile_url}) does not match FARMSLOT_GATEWAY ({ws_url})",
                    )
            return {
                "transport": "cli",
                "cli_cmd": cli_cmd,
                "args": ["--gateway", profile],
                "profile": profile,
                "pinned_url": _comparable_gateway_url(profile_url) if profile_url else None,
                "url": safe_profile_url or None,
                "label": f"profile '{profile}' ({safe_profile_url})" if safe_profile_url else f"profile '{profile}'",
            }, None
        return {
            "transport": "cli",
            "cli_cmd": cli_cmd,
            "args": ["--gateway", profile],
            "profile": profile,
            "pinned_url": None,
            "url": None,
            "label": f"profile '{profile}'",
        }, None

    if explicit_url:
        ws_url, _ = _gateway_endpoints()
        return {
            "transport": "cli",
            "cli_cmd": cli_cmd,
            "args": ["--url", ws_url],
            "profile": None,
            "pinned_url": _comparable_gateway_url(ws_url),
            "url": ws_url,
            "label": ws_url,
        }, None

    if pin:
        # Let the CLI itself resolve its target (honoring GW_URL's stored-profile check,
        # .env.ports, active profile, or default), then pin that exact target for the batch.
        ok_status, status_detail, status_data = _probe_cli_status(cli_cmd, [], "default CLI target")
        if not ok_status:
            return None, status_detail
        resolved_raw = str((status_data or {}).get("url") or "").strip()
        safe_resolved = _redact_url(resolved_raw)
        # When GW_URL is inherited, keep delegating to the CLI without --url so its
        # stored-profile requirement for worker URLs stays enforced on every RPC.
        if os.environ.get("GW_URL", "").strip():
            return {
                "transport": "cli",
                "cli_cmd": cli_cmd,
                "args": [],
                "profile": None,
                "pinned_url": _comparable_gateway_url(resolved_raw) if resolved_raw else None,
                "url": safe_resolved or None,
                "label": safe_resolved or "GW_URL target",
                "preflight_verified": True,
            }, None
        data, err = _list_cli_profiles(cli_cmd)
        if err:
            return None, err
        active = data.get("active")
        if isinstance(active, str) and active.strip():
            active_name = active.strip()
            entry = next((g for g in data["gateways"] if isinstance(g, dict) and g.get("name") == active_name), None)
            active_url = str(entry.get("url") or "") if entry else ""
            if active_url and (not resolved_raw or _comparable_gateway_url(active_url) == _comparable_gateway_url(resolved_raw)):
                safe_active = _redact_url(active_url)
                return {
                    "transport": "cli",
                    "cli_cmd": cli_cmd,
                    "args": ["--gateway", active_name],
                    "profile": active_name,
                    "pinned_url": _comparable_gateway_url(active_url),
                    "url": safe_active,
                    "label": f"profile '{active_name}' ({safe_active})",
                    "preflight_verified": True,
                }, None
        # Preserve the exact WebSocket URL that passed preflight (including any query routing),
        # dropping only userinfo from argv and using the redacted form for diagnostics.
        pinned_ws = _strip_userinfo(resolved_raw) if resolved_raw else "ws://localhost:7777"
        return {
            "transport": "cli",
            "cli_cmd": cli_cmd,
            "args": ["--url", pinned_ws],
            "profile": None,
            "pinned_url": _comparable_gateway_url(pinned_ws),
            "url": safe_resolved or pinned_ws,
            "label": safe_resolved or pinned_ws,
            "preflight_verified": True,
        }, None

    return {
        "transport": "cli",
        "cli_cmd": cli_cmd,
        "args": [],
        "profile": None,
        "pinned_url": None,
        "url": None,
        "label": "active profile",
    }, None


def _is_local_url(url: str | None) -> bool:
    if not url:
        return False
    host = (urllib.parse.urlsplit(url).hostname or "").lower()
    return host in ("localhost", "127.0.0.1", "::1")


def _probe_cli_status(cli_cmd: list[str], target_args: list[str], label: str) -> tuple[bool, str, dict | None]:
    cmd = [*cli_cmd, "--json", *target_args, "gateway", "status"]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=CLI_TIMEOUT_SECONDS, env=os.environ.copy())
    except OSError as exc:
        return False, f"gateway preflight failed for {label}: {exc}", None
    except subprocess.TimeoutExpired:
        return False, f"gateway preflight timed out for {label}", None
    if r.returncode != 0:
        return False, f"gateway preflight failed for {label}: {_cli_error_detail(r)}", None
    try:
        parsed = json.loads(r.stdout)
    except Exception as exc:
        return False, f"gateway preflight failed for {label}: invalid JSON status output ({exc})", None
    if isinstance(parsed, dict) and isinstance(parsed.get("data"), dict):
        parsed = parsed["data"]
    if not isinstance(parsed, dict) or parsed.get("reachable") is not True or parsed.get("error"):
        detail = parsed.get("error") if isinstance(parsed, dict) and parsed.get("error") else "gateway status did not confirm reachable=true"
        return False, f"gateway preflight failed for {label}: {detail}", None
    return True, label, parsed


def _verify_pinned_profile_url(target: dict) -> tuple[bool, str]:
    profile = target.get("profile")
    pinned_url = target.get("pinned_url")
    if not profile or not pinned_url:
        return True, ""
    data, err = _list_cli_profiles(target["cli_cmd"])
    if err:
        return False, err
    entry = next((g for g in data["gateways"] if isinstance(g, dict) and g.get("name") == profile), None)
    if entry is None:
        return False, f"Pinned gateway profile '{profile}' no longer exists"
    current_url = str(entry.get("url") or "")
    if _comparable_gateway_url(current_url) != pinned_url:
        return (
            False,
            f"Pinned gateway profile '{profile}' changed URL from {target.get('url')} to {_redact_url(current_url)}",
        )
    return True, ""


def preflight_gateway(target: dict) -> tuple[bool, str]:
    if target["transport"] == "cli":
        if target.get("preflight_verified"):
            return True, target["label"]
        ok, detail, _ = _probe_cli_status(target["cli_cmd"], target["args"], target["label"])
        return ok, detail

    health_url = target["health_url"]
    try:
        with urllib.request.urlopen(health_url, timeout=2) as r:
            if r.status == 200:
                return True, health_url
            return False, f"gateway not reachable at {health_url}: HTTP {r.status}"
    except Exception as exc:
        return False, f"gateway not reachable at {health_url}: {exc}"


def gateway_alive() -> bool:
    target, err = _resolve_transport_target(pin=True)
    if err or target is None:
        return False
    ok, _ = preflight_gateway(target)
    return ok


def find_pending_retros(run_id: str):
    """Return every unresolved retro on the run — supersession can leave duplicates."""
    f = RUNS_DIR / f"{run_id}.json"
    if not f.exists():
        return None, []
    try:
        run = json.loads(Path(f).read_text())
    except Exception:
        return None, []
    pending = [dec for dec in (run.get("decisions") or []) if dec.get("type") == "retrospective" and not dec.get("resolvedAt")]
    return run, pending


# Run statuses the gateway treats as terminal; a retro on any other status belongs to live work.
TERMINAL_RUN_STATUSES = {"done", "failed", "cancelled"}


def decision_hash(decision) -> str:
    return hashlib.sha256(json.dumps(decision, sort_keys=True).encode()).hexdigest()


def _snapshot_rows(value, *, require_destination: bool):
    """Validate `{version:1, decisions:[{runId, decisionId, decisionHash[, destination]}]}` rows.

    Returns {runId: {decisionId: {"hash": ..., "destination": ...}}}. With
    `require_destination`, rows without a recorded destination are kept but marked so the
    resolver skips them explicitly instead of dropping them silently."""
    if value.get("version") != 1 or not isinstance(value.get("decisions"), list):
        raise ValueError("Invalid retrospective decision snapshot")
    selected = {}
    for row in value["decisions"]:
        if not all(isinstance(row.get(k), str) and re.fullmatch(r"[A-Za-z0-9_-]+", row[k]) for k in ["runId", "decisionId"]):
            raise ValueError("Invalid retrospective snapshot identity")
        if not isinstance(row.get("decisionHash"), str) or not re.fullmatch(r"[a-f0-9]{64}", row["decisionHash"]):
            raise ValueError("Invalid retrospective snapshot digest")
        destination = row.get("destination")
        if require_destination and destination is not None and (not isinstance(destination, str) or not destination.strip()):
            raise ValueError("Invalid retrospective plan destination")
        decisions = selected.setdefault(row["runId"], {})
        previous = decisions.get(row["decisionId"])
        if previous and previous["hash"] != row["decisionHash"]:
            raise ValueError("Conflicting retrospective snapshot revisions")
        decisions[row["decisionId"]] = {
            "hash": row["decisionHash"],
            "destination": destination.strip() if isinstance(destination, str) and destination.strip() else None,
        }
    return selected


def decisions_from_digest(path: Path):
    snapshot = path.with_suffix(".json")
    if not snapshot.exists():
        raise ValueError("Digest has no decision snapshot; regenerate it before resolving retros")
    return _snapshot_rows(json.loads(snapshot.read_text()), require_destination=False)


def decisions_from_plan(path: Path):
    return _snapshot_rows(json.loads(path.read_text()), require_destination=True)


def all_pending_run_ids():
    out = []
    for f in sorted(glob(str(RUNS_DIR / "*.json"))):
        try:
            run = json.loads(Path(f).read_text())
        except Exception:
            continue
        for dec in run.get("decisions") or []:
            if dec.get("type") == "retrospective" and not dec.get("resolvedAt"):
                out.append(run["id"])
                break
    return out


def resolve_one(
    run_id: str,
    decision_id: str,
    dry_run: bool,
    *,
    action_id: str = DEFAULT_ACTION_ID,
    target: dict | None = None,
) -> tuple[bool, str]:
    payload = json.dumps({"runId": run_id, "decisionId": decision_id, "actionId": action_id})
    effective_target = target if target is not None else _PINNED_TARGET
    if effective_target is None:
        effective_target, err = _resolve_transport_target(pin=not dry_run)
        if err or effective_target is None:
            return False, err or "failed to resolve gateway target"
    if effective_target["transport"] == "cli":
        if not dry_run:
            ok_pin, pin_err = _verify_pinned_profile_url(effective_target)
            if not ok_pin:
                return False, pin_err
        cmd = [*effective_target["cli_cmd"], "--json", *effective_target["args"], "rpc", "run.resolveDecision", payload]
        env = os.environ.copy()
    else:
        cmd = ["node", str(CDP_BIN), "gateway", "run.resolveDecision", payload]
        # The SAME normalized target the health gate probed — never the raw env.
        env = {**os.environ, "FARMSLOT_GATEWAY": effective_target["ws_url"]}
    if dry_run:
        return True, f"DRY: {' '.join(cmd)}"
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=CLI_TIMEOUT_SECONDS, env=env)
    except subprocess.TimeoutExpired:
        return False, "timeout"
    except OSError as exc:
        return False, f"exec failed: {exc}"
    if r.returncode != 0:
        return False, f"rc={r.returncode} stderr={_cli_error_detail(r)}"
    return True, r.stdout.strip()[:200] or "ok"


def main():
    global _PINNED_TARGET
    ap = argparse.ArgumentParser(description=__doc__)
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--run-ids", nargs="+")
    g.add_argument("--from-digest", type=Path)
    g.add_argument("--from-plan", type=Path)
    g.add_argument("--all-pending", action="store_true")
    ap.add_argument("--dry-run", action="store_true", help="Print actions without calling the gateway")
    ap.add_argument(
        "--action",
        choices=ALLOWED_ACTION_IDS,
        default=DEFAULT_ACTION_ID,
        help="Resolution actionId sent to run.resolveDecision (default: batch-extracted; use dismiss for older gateways)",
    )
    ap.add_argument("--reason", default="Batch-extracted into LEARNINGS.md", help="Recorded in audit log only")
    ap.add_argument("--receipt", type=Path, help="Append one JSON line per decision outcome to this file")
    args = ap.parse_args()

    pinned_target: dict | None = None
    if not args.dry_run:
        pinned_target, err = _resolve_transport_target(pin=True)
        if err or pinned_target is None:
            print(f"ERROR: {err or 'failed to resolve gateway target'}", file=sys.stderr)
            return 2
        ok_preflight, preflight_detail = preflight_gateway(pinned_target)
        if not ok_preflight:
            print(f"ERROR: {preflight_detail}", file=sys.stderr)
            lower = preflight_detail.lower()
            is_auth_error = any(token in lower for token in ("auth", "token", "unauthorized", "forbidden", "credential", "profile", "permission"))
            if _is_local_url(pinned_target.get("url")) and not is_auth_error:
                print(
                    "Start it with: farmslot up  (or in a dev checkout: cd apps/command-center && yarn farmdev)",
                    file=sys.stderr,
                )
            return 2
    elif _explicit_profile() and _explicit_gateway():
        pinned_target, err = _resolve_transport_target(pin=True)
        if err:
            print(f"ERROR: {err}", file=sys.stderr)
            return 2

    selection = None
    plan_mode = False
    if args.run_ids:
        ids = list(dict.fromkeys(args.run_ids))
    elif args.from_digest:
        selection = decisions_from_digest(args.from_digest)
        ids = list(selection)
    elif args.from_plan:
        selection = decisions_from_plan(args.from_plan)
        plan_mode = True
        ids = list(selection)
    else:
        if not args.dry_run and args.action == DEFAULT_ACTION_ID:
            print(
                "ERROR: --all-pending cannot record 'batch-extracted' live without a curated plan; "
                "use --dry-run, --from-plan <plan.json>, or --action dismiss.",
                file=sys.stderr,
            )
            return 2
        print("WARNING: --all-pending resolves every pending retro without a curated destination", file=sys.stderr)
        ids = all_pending_run_ids()

    if not ids:
        print("nothing to resolve")
        return 0

    DIGEST_DIR.mkdir(parents=True, exist_ok=True)
    now = datetime.now(timezone.utc)
    today = now.strftime("%Y-%m-%d")
    log_path = DIGEST_DIR / f"{today}-resolved.log"

    ts_run = now.isoformat().replace("+00:00", "Z")
    receipt_rows = []

    def record(status, run_id, decision_id, reason, run=None, extra=None):
        row = {
            "at": ts_run,
            "status": status,
            "runId": run_id,
            "decisionId": decision_id,
            "reason": reason,
            "dryRun": bool(args.dry_run),
            "flow": (run or {}).get("flowType"),
            "project": (run or {}).get("project"),
            **(extra or {}),
        }
        receipt_rows.append(row)
        return row

    previous_target = _PINNED_TARGET
    _PINNED_TARGET = pinned_target
    try:
        with open(log_path, "a") as log:
            log.write(f"\n# bulk-resolve pass {ts_run} — action: {args.action} — reason: {args.reason}\n")
            ok = 0
            skipped = 0
            failed = 0
            for run_id in ids:
                run, decisions = find_pending_retros(run_id)
                wanted = selection[run_id] if selection is not None else None
                if wanted is not None:
                    # Every audited decision gets an explicit outcome, including ones no longer pending.
                    pending_ids = {decision["id"] for decision in decisions}
                    for decision_id in wanted:
                        if decision_id in pending_ids:
                            continue
                        reason = "run-missing" if run is None else "already-resolved-or-missing"
                        print(f"  SKIP {run_id[:8]}/{decision_id[:8]} — {reason}")
                        log.write(f"SKIP {run_id} {decision_id} {reason}\n")
                        record("SKIP", run_id, decision_id, reason, run)
                        skipped += 1
                    decisions = [decision for decision in decisions if decision["id"] in wanted]
                    if not decisions:
                        continue
                if not decisions:
                    print(f"  SKIP {run_id[:8]} — no pending retro")
                    log.write(f"SKIP {run_id} no-pending-retro\n")
                    record("SKIP", run_id, None, "no-pending-retro", run)
                    skipped += 1
                    continue
                for dec in decisions:
                    short = f"{run_id[:8]}/{dec['id'][:8]} flow={run.get('flowType','?')} project={run.get('project','?')}"
                    current_hash = decision_hash(dec)
                    skip_reason = None
                    destination = None
                    if wanted is not None:
                        expected = wanted[dec["id"]]
                        destination = expected["destination"]
                        if current_hash != expected["hash"]:
                            skip_reason = "changed-since-extraction" if not plan_mode else "changed-since-audit"
                        elif plan_mode and not destination:
                            skip_reason = "no-recorded-destination"
                    if skip_reason is None and run.get("status") not in TERMINAL_RUN_STATUSES:
                        skip_reason = f"run-active:{run.get('status')}"
                    if skip_reason:
                        print(f"  SKIP {short} — {skip_reason}")
                        log.write(f"SKIP {run_id} {dec['id']} {skip_reason}\n")
                        record("SKIP", run_id, dec["id"], skip_reason, run, {"decisionHash": current_hash})
                        skipped += 1
                        continue
                    ok_call, detail = resolve_one(run_id, dec["id"], args.dry_run, action_id=args.action)
                    extra = {
                        "actionId": args.action,
                        "decisionHash": current_hash,
                        **({"destination": destination} if destination else {}),
                    }
                    if ok_call:
                        print(f"  OK   {short}")
                        log.write(f"OK   {run_id} {dec['id']} flow={run.get('flowType')} project={run.get('project')} {detail}\n")
                        record("DRY" if args.dry_run else "OK", run_id, dec["id"], args.reason, run, extra)
                        ok += 1
                    else:
                        print(f"  FAIL {short} — {detail}")
                        log.write(f"FAIL {run_id} {dec['id']} {detail}\n")
                        record("FAIL", run_id, dec["id"], detail, run, extra)
                        failed += 1
    finally:
        _PINNED_TARGET = previous_target

    if args.receipt:
        args.receipt.parent.mkdir(parents=True, exist_ok=True)
        with open(args.receipt, "a") as receipt:
            for row in receipt_rows:
                receipt.write(json.dumps(row, sort_keys=True) + "\n")

    label = "previewed" if args.dry_run else "resolved"
    print(f"\n{label}: ok={ok} skipped={skipped} failed={failed}")
    print(f"audit log: {os.path.relpath(log_path, REPO)}")
    if args.receipt:
        print(f"receipt: {args.receipt}")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())

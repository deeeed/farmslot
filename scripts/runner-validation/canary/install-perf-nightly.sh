#!/usr/bin/env bash
# Installs the nightly performance suite (perf-nightly.sh) as a launchd LaunchAgent on this host (02:30 daily).
#
#   scripts/runner-validation/canary/install-perf-nightly.sh [--checkout <path>] [--home <path>] [--farmslot-home <path>] [--uninstall]
#
# --checkout  the disposable checkout it shares with the nightly canary, already cloned
#             (~/dev/farmslot-worktrees/canary-nightly)
# --home      history, board, evidence and the launchd log (~/farmslot-canary)
# --farmslot-home  its gateway profile receives the drops ($FARMSLOT_HOME, else ~/.farmslot)
# --uninstall unloads the agent and removes its plist; history and evidence stay
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
LABEL=com.farmslot.perf-nightly
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
CHECKOUT="$HOME/dev/farmslot-worktrees/canary-nightly"
CANARY_HOME="$HOME/farmslot-canary"
GATEWAY_HOME="${FARMSLOT_HOME:-$HOME/.farmslot}"
UNINSTALL=0
while [ $# -gt 0 ]; do
  case "$1" in
    --checkout) CHECKOUT="$2"; shift 2 ;;
    --home) CANARY_HOME="$2"; shift 2 ;;
    --farmslot-home) GATEWAY_HOME="$2"; shift 2 ;;
    --uninstall) UNINSTALL=1; shift ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done

if [ "$UNINSTALL" = 0 ] && [ ! -f "$CHECKOUT/scripts/runner-validation/canary/perf-nightly.sh" ]; then
  echo "$CHECKOUT has no perf-nightly.sh: clone the repository there, or move it to a main that has it" >&2
  exit 2
fi
if launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then
  launchctl bootout "gui/$(id -u)/$LABEL"
fi
if [ "$UNINSTALL" = 1 ]; then
  rm -f "$PLIST"
  echo "removed $LABEL; its history and evidence are kept"
  exit 0
fi

mkdir -p "$CANARY_HOME" "$HOME/Library/LaunchAgents"
sed -e "s#__CHECKOUT__#$CHECKOUT#g" -e "s#__CANARY_HOME__#$CANARY_HOME#g" -e "s#__FARMSLOT_HOME__#$GATEWAY_HOME#g" \
  "$HERE/$LABEL.plist" > "$PLIST"
plutil -lint "$PLIST" >/dev/null
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "installed $LABEL: daily 02:30, checkout $CHECKOUT, history $CANARY_HOME/perf-history.jsonl, drops through $GATEWAY_HOME"
echo "run once now: launchctl kickstart gui/$(id -u)/$LABEL"

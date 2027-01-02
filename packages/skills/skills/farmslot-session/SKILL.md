---
name: farmslot-session
description: Share results and attribute work from a native chat session
metadata:
  package: '@farmslot/skills'
---

# Sharing results in chat

Use `farmslot drop --file report.html --label "Report" --slug report --json` to share a self-contained artifact. Share the returned `viewUrl` as [Report](farmslot://view/#drops?drop=report). The app opens the drop using the reader's gateway access. Never paste credentials or temporary grants.

Use `farmslot://view/#...` for other shareable app views. Keep `FARMSLOT_SESSION_LABEL` intact for source attribution. If it is absent, use `--source` with a known session name or let the CLI detect the source.

To message another Farmslot session, including one on another host, run `farmslot chat send <session-id> --queue --message-file -` with the text on stdin, and check that it exits 0.
To report to the session that started you, use `--parent` in place of the id: `farmslot chat send --parent --queue --message-file -`.
Your parent hears nothing while your `farmslot work` unit is `running`, so report what it must know now, and keep the unit's state true.
To see the sessions you started, with their step, idle time and watches, run `farmslot chat children --json`.
Never use a runner-local tool such as `SendMessage`, or end with plain text only: neither reaches the other session.

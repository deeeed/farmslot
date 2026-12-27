---
title: Mobile Companion
description: Drive your agents from your phone, answer them, and judge their proof.
---

import { COMPANION_TESTFLIGHT_PUBLIC_URL } from '@site/src/data/companion-links';

# Mobile Companion

Leave your desk without stopping your agents. Companion shows the same chats, approvals and proof as Command Center, on iOS and Android.

<div class="phone-row">
  <img src="/img/demos/phone-home.png" alt="Companion home with a run to review and a chat that waits for approval" />
  <img src="/img/demos/phone-sessions.png" alt="A lead chat and its three lanes with their progress" />
  <video src="/videos/demos/phone-approve.mp4" poster="/img/demos/phone-approve.png" controls muted playsInline preload="metadata" aria-label="Approving an agent's command on the phone, then reading its result"></video>
  <img src="/img/demos/phone-proof.png" alt="The before and after pictures of a change, shared as a Drop and opened on the phone" />
</div>

_Captures use a demo project with scripted agents._

## What you can do

- **Send a message** to any agent, or start a new session.
- **Approve or refuse** a command an agent asks to run.
- **Watch the proof** and read the diff before you approve a run.
- **Ask Co-Pilot** what needs you.
- **Dictate** a message instead of typing it.
- **Check your quota** on each account.

Use your desk for large diffs and configuration.

## Install & early access {#install}

Mobile Companion is in early testing. Production builds use package/bundle ID `net.siteed.farmslot`.

### Android

- **Direct APK:** download `farmslot-companion.apk` from a `companion-v*` release on [GitHub Releases](https://github.com/deeeed/farmslot/releases). Your phone asks you to allow installs from your browser the first time.
- **Google Play testing:** join through [Play testing opt-in](https://play.google.com/apps/testing/net.siteed.farmslot). The link only works once your Google Play email is on the tester list, so request access first.

### iOS

Companion ships through TestFlight (App Store Connect app ID `6774911412`).

{COMPANION_TESTFLIGHT_PUBLIC_URL ? <p>Join the beta from the <a href={COMPANION_TESTFLIGHT_PUBLIC_URL}>public TestFlight link</a>.</p> : <p>It is invite-only for now: <a href="#request-access">request access</a> and Arthur sends the TestFlight invite to your Apple ID email.</p>}

### Request access

Open the [Companion access request](<https://github.com/deeeed/farmslot/issues/new?title=Companion%20tester%20access%20request&body=Please%20add%20me%20as%20a%20Farmslot%20Companion%20tester.%0A%0APlatform%20(iOS%20%2F%20Android%20%2F%20both)%3A%0APairing%20(LAN%20%2F%20Tailscale)%3A%0A%0AIssues%20are%20public%3A%20do%20not%20paste%20your%20Apple%20ID%20or%20Google%20Play%20email%20here.%0ASend%20it%20through%20https%3A%2F%2Fsiteed.net%20and%20mention%20this%20issue.>) issue, or reach Arthur through [siteed.net](https://siteed.net). Include:

1. your platform: iOS, Android, or both;
2. the email tied to your Apple ID or Google Play account (send it privately, not in the public issue);
3. whether you want LAN-only pairing or Tailscale pairing.

### After installing

Open Command Center, choose **Gateway connection → Generate QR**, then scan it from Companion **Settings → Pair QR**. The Gateway connection dialog also links back here if a phone does not have Companion yet.

## Next

- [Chat, lanes and Co-Pilot](./chat-and-lanes.md)
- [Command Center](./command-center.md)

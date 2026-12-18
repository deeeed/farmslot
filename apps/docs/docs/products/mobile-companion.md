---
title: Mobile Companion
---

import { COMPANION_TESTFLIGHT_PUBLIC_URL } from '@site/src/data/companion-links';

# Mobile Companion

Mobile Companion is the phone-native supervision surface for Farmslot.

It is not intended to replicate every desktop workflow. The target scope is to keep the operator in the loop when away from the desk: awareness, quick decisions, artifact inspection, terminal observation, voice capture, and targeted intervention.

<img class="product-image" src="/img/demos/companion-mobile-supervision.png" alt="Mobile Companion showing active runs, proof artifacts, slot details, and terminal actions" />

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

## Target scope

- Read-heavy fleet and active-run visibility.
- Decision inbox and urgent notifications.
- Artifact, diff, PR, and evidence review on a phone.
- Worker/tmux terminal observation and safe control shortcuts.
- Gateway profile pairing and authenticated LAN/remote connection management.
- Foreground voice nudges and, over time, voice-driven backlog capture.

## Why mobile matters

The product vision is not “more dashboards.” It is keeping the operator's judgment available at the moments where it matters.

Mobile Companion should let Farmslot continue running while the human is not sitting in front of the desktop. The operator can validate final evidence, nudge a stuck worker, or capture a new idea from voice without context-switching back into the full IDE.

## Voice-to-backlog vision

This page owns the canonical voice-to-backlog flow. The longer-term loop is:

```mermaid
flowchart LR
  Voice[Voice idea]
  Raw[Raw backlog item]
  Refine[AI refinement]
  Queue[Dispatch queue]
  Slot[Available slot]
  Run[Implementation run]
  Evidence[Visual + code evidence]
  Human[Human validation]

  Voice --> Raw --> Refine --> Queue --> Slot --> Run --> Evidence --> Human
```

The operator should be able to capture raw ideas by voice, let the system refine them into implementation-ready backlog items, and dispatch them automatically when safe capacity becomes available.

## Scope discipline

Mobile should optimize for quick supervision and intervention:

- approve or reject;
- inspect before/after evidence;
- observe or nudge a worker;
- capture intent;
- check run health.

Heavy code editing and deep configuration stay on desktop.

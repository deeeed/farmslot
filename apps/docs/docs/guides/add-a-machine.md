---
title: Add a machine
description: Start with one machine, then give the QA to a second one.
---

# Add a machine

One machine is enough to start. A second one lets you keep coding while it does the QA.

<img class="product-image" src="/img/demos/fleet.png" alt="Two machines in Command Center. The Mac mini runs QA on iPhone and Android while the other Mac runs a dev task." />

_Demo project with scripted runs. Both nodes ran on one Mac._

## What to move first

| Move this      | Why                                                              |
| -------------- | ---------------------------------------------------------------- |
| QA             | Simulators and builds stop slowing down the machine you type on. |
| Overnight work | A Mac mini stays on when you close your laptop.                  |
| Code reviews   | They need a checkout and a reviewer, not a running app.          |
| Another system | A Linux machine can test what your Mac cannot.                   |

You still work in one place. Every machine shows up in the same Command Center and on your phone.

## Connect it

You need SSH access to the new machine, with Node.js installed there. It must be able to reach your gateway. Sign in to each agent you want to use on it.

1. Copy an existing file in `pool/` and describe the new machine and its [slots](./import-a-project.md#minimal-farm-setup-example).
2. Create a credential for it. To chat with agents on it, name yourself as its owner. `farmslot principal list` shows your ID.

   ```bash
   farmslot credential issue --principal node-mac-mini --subject node \
     --machine mac-mini --native-owner <your-id> --secret-file ~/mac-mini.secret
   ```

3. From the Farmslot checkout on your gateway machine, install the node.

   ```bash
   FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID=<your-id> \
     bash scripts/deploy-node.sh mac-mini <gateway-address> --node-token-file ~/mac-mini.secret
   ```

4. Check that it connected.

   ```bash
   farmslot node status
   ```

## Send QA to it

Name one of its slots when you start the run.

```bash
farmslot run create --project audiolab --flow-type qa --ticket AUDIO-12 --slot mini-1
```

Your project needs a QA profile first.

For a code review, name the pull request and the machine.

```bash
farmslot run create --project audiolab --flow-type review-pr \
  --ticket acme/audiolab#212 --review-machine mac-mini
```

Without `--slot` or `--review-machine`, Farmslot picks a free slot that fits, on any machine.

## Good to know

- Agents on a machine can use what your account can use there. Read the [security model](../architecture/multi-node-security.md) first.
- Update every machine when you update the gateway. `farmslot node status` shows which ones are behind.

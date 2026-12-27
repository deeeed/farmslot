---
title: Gateway API
description: Read the state of your farm and send decisions over one WebSocket.
---

# Gateway API

Command Center, Companion and the CLI all use this API. Your own dashboard or bot can too.

## Smallest example

```bash
farmslot rpc gateway.status '{}'
```

Over the WebSocket, the same call is one JSON frame.

```json
{ "type": "req", "id": "1", "method": "gateway.status", "params": {} }
```

The answer has the same `id`, with `ok` and a `payload` or an `error`.

## Useful calls

| You want to                        | Method                      |
| ---------------------------------- | --------------------------- |
| See runs, queue and open decisions | `operator.snapshot`         |
| Read one run in detail             | `run.contextBundle`         |
| List what waits for you            | `decision.list`             |
| See quota left on each account     | `providerAccounts.snapshot` |
| List agent chats                   | `native.session.list`       |

These calls only read. A login sees only what its role allows. Ask the operator before you call a method that changes something.

:::note Still changing

The contract is TypeScript, in `@farmslot/protocol`. Methods can change between versions.

:::

[Copy a tested example](../reference/gateway-api.md#copy-an-example), read the [capability guide](../reference/gateway-api.md) or the [frame format](../architecture/gateway-api-protocol.md).

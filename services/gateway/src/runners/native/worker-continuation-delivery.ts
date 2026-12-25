// Delivers a recovered worker's continuation command and proves the runner accepted it.
import { NATIVE_WORKER_SEND } from '@farmslot/agent-runtime/native';
import type {
  NativeSessionReadResult,
  NativeSessionSendResult,
  NativeWorkerSessionBinding,
} from '@farmslot/protocol';

import { RUNNER_LAUNCH_READY_TIMEOUT_MS } from '../launch-command.js';

import { routeNativeExecution } from './node.js';
import { assertNativeWorkerSnapshot } from './worker-control.js';
import { NativeWorkerOperationUncertainError } from './worker-error.js';

/** Sends the continuation once and waits until its command receipt shows it was accepted. */
export async function deliverContinuation(
  binding: NativeWorkerSessionBinding,
  sendParams: { commandId: string; [key: string]: unknown },
  read: () => Promise<NativeSessionReadResult>,
  completion: boolean,
): Promise<void> {
  const { commandId } = sendParams;
  let result: NativeSessionSendResult;
  try {
    result = (await routeNativeExecution(
      binding.ownerPrincipalId,
      NATIVE_WORKER_SEND,
      sendParams,
    )) as NativeSessionSendResult;
  } catch (error) {
    if (completion)
      throw new NativeWorkerOperationUncertainError(
        'delivery',
        'Native reviewer completion acceptance is unconfirmed',
        error,
      );
    throw error;
  }
  if (result.commandId !== commandId)
    throw new Error('Native recovery returned another command receipt');
  let accepted = result.accepted;
  const deadline = Date.now() + RUNNER_LAUNCH_READY_TIMEOUT_MS;
  while (!accepted && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    const snapshot = await read();
    assertNativeWorkerSnapshot(binding, snapshot);
    const receipt = snapshot.commands.find((command) => command.commandId === commandId);
    if (receipt?.state === 'failed')
      throw new Error('Native continuation failed before acceptance');
    accepted = receipt?.accepted === true;
  }
  if (!accepted && completion)
    throw new NativeWorkerOperationUncertainError(
      'delivery',
      'Native reviewer completion acceptance is unconfirmed; reconcile its reserved command',
      undefined,
    );
  if (!accepted)
    throw new Error('Native continuation acceptance is unconfirmed; retry reconciliation');
}

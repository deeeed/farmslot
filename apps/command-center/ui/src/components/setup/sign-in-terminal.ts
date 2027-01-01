// Opens a terminal on the gateway's machine with a sign-in command typed in it.
import {
  type GatewayDoctorSignIn,
  Methods,
  type TmuxWorkerCreateSessionResult,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import { buildHash, navigateHash } from '../../utils/url-state.js';
import { encodeWorkerRouteParam } from '../terminal/split-view-model.js';

export async function openSignInTerminal({ command, machine }: GatewayDoctorSignIn): Promise<void> {
  if (!machine) throw new Error(`Run \`${command}\` on the gateway machine.`);
  const { worker } = await gateway.request<TmuxWorkerCreateSessionResult>(
    Methods.TMUX_WORKER_CREATE_SESSION,
    { nodeId: machine },
  );
  await gateway.request(Methods.TERMINAL_WORKER_INPUT, { worker, data: `${command}\r` });
  navigateHash(
    buildHash('terminal', new URLSearchParams({ worker: encodeWorkerRouteParam(worker) })),
  );
}

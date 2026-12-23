import type { Terminal } from '@xterm/xterm';

import type { TaskProgressResult } from '@farmslot/protocol';
import type { ResourceQueryState } from '@farmslot/protocol/client-cache';

import type { ResourceQueryController } from '../../shared/resource-query-controller.js';
import { terminalTargetParams, terminalTargetStateFromIdentity } from '../terminal-view-model.js';
import { createTerminalOutputFilter } from '../terminal-view-queries.js';

import type { TerminalViewHost } from './types.js';

export function createHost(overrides: Partial<TerminalViewHost> = {}): {
  host: TerminalViewHost;
  lines: string[];
  dispatchedEvents: Event[];
} {
  const lines: string[] = [];
  const dispatchedEvents: Event[] = [];
  const terminalStub: Pick<Terminal, 'cols' | 'rows' | 'writeln' | 'write' | 'clear'> = {
    cols: 120,
    rows: 40,
    writeln: (line: string) => lines.push(line),
    write: () => undefined,
    clear: () => undefined,
  };
  const emptyProgressObservation: ResourceQueryState<TaskProgressResult> = {
    status: 'loading',
  };
  const emptyProgressQuery = {
    setQuery: () => undefined,
    belongsToWorkspace: false,
    state: emptyProgressObservation,
  };
  const host: TerminalViewHost = {
    slotId: 'slot-1',
    role: 'dev',
    contextId: 'dev',
    runId: 'run-1',
    workerRefJson: '',
    compact: false,
    quietChrome: false,
    nativeWorkers: [],
    fileLinks: false,
    bareSession: false,
    _lifecycle: '',
    _agent: '',
    _runner: '',
    _model: '',
    _taskId: '',
    _summary: '',
    _inputText: '',
    _connected: true,
    _taskMarkdown: '',
    _mode: 'none',
    _attachPhase: 'idle',
    _exited: false,
    _reconnecting: false,
    _recoveryMessage: '',
    _postmortem: false,
    _retiredTarget: false,
    _lastSubscribeError: '',
    _subscribeOkAt: 0,
    _tmuxWindows: [],
    _renaming: false,
    _renameValue: '',
    _selectMode: false,
    _hasSelection: false,
    _copyToast: '',
    _attachments: [],
    _dragActive: false,
    _termContainer: {} as HTMLDivElement,
    _inputField: {} as HTMLInputElement,
    _terminal: terminalStub as Terminal,
    _instanceId: 1,
    _dataCount: 0,
    _tmuxListInFlight: false,
    _tmuxListBackoffUntil: 0,
    _ptyReady: false,
    _earlyOutput: [],
    _paneDirectedInput: false,
    _outputFilter: createTerminalOutputFilter(() => host._paneDirectedInput),
    _wheelCaptureBound: false,
    _subscribeSeq: 0,
    _ptySizeCommitSeq: 0,
    _ptyInputBound: false,
    _activeSubscribeIdentity: null,
    _activeSubscribePostmortem: false,
    _dragDepth: 0,
    _pasteCaptureBound: false,
    _workerParent: null,
    _workerAttachDeferred: false,
    _retryWaitingForInventory: false,
    _pendingOperatorMessage: null,
    progressObservation: emptyProgressObservation,
    progressQuery: emptyProgressQuery as ResourceQueryController<TaskProgressResult>,
    _quickAskConfig: { hiddenBuiltInIds: [], editedBuiltIns: {}, customPresets: [] },
    _quickAsksOpen: false,
    renderRoot: {} as DocumentFragment,
    style: {} as CSSStyleDeclaration,
    dispatchEvent: (event: Event) => {
      dispatchedEvents.push(event);
      return true;
    },
    _workerRef: () => (host.workerRefJson ? JSON.parse(host.workerRefJson) : null),
    _targetState: () =>
      terminalTargetStateFromIdentity(
        {
          slotId: host.slotId,
          runId: host.runId,
          role: host.role,
          contextId: host.contextId,
          workerRefJson: host.workerRefJson,
        },
        {
          postmortem: host._postmortem || host.bareSession,
          worker: host._workerRef(),
        },
      ),
    _hasTarget: () => Boolean(host.slotId || host.runId || host.workerRefJson),
    _targetLabel: () =>
      host._postmortem || host.bareSession ? host.slotId : `${host.slotId}:${host.role}`,
    _targetParams: () => terminalTargetParams(host._targetState()),
    _matchesTarget: (payload: { slotId?: string }) => payload.slotId === host.slotId,
    _attachAgain: () => undefined,
    _log: () => undefined,
    _warn: () => undefined,
    ...overrides,
  };
  return { host, lines, dispatchedEvents };
}

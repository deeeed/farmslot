// computer-use.ts: standard ui.* actions on one macOS app, through the node's broker (ADR-090).
//
// The broker socket exists only while a run holds the machine's computer-use lease, so a
// recipe run outside Farmslot has nothing to connect to and is refused.
import { mkdir, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  COMPUTER_USE_BROKER_SOCKET,
  type ComputerUseBrokerReply,
  type ComputerUseBrokerRequest,
  type ComputerUseBrokerStatus,
  computerUseCallRefusal,
  computerUseDeliveryRefusal,
  type ComputerUseEvidence,
  computerUseRuntimeDir,
  type ComputerUseTool,
  type RecipeArtifactManifestEntry,
} from '@farmslot/protocol';

import type { StandardUiAction, UiActionTransport, UiTransportResult } from '../adapters/ui.js';
import { RecipeExecutionError } from '../core/failure.js';
import { asNumber, asOptionalString, asString, isRecord } from '../core/json.js';
import type { ActionExecutionContext } from '../core/types.js';

const CALL_TIMEOUT_MS = 30_000;
const WAIT_TIMEOUT_MS = 5_000;
const POLL_MS = 100;
/** One wheel notch, the unit the driver scrolls by. */
const NOTCH_PX = 40;
const MAX_NOTCHES = 50;
export const COMPUTER_USE_EVIDENCE_FILE = 'computer-use.json';

export interface ComputerUseWindow {
  pid: number;
  windowId: number;
}

export interface CreateComputerUseTransportOptions {
  /** The app under test; the lease's profile must allow it. */
  bundleId: string;
  /** Pick this window when the app has several. Default: its first on-screen window. */
  windowTitle?: string;
}

export interface ComputerUseTransport extends UiActionTransport {
  /** The app's window, launching the app in the background when it is not open yet. */
  window(projectRoot: string): Promise<ComputerUseWindow>;
}

interface UiElement {
  automationId?: string;
  role?: string;
  token: string;
  enabled?: boolean;
  texts: string[];
}

type ElementRef = { automationId?: string; role?: string };

/** The recipe asked for something the rules forbid; everything else is the Mac's state. */
const HARNESS_CODES = new Set([
  'TOOL_NOT_ALLOWED',
  'LOCKED_INPUT_FORBIDDEN',
  'FOREGROUND_FORBIDDEN',
  'WINDOW_TARGET_REQUIRED',
  'ARGUMENT_NOT_ALLOWED',
  'DRIVER_REFUSED',
  'bounded_resource_outside_manifest',
]);

function failure(code: string, message: string): RecipeExecutionError {
  const cause = HARNESS_CODES.has(code) ? 'harness' : 'environment';
  return new RecipeExecutionError(cause, `computer use: ${code}: ${message}`, { code });
}

function askBroker(
  request: ComputerUseBrokerRequest,
  signal?: AbortSignal,
): Promise<ComputerUseBrokerReply> {
  const uid = process.getuid?.();
  if (process.platform !== 'darwin' || uid === undefined)
    throw failure('COMPUTER_USE_UNSUPPORTED', 'this recipe needs a Mac.');
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = net.connect({
      path: path.join(computerUseRuntimeDir(uid), COMPUTER_USE_BROKER_SOCKET),
      ...(signal ? { signal } : {}),
    });
    socket.setTimeout(CALL_TIMEOUT_MS, () =>
      socket.destroy(failure('COMPUTER_USE_TIMEOUT', 'the node service did not answer.')),
    );
    socket.once('connect', () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.once('error', (error: NodeJS.ErrnoException) =>
      reject(
        error.code === 'ENOENT' || error.code === 'ECONNREFUSED'
          ? failure(
              'COMPUTER_USE_NOT_LEASED',
              'no run holds this Mac. Run the recipe through Farmslot with its computer-use capability.',
            )
          : error,
      ),
    );
    socket.once('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as ComputerUseBrokerReply);
      } catch (error) {
        reject(new Error('the node service sent an unreadable answer', { cause: error }));
      }
    });
  });
}

export async function computerUseLeaseStatus(
  projectRoot: string,
): Promise<ComputerUseBrokerStatus> {
  const reply = await askBroker({ op: 'status', projectRoot });
  if (!reply.ok) throw failure(reply.code, reply.message);
  if (!('status' in reply)) throw new Error('the node service answered a different question');
  return reply.status;
}

function parseElement(value: unknown): UiElement[] {
  if (!isRecord(value) || typeof value.element_token !== 'string') return [];
  const texts = [value.label, value.title, value.value, value.description, value.automation_id];
  return [
    {
      token: value.element_token,
      texts: texts.filter((text): text is string => typeof text === 'string'),
      ...(typeof value.automation_id === 'string' ? { automationId: value.automation_id } : {}),
      ...(typeof value.role === 'string' ? { role: value.role } : {}),
      ...(typeof value.enabled === 'boolean' ? { enabled: value.enabled } : {}),
    },
  ];
}

const refOf = ({ automationId, role }: UiElement): ElementRef => ({
  ...(automationId ? { automationId } : {}),
  ...(role ? { role } : {}),
});

const testIdOf = (node: Record<string, unknown>) =>
  asOptionalString(node.test_id ?? node.testID, 'ui.test_id');

/** What the node names by `test_id` (the app's accessibility identifier) or by visible text. */
function matching(elements: UiElement[], node: Record<string, unknown>): UiElement[] {
  const testId = testIdOf(node);
  const text = asOptionalString(node.text ?? node.label, 'ui.text');
  if (testId === undefined && text === undefined)
    throw new RecipeExecutionError('harness', 'name the element with test_id or text.');
  return elements.filter(
    (element) =>
      (testId === undefined || element.automationId === testId) &&
      (text === undefined || element.texts.some((entry) => entry.includes(text))),
  );
}

/** A recipe may not choose how input is delivered; refused before the app is even opened. */
function assertBackgroundDelivery(node: Record<string, unknown>): void {
  const { locked_input, delivery_mode } = node;
  const refusal = computerUseDeliveryRefusal({
    ...(locked_input === undefined ? {} : { locked_input }),
    ...(delivery_mode === undefined ? {} : { delivery_mode }),
  });
  if (refusal) throw failure(refusal.code, refusal.message);
}

function scrollArguments(node: Record<string, unknown>): Record<string, unknown> {
  const deltaX = node.delta_x == null ? 0 : asNumber(node.delta_x, 'ui.scroll.delta_x');
  const deltaY = node.delta_y == null ? 0 : asNumber(node.delta_y, 'ui.scroll.delta_y');
  if ((deltaX === 0) === (deltaY === 0))
    throw new RecipeExecutionError(
      'harness',
      'ui.scroll on a Mac app needs delta_x or delta_y, one at a time.',
    );
  const distance = deltaX || deltaY;
  const direction = deltaX ? (deltaX > 0 ? 'right' : 'left') : deltaY > 0 ? 'down' : 'up';
  const amount = Math.max(1, Math.min(MAX_NOTCHES, Math.round(Math.abs(distance) / NOTCH_PX)));
  return { direction, amount, by: 'line' };
}

class ComputerUseSession {
  private app: ComputerUseWindow | null = null;
  private evidence: ComputerUseEvidence | null = null;
  private written = '';

  constructor(private readonly options: CreateComputerUseTransportOptions) {}

  async call(
    projectRoot: string,
    tool: ComputerUseTool,
    args: Record<string, unknown>,
    element?: ElementRef,
    signal?: AbortSignal,
  ): Promise<Extract<ComputerUseBrokerReply, { result: unknown }>> {
    // Checked here as well as on the node, so a forbidden call never leaves this process.
    const refusal = computerUseCallRefusal(tool, args);
    if (refusal) throw failure(refusal.code, refusal.message);
    const request = {
      op: 'call',
      projectRoot,
      tool,
      args,
      ...(element ? { element } : {}),
    } as const;
    const reply = await askBroker(request, signal);
    if ('evidence' in reply && reply.evidence) this.evidence = reply.evidence;
    if (!reply.ok) throw failure(reply.code, reply.message);
    if (!('result' in reply)) throw new Error('the node service answered a different question');
    return reply;
  }

  async window(projectRoot: string, signal?: AbortSignal): Promise<ComputerUseWindow> {
    if (this.app) return this.app;
    const launched = await this.call(
      projectRoot,
      'launch_app',
      { bundle_id: this.options.bundleId },
      undefined,
      signal,
    );
    const pid = asNumber(launched.result.pid, 'launch_app.pid');
    const deadline = Date.now() + WAIT_TIMEOUT_MS;
    let windows = launched.result.windows;
    for (;;) {
      const windowId = this.pickWindow(windows);
      if (windowId !== undefined) return (this.app = { pid, windowId });
      if (Date.now() >= deadline)
        throw failure('NO_WINDOW', `${this.options.bundleId} opened no window.`);
      await sleep(POLL_MS, undefined, { signal });
      windows = (await this.call(projectRoot, 'list_windows', { pid }, undefined, signal)).result
        .windows;
    }
  }

  private pickWindow(windows: unknown): number | undefined {
    const { windowTitle } = this.options;
    const found = (Array.isArray(windows) ? windows : [])
      .filter(isRecord)
      .find(
        (window) =>
          window.layer === 0 &&
          window.is_on_screen !== false &&
          (windowTitle === undefined || window.title === windowTitle),
      );
    return typeof found?.window_id === 'number' ? found.window_id : undefined;
  }

  async elements(context: ActionExecutionContext): Promise<UiElement[]> {
    const { pid, windowId } = await this.window(context.projectRoot, context.signal);
    const args = { pid, window_id: windowId, tree_format: 'elements', include_screenshot: false };
    const { result } = await this.call(
      context.projectRoot,
      'get_window_state',
      args,
      undefined,
      context.signal,
    );
    if (result.truncated === true)
      throw failure('WINDOW_TOO_LARGE', 'the window has more elements than one read returns.');
    return Array.isArray(result.elements) ? result.elements.flatMap(parseElement) : [];
  }

  async element(node: Record<string, unknown>, context: ActionExecutionContext) {
    const found = matching(await this.elements(context), node);
    if (found.length !== 1)
      throw new Error(
        `${context.nodeId}: ${found.length || 'no'} elements match ${JSON.stringify(testIdOf(node) ?? node.text ?? node.label)}`,
      );
    return found[0];
  }

  /** Send one input to the app's window, optionally at one element. */
  async input(
    tool: ComputerUseTool,
    args: Record<string, unknown>,
    context: ActionExecutionContext,
    element?: UiElement,
  ): Promise<Record<string, unknown>> {
    const { pid, windowId } = await this.window(context.projectRoot, context.signal);
    const { result } = await this.call(
      context.projectRoot,
      tool,
      {
        ...args,
        delivery_mode: 'background',
        target: { kind: 'window', pid, window_id: windowId },
        ...(element ? { element_token: element.token } : {}),
      },
      element && refOf(element),
      context.signal,
    );
    return { effect: result.effect, ...(element ? refOf(element) : {}) };
  }

  async quit(context: ActionExecutionContext): Promise<void> {
    if (!this.app) return;
    await this.call(context.projectRoot, 'kill_app', { pid: this.app.pid });
    this.app = null;
  }

  /** Keep `computer-use.json` equal to what the node recorded, also when an action failed. */
  async writeEvidence(context: ActionExecutionContext): Promise<void> {
    if (!this.evidence) return;
    const text = `${JSON.stringify(this.evidence, null, 2)}\n`;
    const file = context.resolveArtifactPath(COMPUTER_USE_EVIDENCE_FILE);
    if (this.written === file + text) return;
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
    if (!this.written.startsWith(file))
      context.registerArtifact({
        path: COMPUTER_USE_EVIDENCE_FILE,
        type: 'json',
        mimeType: 'application/json',
        label: 'Computer use: driver, actions and focus',
        category: 'diagnostic',
      });
    this.written = file + text;
  }
}

async function waitFor(
  session: ComputerUseSession,
  node: Record<string, unknown>,
  context: ActionExecutionContext,
): Promise<unknown> {
  const expected = asOptionalString(node.expected, 'ui.wait_for.expected') ?? 'present';
  const absent = ['absent', 'not_present', 'hidden'].includes(expected);
  if (!absent && expected !== 'present' && expected !== 'visible')
    throw new RecipeExecutionError('harness', `ui.wait_for cannot expect "${expected}".`);
  const timeoutMs =
    node.timeout_ms == null ? WAIT_TIMEOUT_MS : asNumber(node.timeout_ms, 'ui.wait_for.timeout_ms');
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = matching(await session.elements(context), node).filter(
      (element) => node.enabled === undefined || element.enabled === node.enabled,
    );
    if (found.length > 0 !== absent) return { matched: true, ...(found[0] ? refOf(found[0]) : {}) };
    if (Date.now() >= deadline)
      throw new RecipeExecutionError(
        'subject',
        `ui.wait_for timed out after ${timeoutMs}ms: expected ${JSON.stringify(testIdOf(node) ?? node.text)} to be ${expected}.`,
      );
    await sleep(POLL_MS, undefined, { signal: context.signal });
  }
}

async function screenshot(
  session: ComputerUseSession,
  node: Record<string, unknown>,
  context: ActionExecutionContext,
): Promise<UiTransportResult> {
  const { pid, windowId } = await session.window(context.projectRoot, context.signal);
  const args = { pid, window_id: windowId, include_screenshot: true };
  const reply = await session.call(
    context.projectRoot,
    'get_window_state',
    args,
    undefined,
    context.signal,
  );
  if (!reply.screenshot) throw failure('NO_SCREENSHOT', 'the driver returned no image.');
  const file =
    asOptionalString(node.path, 'ui.screenshot.path') ??
    `screenshots/${context.nodeId.replaceAll('/', '-')}.png`;
  const target = context.resolveArtifactPath(file);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, Buffer.from(reply.screenshot, 'base64'));
  const artifact: RecipeArtifactManifestEntry = {
    path: file,
    type: 'screenshot',
    mimeType: 'image/png',
    nodeId: context.nodeId,
    label: asOptionalString(node.label, 'ui.screenshot.label') ?? context.nodeId,
    category: asOptionalString(node.category, 'ui.screenshot.category') ?? 'evidence',
  };
  context.registerArtifact(artifact);
  return {
    kind: 'ui-transport-result',
    output: { captured: true, path: file, artifact },
    control: { artifacts: [artifact] },
  };
}

async function lifecycle(
  session: ComputerUseSession,
  node: Record<string, unknown>,
  context: ActionExecutionContext,
): Promise<unknown> {
  const command = asString(node.command ?? node.event, 'app.lifecycle.command');
  if (command !== 'launch' && command !== 'terminate' && command !== 'restart')
    throw new RecipeExecutionError(
      'harness',
      `app.lifecycle on a Mac app does launch, terminate or restart, not "${command}".`,
    );
  if (command !== 'launch') await session.quit(context);
  if (command === 'terminate') return { command };
  return { command, ...(await session.window(context.projectRoot, context.signal)) };
}

async function perform(
  session: ComputerUseSession,
  action: StandardUiAction,
  node: Record<string, unknown>,
  context: ActionExecutionContext,
): Promise<unknown> {
  assertBackgroundDelivery(node);
  switch (action) {
    case 'ui.press':
      return session.input('click', {}, context, await session.element(node, context));
    case 'ui.key_press': {
      const key = asString(node.key, 'ui.key_press.key');
      const element = testIdOf(node) ? await session.element(node, context) : undefined;
      return session.input('press_key', { key }, context, element);
    }
    case 'ui.set_input': {
      const { pid, windowId } = await session.window(context.projectRoot, context.signal);
      const element = await session.element({ test_id: testIdOf(node) }, context);
      const value = String(node.value ?? node.text ?? '');
      const { result } = await session.call(
        context.projectRoot,
        'set_value',
        {
          element_token: element.token,
          value,
          pid,
          window_id: windowId,
        },
        refOf(element),
        context.signal,
      );
      return { committed: result.committed, ...refOf(element) };
    }
    case 'ui.scroll': {
      const element = testIdOf(node) ? await session.element(node, context) : undefined;
      return session.input('scroll', scrollArguments(node), context, element);
    }
    case 'ui.wait_for':
      return waitFor(session, node, context);
    case 'ui.screenshot':
      return screenshot(session, node, context);
    case 'app.status': {
      const lease = await computerUseLeaseStatus(context.projectRoot);
      const app = await session.window(context.projectRoot, context.signal);
      return { ...app, leaseId: lease.leaseId, expiresAt: lease.expiresAt };
    }
    case 'app.lifecycle':
      return lifecycle(session, node, context);
    default:
      throw new RecipeExecutionError('harness', `${action} is not available on a Mac app.`);
  }
}

export function createComputerUseTransport(
  options: CreateComputerUseTransportOptions,
): ComputerUseTransport {
  const session = new ComputerUseSession(options);
  return {
    window: (projectRoot) => session.window(projectRoot),
    async execute(action, node, context) {
      try {
        return await perform(session, action, node, context);
      } finally {
        await session.writeEvidence(context);
      }
    },
  };
}

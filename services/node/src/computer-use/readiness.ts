// readiness.ts: may this Mac be driven, and if not, what a person has to do about it.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { ComputerUseDriverPin, ComputerUseLockedScreenReceipt } from '@farmslot/protocol';

import { measureDriver, verifyDriverSignature } from './driver.js';
import { audioInputs, consoleLocked, osBuild } from './host.js';

export class ComputerUseRefusedError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface ComputerUseHome {
  /** `<code>/tools/cua-driver`: outside the support bundles, whose pruning would drop approvals. */
  toolsDir: string;
  receiptPath: string;
  /** What a person types to run the locked-screen test on this Mac. */
  lockedScreenCommand(app: string, pin: ComputerUseDriverPin): string;
}

export const driverApp = (home: ComputerUseHome, pin: ComputerUseDriverPin) =>
  path.join(home.toolsDir, pin.executableSha256, 'CuaDriver.app');

export async function readReceipt(
  file: string,
): Promise<ComputerUseLockedScreenReceipt | undefined> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const receipt = JSON.parse(text) as Partial<ComputerUseLockedScreenReceipt>;
  const { sha256, osBuild: build, at } = receipt;
  if (typeof sha256 !== 'string' || typeof build !== 'string' || typeof at !== 'string')
    throw new Error(`${file} is not a locked-screen receipt`);
  return { sha256, osBuild: build, at };
}

export interface HostReadiness {
  app: string;
  installed: boolean;
  sha256?: string;
  audioInputs: string[];
  receipt?: ComputerUseLockedScreenReceipt;
  receiptValid: boolean;
  /** The hash and the signature match the pin. Nothing else may be executed. */
  trusted: boolean;
  /** Everything but the driver's own macOS permissions, which only a running driver can read. */
  blockers: string[];
}

export async function signedByPin(
  app: string,
  pin: Pick<ComputerUseDriverPin, 'teamId'>,
): Promise<boolean> {
  try {
    await verifyDriverSignature(app, pin);
    return true;
  } catch (error) {
    console.warn(`[computer-use] ${(error as Error).message}`);
    return false;
  }
}

export async function inspectHost(
  home: ComputerUseHome,
  pin: ComputerUseDriverPin,
): Promise<HostReadiness> {
  const app = driverApp(home, pin);
  const [sha256, inputs, receipt, build, locked] = await Promise.all([
    measureDriver(app),
    audioInputs(),
    readReceipt(home.receiptPath),
    osBuild(),
    consoleLocked(),
  ]);
  const blockers: string[] = [];
  if (sha256 === null) blockers.push(`cua-driver ${pin.version} is not installed.`);
  else if (sha256 !== pin.executableSha256)
    blockers.push(`The installed cua-driver does not match its pinned SHA-256 (${sha256}).`);
  else if (!(await signedByPin(app, pin)))
    blockers.push(`The installed cua-driver is not signed by team ${pin.teamId}.`);
  const trusted = blockers.length === 0;
  const receiptValid = receipt?.sha256 === pin.executableSha256 && receipt.osBuild === build;
  if (sha256 !== null && !receiptValid)
    blockers.push(
      `The locked-screen test has not passed for this driver and macOS ${build}. At the Mac, run: ${home.lockedScreenCommand(app, pin)}`,
    );
  if (locked) blockers.push('The screen is locked.');
  return {
    app,
    installed: sha256 !== null,
    ...(sha256 ? { sha256 } : {}),
    audioInputs: inputs,
    ...(receipt ? { receipt } : {}),
    receiptValid,
    trusted,
    blockers,
  };
}

export function permissionBlockers(permissions: {
  accessibility: boolean;
  screenRecording: boolean;
}): string[] {
  const where = 'in System Settings > Privacy & Security';
  return [
    ...(permissions.accessibility ? [] : [`CuaDriver needs Accessibility ${where}.`]),
    ...(permissions.screenRecording ? [] : [`CuaDriver needs Screen Recording ${where}.`]),
  ];
}

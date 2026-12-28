export interface ScriptedCodexCredit {
  id: string;
  status: 'available' | 'redeemed';
  expiresAt: number;
}

export interface ScriptedCodexCall {
  method: string;
  idempotencyKey: string;
  creditId?: string;
  outcome: string;
}

export interface ScriptedCodexAccount {
  email: string;
  accountId: string;
  used: { primary: number; secondary: number };
  resetsAt: { primary: number; secondary: number };
  credits: ScriptedCodexCredit[];
  keys: Record<string, string>;
  mode: 'answer' | 'silent' | 'exit' | 'stale' | 'old' | 'late';
  calls: ScriptedCodexCall[];
}

export function scriptedAccount(
  email: string,
  accountId: string,
  credits?: string[],
): ScriptedCodexAccount;
export function readAccount(file: string): ScriptedCodexAccount;
export function writeAccount(file: string, account: ScriptedCodexAccount): void;
export function editAccount(file: string, change: (account: ScriptedCodexAccount) => void): void;
export function consumeCalls(file: string): ScriptedCodexCall[];
export function installScriptedCodex(
  executable: string,
  pointer: string,
  accountFile: string,
): void;

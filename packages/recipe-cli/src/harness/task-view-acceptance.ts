import path from 'node:path';

import { WORKER_TERMINAL_CONTRACT_INPUT } from '@farmslot/protocol';
import {
  acceptanceProofSourceFiles,
  type AcceptanceStatusLedger,
  qualifyAcceptanceProofSources,
} from '@farmslot/protocol/contracts/acceptance';

/** The task view's JSON reader: undefined when the file is absent, throws when it is malformed. */
type ReadJson = (file: string) => Record<string, unknown> | undefined;

/** The recorded verdicts as they stand for the checkout's HEAD; the ledger file is not changed. */
export function qualifyTaskProofSource(
  readJson: ReadJson,
  taskDir: string,
  ledger: AcceptanceStatusLedger,
  headSha: string | undefined,
): AcceptanceStatusLedger {
  const documents = new Map<string, unknown>();
  const proven = ledger.criteria.filter(({ verdict }) => verdict === 'proven');
  for (const file of acceptanceProofSourceFiles(proven)) {
    const document = readJson(path.join(taskDir, file));
    if (document) documents.set(file, document);
  }
  const contract = readJson(path.join(taskDir, WORKER_TERMINAL_CONTRACT_INPUT));
  return qualifyAcceptanceProofSources(ledger, documents, {
    headSha,
    uncommittedOutput: contract?.uncommittedOutput === true,
  });
}

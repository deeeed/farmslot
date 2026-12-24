// How a member's machine ends other than by leaving: revoked, never answered, or half enrolled.
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { Methods } from '@farmslot/protocol';

import type { GatewayConnection } from '../../../../packages/cli/src/gateway-client.js';

import { client, pass, readStore, source, startGateway, until } from '../github-identity/stack.mjs';

import {
  CAM,
  enrollmentFile,
  enrollments,
  lastEnrollment,
  gitHubToken,
  poolFile,
  rawNode,
  joinRaw,
  enrolled,
  assertGone,
} from './machines.mjs';

export async function proveEndings(
  running: ChildProcess,
  gatewayEnv: NodeJS.ProcessEnv,
  { admin, member, other }: Record<'admin' | 'member' | 'other', GatewayConnection>,
): Promise<void> {
  let gateway = running;
  // ── Revoke ──
  const second = await joinRaw(member, 'lab');
  (await rawNode(second.machine, second.credential)).close();
  await until(async () => (await enrolled(admin, second.machine))?.state === 'pending', 'waits');
  await admin.call(Methods.NODE_ENROLLMENT_APPROVE, { machine: second.machine });
  const active = await rawNode(second.machine, second.credential);
  await until(() => active.commands.length > 0, 'a registered node is used');
  await admin.call(Methods.NODE_ENROLLMENT_REVOKE, { machine: second.machine });
  await active.closed;
  pass('6b an administrator revokes a machine in use', {
    ...(await assertGone(second.machine, second.credential, second.code)),
  });

  // ── 24 hours without an answer ──
  const late = await joinRaw(member, 'late');
  (await rawNode(late.machine, late.credential)).close();
  await until(() => lastEnrollment(late.machine)?.state === 'pending', 'late waits');
  // ── Two approved machines whose pool files go missing while the gateway is down ──
  const [restored, displaced] = [await joinRaw(member, 'restored'), await joinRaw(member, 'taken')];
  for (const { machine, credential } of [restored, displaced]) {
    (await rawNode(machine, credential)).close();
    await until(() => lastEnrollment(machine)?.state === 'pending', `${machine} waits`);
    await admin.call(Methods.NODE_ENROLLMENT_APPROVE, { machine });
  }
  // ── A credential that went out just before the gateway died ──
  const lost = await joinRaw(member, 'lost');
  assert.equal(lastEnrollment(lost.machine)?.state, 'joining');
  for (const connection of [admin, member, other]) connection.close();
  gateway.kill('SIGKILL');
  await new Promise((resolve) => gateway.once('exit', resolve));
  assert.ok(
    readStore().principals.some(
      ({ subject }) => subject.type === 'node' && subject.machine === lost.machine,
    ),
    'the credential outlived the gateway',
  );
  fs.writeFileSync(
    enrollmentFile,
    JSON.stringify({
      version: 1,
      enrollments: enrollments().map((record) =>
        record.machine === late.machine
          ? { ...record, requestedAt: new Date(Date.now() - 25 * 3_600_000).toISOString() }
          : record,
      ),
    }),
  );
  for (const { machine } of [restored, displaced]) fs.rmSync(poolFile(machine));
  const operatorPool = JSON.parse(fs.readFileSync(poolFile('opbox'), 'utf8'));
  fs.writeFileSync(
    poolFile('operator-second'),
    JSON.stringify({ ...operatorPool, machine: displaced.machine, slots: [] }),
  );
  // The next gateway dies between saving the record and saving the credential.
  // Three enrollments end at its start, and the next record is the one it dies after.
  const records = 1 + 3;
  gateway = await startGateway({
    ...gatewayEnv,
    KILL_AFTER_ENROLLMENT_RECORDS: String(records),
    NODE_OPTIONS: `--import ${pathToFileURL(path.join(source, 'scripts/runner-validation/fixtures/kill-after-enrollment-record.mjs'))}`,
  });
  await assertGone(late.machine, late.credential, late.code);
  assert.equal(lastEnrollment(late.machine)?.endedBecause, 'expired');
  await assertGone(lost.machine, lost.credential, lost.code);
  assert.equal(lastEnrollment(lost.machine)?.endedBecause, 'incomplete');
  pass('24 hours without an answer revokes the credential');
  assert.equal(JSON.parse(fs.readFileSync(poolFile(restored.machine), 'utf8')).slots.length, 0);
  assert.equal(lastEnrollment(restored.machine)?.state, 'active');
  await assertGone(displaced.machine, displaced.credential, displaced.code);
  assert.equal(lastEnrollment(displaced.machine)?.endedBecause, 'incomplete');
  pass('a lost pool file comes back, unless an operator took the name');
  const again = await client(await gitHubToken(CAM));
  const died = new Promise((resolve) => gateway.once('exit', resolve));
  const halfway = await joinRaw(again, 'half').then(
    () => 'returned',
    () => 'no answer',
  );
  await died;
  assert.equal(gateway.signalCode, 'SIGKILL');
  assert.equal(halfway, 'no answer');
  assert.equal(lastEnrollment('cam-gh-half')?.state, 'joining', 'the record was saved');
  gateway = await startGateway(gatewayEnv);
  assert.equal(lastEnrollment('cam-gh-half')?.endedBecause, 'incomplete');
  const strays = readStore().principals.filter(
    ({ subject }) => subject.type === 'node' && subject.machine !== restored.machine,
  );
  assert.deepEqual(strays, [], 'no node identity is left');
  const retry = await client(await gitHubToken(CAM));
  assert.equal((await joinRaw(retry, 'half')).machine, 'cam-gh-half');
  retry.close();
  pass('4 a gateway killed between saving and returning leaves no usable credential', {
    killedAfterRecord: 'incomplete',
    killedAfterCredential: 'incomplete',
    sameNameJoinsAgain: true,
  });
}

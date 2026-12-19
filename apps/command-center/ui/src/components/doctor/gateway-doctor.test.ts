import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { GatewayDoctorSectionId } from '@farmslot/protocol';

import { installFakeGateway } from '../../testing/fake-gateway.js';

// lit picks its server build only when it loads before `document` exists.
await import('lit');

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

test('Refresh all starts every section at once and one slow section holds none back', async (t) => {
  const fake = installFakeGateway(t);
  const { gateway } = await import('../../gateway-client.js');
  const { GatewayDoctor } = await import('./gateway-doctor.js');
  t.after(() => gateway.disconnect());
  gateway.connect();
  await turn();
  assert.equal(gateway.connectionState, 'connected');

  const ids: GatewayDoctorSectionId[] = ['gateway', 'workspace', 'browser'];
  const reply = (sectionIds: GatewayDoctorSectionId[]) => ({
    generatedAt: '2026-01-01T00:00:00.000Z',
    availableSections: ids.map((id) => ({ id, label: id, description: id })),
    requestedSectionIds: sectionIds,
    summary: { ok: 0, warn: 0, fail: 0 },
    sections: sectionIds.map((id) => ({
      id,
      label: id,
      checks: [{ id, label: id, ok: true, detail: 'fine' }],
    })),
  });
  const requestFor = (id: string) => {
    const request = fake.requests.find(
      ({ method, params }) =>
        method === 'gateway.doctor' && JSON.stringify(params) === JSON.stringify({ sectionId: id }),
    );
    assert.ok(request, `${id} was requested`);
    return request.id;
  };

  const doctor = new GatewayDoctor();
  const statuses = () => doctor['sections'].map((section) => section.status);
  const refreshed = doctor['refreshAll']();
  await turn();
  fake.respond('gateway.doctor', { ...reply([]), sections: [] });
  await turn();
  assert.deepEqual(statuses(), ['running', 'running', 'running']);

  const socket = fake.sockets.at(-1)!;
  socket.response(requestFor('browser'), reply(['browser']));
  socket.failure(requestFor('gateway'), { code: 'INTERNAL', message: 'gateway check broke' });
  await turn();
  assert.deepEqual(statuses(), ['error', 'running', 'complete']);
  assert.equal(doctor['loading'], true, 'the refresh lasts until the slow section answers');

  socket.response(requestFor('workspace'), reply(['workspace']));
  await refreshed;
  assert.deepEqual(statuses(), ['error', 'complete', 'complete']);
  assert.equal(doctor['loading'], false);
});

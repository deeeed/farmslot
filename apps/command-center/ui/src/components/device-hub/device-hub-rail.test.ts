import assert from 'node:assert/strict';
import test from 'node:test';

import type { DeviceInventorySource } from '@farmslot/protocol';

import { litText } from '../../testing/lit-text.js';

import { renderDeviceHubRail } from './device-hub-rail.js';

function railText(...sources: DeviceInventorySource[]): string {
  const machine = { machine: 'node-a', online: true, collectedAt: null, sources };
  const ignore = () => {};
  return litText(
    renderDeviceHubRail({
      machines: [machine],
      selectedMachines: [],
      groups: [{ machine, devices: [] }],
      focusedId: '',
      loading: false,
      error: '',
      onMachines: ignore,
      onFocus: ignore,
      onRefresh: ignore,
    }),
  ).replace(/\s+/g, ' ');
}

test('a tool that is not installed is named without the shell error', () => {
  const text = railText({
    tool: 'emulator',
    ok: false,
    notInstalled: true,
    detail: 'zsh:1: command not found: emulator',
  });
  assert.match(text, /emulator is not installed on this host\. Some devices may be missing\./);
  assert.doesNotMatch(text, /command not found|did not answer/);
});

test('a tool that failed keeps its own words, and one that answered says nothing', () => {
  const text = railText(
    { tool: 'simctl', ok: false, detail: 'service invalid' },
    { tool: 'adb', ok: false },
    { tool: 'emulator', ok: true },
  );
  assert.match(text, /simctl did not answer: service invalid\. Some devices may be missing\./);
  assert.match(text, /adb did not answer\. Some devices may be missing\./);
  assert.doesNotMatch(text, /emulator/);
});

// The stack of the voice proofs: a private gateway with a speech service, the built UI, and a
// headless Chrome started here with Chrome's fake microphones.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const cdpPort = Number((process.env.FARMSLOT_CDP_PORT ??= '9371'));
process.env.WORKBENCH_PROOF_GATEWAY_PORT ??= '8871';
process.env.WORKBENCH_PROOF_UI_PORT ??= '5871';
// First: it names the ports before the stack reads them.
const { env, runProof, ui, until } = await import('../../scripts/lib/sessions-proof-stack.mjs');
const { fakeMicrophone } = await import('../../scripts/lib/voice-proof-microphone.mjs');
const { CdpSession } = await import('../../../../packages/recipe-runner/src/runtime/cdp.ts');

/**
 * Runs `prove` with the usual proof context, and `hear(amplitude)` for what the microphones pick
 * up, `say(text)` for what the speech service answers and `grant(setting)` for the permission.
 */
export async function runVoiceProof(stateBody, spokenFirst, prove) {
  const profile = mkdtempSync(path.join(tmpdir(), 'voice-proof-chrome-'));
  const { heardFile, hear } = fakeMicrophone(profile);
  let spoken = spokenFirst;
  const say = (text) => void (spoken = text);

  /** The gateway's speech service, as an OpenAI-compatible server. */
  const provider = createServer((request, response) => {
    request.resume().on('end', () => {
      response.setHeader('Content-Type', 'text/event-stream');
      response.end(`data: ${JSON.stringify({ type: 'transcript.text.done', text: spoken })}\n\n`);
    });
  });

  hear(0.5);
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));
  Object.assign(env, {
    FARMSLOT_VOICE_STT_ENABLED: '1',
    FARMSLOT_VOICE_STT_URL: `http://127.0.0.1:${provider.address().port}`,
    FARMSLOT_VOICE_STT_MODEL: 'proof-transcribe',
  });
  const chrome = spawn(
    process.env.FARMSLOT_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    [
      '--headless=new',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${heardFile}`,
      // The sandboxed audio service could not read that file.
      '--disable-features=AudioServiceSandbox',
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  const version = () => fetch(`http://127.0.0.1:${cdpPort}/json/version`);
  const withPermission = async (context) => {
    const { webSocketDebuggerUrl } = await (await version()).json();
    const browser = await CdpSession.connect(webSocketDebuggerUrl);
    try {
      const { targetInfo } = await context.page.session.call('Target.getTargetInfo');
      const grant = (setting) =>
        browser.call('Browser.setPermission', {
          origin: ui,
          permission: { name: 'microphone' },
          setting,
          browserContextId: targetInfo.browserContextId,
        });
      await context.page.session.call('Page.enable');
      await grant('granted');
      return await prove({ ...context, grant, hear, say });
    } finally {
      browser.close();
    }
  };
  try {
    const up = () =>
      version().then(
        (response) => response.ok,
        () => false,
      );
    await until(up, 'Chrome');
    await runProof(
      'apps/command-center/scripts/launch-memory-proof-seed.mts',
      stateBody,
      withPermission,
      { built: true },
    );
  } finally {
    provider.close();
    const exited = new Promise((resolve) => chrome.once('exit', resolve));
    chrome.kill('SIGTERM');
    await exited;
    // Its helpers outlive it for a moment, and would write to the profile while it is deleted.
    spawnSync('pkill', ['-KILL', '-f', profile]);
    await delay(200);
    rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  }
}

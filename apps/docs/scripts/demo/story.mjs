// The demo farm shown in the docs: one AudioLab feature split over four lanes.
// The gateway, host and clients are real. The agents are scripted, and this file is their script.
/**
 * Apple refuses listings that name another mobile platform, so DEMO_STORE=apple proves the last lane on
 * an iPad. The lane keeps its `android` key.
 */
const APPLE = [
  [/^android$/, 'ios'],
  ['adb devices', 'xcrun simctl list devices booted'],
  ['emulator-5554  device', 'iPad Pro 13-inch (Booted)'],
  ['adb install -r audiolab-demo.apk', 'xcrun simctl install booted audiolab-demo.app'],
  ['platform=android', 'platform=ipad'],
  [/Android/g, 'iPad'],
  [/emulator/g, 'simulator'],
];
const told = (story) =>
  process.env.DEMO_STORE === 'apple'
    ? JSON.parse(JSON.stringify(story), (_key, value) =>
        typeof value === 'string'
          ? APPLE.reduce((text, [from, to]) => text.replace(from, to), value)
          : value,
      )
    : story;

export const MACHINE = 'studio-mac';
export const PROJECT = 'audiolab';

/** The second machine, and the slots on each. A slot with a `flow` has a run in progress. */
export const MINI = 'mac-mini';
export const FLEET = told({
  [MACHINE]: [
    {
      id: 'studio-1',
      platform: 'ios',
      branch: 'trim-silence',
      flow: 'dev',
      ticket: 'AUDIO-15',
      summary: 'Trim long silences',
    },
    { id: 'studio-2', platform: 'web', branch: 'main' },
  ],
  [MINI]: [
    {
      id: 'mini-1',
      platform: 'ios',
      branch: 'speaker-colors',
      flow: 'qa',
      ticket: 'AUDIO-12',
      summary: 'Check speaker colors on iPhone',
    },
    {
      id: 'mini-2',
      platform: 'android',
      branch: 'speaker-colors',
      flow: 'qa',
      ticket: 'AUDIO-12',
      summary: 'Check speaker colors on Android',
    },
  ],
});

const say = (text) => ({ say: text });
const run = (command, output) => ({ run: command, output });
const edit = (...paths) => ({ edit: paths });

export const LANES = told({
  lead: {
    name: 'Lead',
    runner: 'claude',
    turns: [
      {
        ask: 'Give each speaker their own waveform color, on web, iPhone and Android. Silent parts stay gray.',
        steps: [
          run('farmslot quota', 'claude 62% left   codex 81% left   cursor 94% left'),
          say(
            [
              'I split it into three lanes.',
              '',
              '| Lane | Job | Runner |',
              '| --- | --- | --- |',
              '| Waveform colors | Add `speakerColors` to the player | Codex |',
              '| Android check | Replay the recipe on Android | Codex |',
              '| Docs page | Document the new prop | Claude |',
              '',
              'Done means each speaker has a color on all three platforms, and silent bars stay gray. Codex has the most quota left, so it takes the code.',
            ].join('\n'),
          ),
        ],
      },
      {
        ask: 'How far are we?',
        steps: [
          say(
            [
              'The code is ready and the recipe passes on web and iPhone.',
              '',
              '- **Waveform colors** is done. Before and after clips are attached to the run.',
              '- **Android check** needs you. It wants to install the demo app on the emulator.',
              '- **Docs page** is on its last step.',
            ].join('\n'),
          ),
        ],
      },
    ],
  },
  colors: {
    name: 'Waveform colors',
    runner: 'codex',
    parent: 'lead',
    turns: [
      {
        ask: 'Add a color per speaker to the waveform player. Silent bars stay gray. Prove it with the two-speaker sample.',
        steps: [
          run(
            'rg -n "speakerId" packages/audio-ui/src',
            'src/types/waveform.ts:7: speakerId?: number',
          ),
          say(
            'Each bar already knows its speaker. The player ignores it, so I will add one optional prop.',
          ),
          edit(
            'packages/audio-ui/src/WaveformPreview/WaveformPreview.tsx',
            'packages/audio-ui/src/AudioPlayerWidget/AudioPlayerWidget.tsx',
          ),
          run('farmslot recipe run speaker-colors platform=web', 'pass  3 of 3 claims proven'),
          run('farmslot recipe run speaker-colors platform=ios', 'pass  3 of 3 claims proven'),
          say(
            [
              '`speakerColors` works on web and iPhone.',
              '',
              '- Each speaker has a color.',
              '- Silent bars stay gray.',
              '- Players without the prop look the same as before.',
              '',
              'The second recipe run was a replay, so it used no model tokens.',
            ].join('\n'),
          ),
        ],
      },
    ],
    work: {
      title: 'Color each speaker',
      steps: ['Reproduce it', 'Add speakerColors', 'Prove it on web and iPhone'],
      done: 3,
    },
  },
  android: {
    name: 'Android check',
    folder: 'android',
    runner: 'codex',
    parent: 'lead',
    turns: [
      {
        ask: 'Replay the speaker-colors recipe on Android.',
        steps: [
          run('adb devices', 'emulator-5554  device'),
          say('The recipe is ready. I need the demo build on the emulator first.'),
          { approve: 'adb install -r audiolab-demo.apk' },
          run('farmslot recipe run speaker-colors platform=android', 'pass  3 of 3 claims proven'),
          say(
            'Android passes too. All three claims hold, with the same recipe and no model tokens.',
          ),
        ],
      },
    ],
    work: {
      title: 'Prove it on Android',
      steps: ['Find the emulator', 'Install the demo app', 'Replay the recipe'],
      done: 1,
    },
  },
  docs: {
    name: 'Docs page',
    runner: 'claude',
    parent: 'lead',
    turns: [
      {
        ask: 'Document speakerColors on the player page, with one example.',
        steps: [
          run('sed -n 1,80p documentation_site/docs/audio-ui/player.md', '# Audio player'),
          edit('documentation_site/docs/audio-ui/player.md'),
          say(
            'I added the prop to the table and one two-speaker example. Now I am checking that the docs site builds.',
          ),
          { run: 'yarn docs:build', hold: true },
        ],
      },
    ],
    work: {
      title: 'Document speakerColors',
      steps: ['Add the prop', 'Add an example', 'Build the site'],
      done: 2,
    },
  },
});

/** Asked while the clip records. */
export const FOLLOW_UP = {
  ask: 'Add a legend with the speaker names.',
  steps: [
    run(
      'farmslot chat send "Waveform colors" --message "Add a legend with the speaker names"',
      'Sent.',
    ),
    say(
      [
        'I sent it to **Waveform colors**.',
        '',
        'Done means the legend shows both names in the same colors as their bars. The recipe gets one new claim for it.',
      ].join('\n'),
    ),
  ],
};

/** Co-Pilot greets once, then answers across every lane. */
export const COPILOT = told([
  { ask: 'bootstrap.md', steps: [say('Co-Pilot ready.')] },
  {
    ask: 'What needs me?',
    steps: [
      run('farmslot chat list', '4 chats   1 waiting   1 review'),
      say(
        [
          'Two things.',
          '',
          '1. **Android check** wants to install the demo app on the emulator. Approve it to finish the last platform.',
          '2. **AUDIO-12** is ready for your review. All three claims pass, with before and after for each speaker.',
          '',
          'The docs lane is still building. It does not need you.',
        ].join('\n'),
      ),
    ],
  },
]);

/** What the lanes shared: a board, a note and the pull request. */
export const DROPS = told([
  {
    slug: 'speaker-colors-pr',
    label: 'Speaker colors pull request',
    kind: 'link',
    text: 'https://github.com/acme/audiolab/pull/212',
  },
  {
    slug: 'speaker-colors-notes',
    label: 'Release notes draft',
    contentType: 'text/markdown',
    body: '# audio-ui\n\n- `speakerColors` gives each speaker a waveform color.\n- Silent parts stay gray.\n',
  },
  {
    slug: 'speaker-colors-board',
    label: 'Speaker colors, before and after',
    contentType: 'text/html',
    body: `<!doctype html><meta name="viewport" content="width=device-width"><style>
body{margin:0;padding:28px;font:16px/1.5 system-ui;background:#0f1117;color:#e8eaf0}
main{max-width:900px;margin:auto}h1{font-size:26px;margin:0 0 4px}p{color:#a3a9b8;margin:0 0 22px}
div{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:18px}
figure{margin:0}img{width:100%;border-radius:12px;display:block}figcaption{margin:8px 2px;color:#a3a9b8}</style>
<main><h1>Speaker colors</h1><p>Same recording, same moment. Silent parts stay gray.</p><div>
<figure><img src="{{before.png}}"><figcaption>Before</figcaption></figure>
<figure><img src="{{after.png}}"><figcaption>After</figcaption></figure></div></main>`,
  },
]);

/** What the demo `codexbar` reports: percentage used in the short and the weekly window. */
export const QUOTA = {
  claude: { plan: 'Max', used: [38, 52], resetsInHours: [2, 50] },
  codex: { plan: 'Pro', used: [19, 23], resetsInHours: [3, 98] },
  cursor: { plan: 'Pro', used: [6, 12], resetsInHours: [4, 140] },
};

/** The criteria of the run, in the order the reviewer reads them. */
export const CRITERIA = [
  { text: 'Each speaker has their own color.', proofMode: 'state' },
  { text: 'Silent parts stay gray.', proofMode: 'state' },
  { text: 'Players without speakerColors look the same as before.', proofMode: 'state' },
];

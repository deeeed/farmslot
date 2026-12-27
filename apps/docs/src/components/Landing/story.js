// The drawn story at the top of the page. `Stage` moves the same few pieces from beat to beat.
export const BEATS = [
  { id: 'ask', caption: 'Ask once' },
  { id: 'split', caption: 'Split the work' },
  { id: 'claim', caption: 'Hear the claim' },
  { id: 'prove', caption: 'Prove it' },
  { id: 'decide', caption: 'Decide' },
];

/** What the drawing shows at each beat, for people who cannot see it. */
export const DRAWN = {
  ask: 'Drawing: you ask, "Give each speaker their own color. Silent parts stay gray."',
  split:
    'Drawing: on your laptop, Codex adds the colors and Claude writes the docs. On a Mac mini, Codex checks on iPhone and Cursor checks on Android.',
  claim:
    'Drawing: Codex says, "Done! Each speaker has their own color now." The work is not proven.',
  prove:
    'Drawing: a check runs in the app and proves three things. Each speaker has a color, silent parts stay gray, and the colors hold while it plays.',
  decide: 'Drawing: a phone shows that 3 of 3 checks are proven, with a button to approve.',
};

export const REQUEST = 'Give each speaker their own color. Silent parts stay gray.';

export const MACHINES = [
  { id: 'laptop', name: 'Your laptop' },
  { id: 'mini', name: 'Mac mini' },
];

export const AGENTS = [
  { id: 'colors', job: 'Add the colors', agent: 'Codex' },
  { id: 'docs', job: 'Write the docs', agent: 'Claude' },
  { id: 'iphone', job: 'Check on iPhone', agent: 'Codex' },
  { id: 'android', job: 'Check on Android', agent: 'Cursor' },
];

export const CLAIMS = [
  { claim: 'Each speaker has a color', check: 'Reading the bar colors' },
  { claim: 'Silent parts stay gray', check: 'Looking at the pauses' },
  { claim: 'Colors hold while it plays', check: 'Playing past a change of speaker' },
];

const COUNT = 56;
/** One bar of the drawn interview: its height in percent and who speaks. */
export const WAVE = Array.from({ length: COUNT }, (_, index) => {
  const turn = Math.floor(index / 8);
  const silent = index % 8 === 7 || (index > 30 && index < 34);
  const size = 24 + 70 * Math.abs(Math.sin(index * 0.83) * Math.cos(index * 0.31 + turn));
  return { speaker: silent ? 'silent' : turn % 2 ? 'guest' : 'host', size: silent ? 7 : size };
});

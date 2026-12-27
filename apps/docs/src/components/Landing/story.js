// The drawn story at the top of the page. `Stage` moves the same few pieces from beat to beat.
export const BEATS = [
  { id: 'ask', caption: 'Ask once' },
  { id: 'split', caption: 'Split the work' },
  { id: 'claim', caption: 'Hear the claim' },
  { id: 'prove', caption: 'Prove it' },
  { id: 'decide', caption: 'Decide' },
];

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

import times from '../../data/replay-steps.json';

import { BEATS } from './story';

// The page is told like one of Farmslot's own recordings: a caption and a timeline follow the scroll.
export const SCENES = [
  ...BEATS,
  { id: 'real', caption: 'See a real run' },
  { id: 'what', caption: 'Use it on any repo' },
  { id: 'watch', caption: 'Watch every agent' },
  { id: 'phone', caption: 'Take it with you' },
  { id: 'cost', caption: 'Spend fewer tokens' },
  { id: 'reference', caption: 'Follow AudioLab' },
  { id: 'note', caption: 'Why I built it' },
  { id: 'yours', caption: 'Make it yours' },
];

export const VIEWS = [
  {
    title: 'Everything at once',
    body: 'Up to eight agents side by side. A red border means one needs you.',
    image: '/img/demos/close-lanes.png',
    alt: 'Four agent chats side by side, one of them waiting for approval',
  },
  {
    title: 'The step it is on',
    body: 'What is done, what is running and what comes next.',
    image: '/img/demos/close-work.png',
    alt: 'An agent chat with its three work steps beside it, the second one in progress',
  },
  {
    title: 'What it needs from you',
    body: 'Approvals, questions and finished runs, in one list.',
    image: '/img/demos/close-needs-you.png',
    alt: 'One run to review and one chat waiting for approval',
  },
  {
    title: 'The machine it runs on',
    body: 'Every slot on every machine, busy or free.',
    image: '/img/demos/close-fleet.png',
    alt: 'A Mac mini running two QA checks while another Mac runs a dev task',
  },
  {
    title: 'What you have left',
    body: 'The quota on each AI subscription, before you hand out more work.',
    image: '/img/demos/close-quota.png',
    alt: 'Quota used on three AI subscriptions',
  },
];

/** The recorded steps in short, timed by the run itself. */
export const STEPS = [
  { title: 'Open the interview', from: times.ready.from, to: times.look.from },
  {
    title: 'Each speaker has their own color',
    from: times.look.from,
    to: times.speakers.to,
    proves: true,
  },
  {
    title: 'Silent parts stay gray',
    from: times['look-silence'].from,
    to: times.silence.to,
    proves: true,
  },
  { title: 'Play it past a change of speaker', from: times.play.from, to: times.playing.to },
  {
    title: 'The colors hold while it plays',
    from: times['colors-playing'].from,
    to: times.hold.to,
    proves: true,
  },
];

import { Arrow, Box, Diagram } from './primitives';

const CHAT_WIDE = ['Claude, Codex, Gemini,', 'Cursor, OpenCode and Pi'];
const CHAT_NARROW = ['Claude, Codex, Gemini, Cursor,', 'OpenCode and Pi'];
const DROP_LINES = ['Pages, notes and images', 'at a link that stays put'];
const EVAL_LINES = ['One task, several setups,', 'results side by side'];

function SteerWide({ id }) {
  const columns = [1, 263, 525];
  return (
    <>
      <Box
        x={1}
        y={1}
        w={234}
        h={62}
        tone="steer"
        title="Command Center"
        lines={['Browser and desktop app']}
      />
      <Box x={263} y={1} w={234} h={62} tone="steer" title="Companion" lines={['Phone app']} />
      <Box x={525} y={1} w={234} h={62} tone="steer" title="CLI" lines={['Terminal and scripts']} />
      {columns.map((x) => (
        <g key={x}>
          <Arrow id={id} both d={`M${x + 117} 68v28`} />
          <Arrow id={id} both d={`M${x + 117} 172v28`} />
        </g>
      ))}
      <Box
        x={1}
        y={101}
        w={758}
        h={66}
        tone="where"
        title="Gateway"
        lines={['Every screen reads the same runs, chats and approvals']}
      />
      <Box
        x={1}
        y={205}
        w={234}
        h={100}
        tone="steer"
        eyebrow="Talk"
        title="Native Chat"
        lines={CHAT_WIDE}
      />
      <Box
        x={263}
        y={205}
        w={234}
        h={100}
        tone="steer"
        eyebrow="Share"
        title="Drops"
        lines={DROP_LINES}
      />
      <Box
        x={525}
        y={205}
        w={234}
        h={100}
        tone="steer"
        eyebrow="Measure"
        title="Evals"
        lines={EVAL_LINES}
      />
    </>
  );
}

function SteerNarrow({ id }) {
  return (
    <>
      <Box
        x={1}
        y={1}
        w={338}
        h={62}
        tone="steer"
        title="Command Center"
        lines={['Browser and desktop app']}
      />
      <Box x={1} y={71} w={165} h={62} tone="steer" title="Companion" lines={['Phone app']} />
      <Box
        x={174}
        y={71}
        w={165}
        h={62}
        tone="steer"
        title="CLI"
        lines={['Terminal and scripts']}
      />
      <Arrow id={id} both d="M170 138v28" />
      <Box
        x={1}
        y={171}
        w={338}
        h={84}
        tone="where"
        title="Gateway"
        lines={['Every screen reads the same runs,', 'chats and approvals']}
      />
      <Arrow id={id} both d="M170 260v28" />
      <Box
        x={1}
        y={293}
        w={338}
        h={100}
        tone="steer"
        eyebrow="Talk"
        title="Native Chat"
        lines={CHAT_NARROW}
      />
      <Box
        x={1}
        y={403}
        w={338}
        h={100}
        tone="steer"
        eyebrow="Share"
        title="Drops"
        lines={DROP_LINES}
      />
      <Box
        x={1}
        y={513}
        w={338}
        h={100}
        tone="steer"
        eyebrow="Measure"
        title="Evals"
        lines={EVAL_LINES}
      />
    </>
  );
}

export function SteerAndMeasure() {
  return (
    <Diagram
      id="mm-steer"
      title="How you steer and measure work"
      desc="Command Center, Companion and the CLI all read the gateway. Through it you use Native Chat, Drops and Evals."
      caption="Pick up any screen. The gateway keeps them in step."
      wide={{ draw: SteerWide, height: 306 }}
      narrow={{ draw: SteerNarrow, height: 614 }}
    />
  );
}

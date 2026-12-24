import { Arrow, Box, Diagram, Label } from './primitives';

const STEPS = [
  { title: 'Prepare', lines: ['Sync the checkout and', "run the pack's checks"] },
  { title: 'Worker', lines: ['An agent writes the code', 'and a recipe'] },
  { title: 'Recipe proof', lines: ['Use the app, assert,', 'keep the evidence'] },
  {
    title: 'Independent review',
    lines: ['COLD starts a new session,', 'WARM resumes the last one'],
  },
  { title: 'Human gate', tone: 'steer', lines: ['You read the evidence', 'and decide'] },
  { title: 'Publish and CI watch', lines: ['Open the pull request and', 'follow its checks'] },
];

function Step({ index, ...place }) {
  const step = STEPS[index];
  return <Box tone="proof" {...step} {...place} eyebrow={`Step ${index + 1}`} />;
}

function RunWide({ id }) {
  const size = { w: 222, h: 100 };
  return (
    <>
      <Step index={0} x={1} y={1} {...size} />
      <Step index={1} x={269} y={1} {...size} />
      <Step index={2} x={537} y={1} {...size} />
      <Step index={3} x={537} y={201} {...size} />
      <Step index={4} x={269} y={201} {...size} />
      <Step index={5} x={1} y={201} {...size} />
      <Arrow id={id} d="M226 51h39" />
      <Arrow id={id} d="M494 51h39" />
      <Arrow id={id} d="M720 105v92" />
      <Arrow id={id} d="M534 251h-39" />
      <Arrow id={id} d="M266 251h-39" />
      <Arrow id={id} back d="M556 198 462 106" />
      <Arrow id={id} back d="M380 198v-92" />
      <Arrow id={id} back d="M204 198 298 106" />
      <Label x={532} y={150}>
        reviewer asks for a fix
      </Label>
      <Label x={390} y={174}>
        you ask for a fix
      </Label>
      <Label x={228} y={150} anchor="end">
        CI fails
      </Label>
    </>
  );
}

function RunNarrow({ id }) {
  const at = (index) => 1 + index * 128;
  return (
    <>
      {STEPS.map((step, index) => (
        <g key={step.title}>
          <Step index={index} x={1} y={at(index)} w={266} h={100} />
          {index < STEPS.length - 1 ? <Arrow id={id} d={`M134 ${at(index) + 102}v22`} /> : null}
        </g>
      ))}
      {[3, 4, 5].map((index) => (
        <Arrow
          key={index}
          id={id}
          back
          d={`M269 ${at(index) + 50}H${276 + index * 8}V${at(1) + 86 - index * 12}H272`}
        />
      ))}
    </>
  );
}

export function RunLifecycle() {
  return (
    <Diagram
      id="mm-run"
      title="The life of a run"
      desc="Prepare, worker, recipe proof, independent review, human gate, then publish and CI watch. A reviewer, a person or failing CI can send the work back to the worker."
      caption="Solid arrows move the run forward. Dashed arrows send it back to the worker."
      wide={{ draw: RunWide, height: 303 }}
      narrow={{ draw: RunNarrow, height: 743 }}
    />
  );
}

const PROOF = [
  { title: 'Claim', lines: ['Pause stops the', 'recording clock'] },
  { title: 'Action', lines: ['Press Record,', 'then press Pause'] },
  { title: 'Assertion', lines: ['The clock ran, and', 'now it stands still'] },
  { title: 'Evidence', lines: ['Trace, screenshots', 'and a verdict'] },
];

function ProofWide({ id }) {
  return PROOF.map((part, index) => (
    <g key={part.title}>
      <Box tone="proof" {...part} x={1 + index * 197} y={1} w={167} h={80} />
      {index < PROOF.length - 1 ? <Arrow id={id} d={`M${171 + index * 197} 41h24`} /> : null}
    </g>
  ));
}

function ProofNarrow({ id }) {
  return PROOF.map((part, index) => (
    <g key={part.title}>
      <Box tone="proof" {...part} x={1} y={1 + index * 108} w={338} h={80} />
      {index < PROOF.length - 1 ? <Arrow id={id} d={`M170 ${83 + index * 108}v22`} /> : null}
    </g>
  ));
}

export function RecipeProof() {
  return (
    <Diagram
      id="mm-proof"
      title="How a recipe proves a claim"
      desc="A claim leads to an action in the real app, then an assertion about the result, then stored evidence with a verdict."
      caption="An example for an audio recorder. The action alone proves nothing. The assertion does."
      wide={{ draw: ProofWide, height: 82 }}
      narrow={{ draw: ProofNarrow, height: 406 }}
    />
  );
}

function GraphWide({ id }) {
  return (
    <>
      <Box
        x={1}
        y={76}
        w={190}
        h={78}
        tone="proof"
        title="Audio library"
        lines={['Add pause support']}
      />
      <Box
        x={285}
        y={1}
        w={190}
        h={78}
        tone="proof"
        title="Demo app"
        lines={['Add a Pause button']}
      />
      <Box x={285} y={151} w={190} h={78} tone="proof" title="Docs" lines={['Explain pausing']} />
      <Box
        x={569}
        y={76}
        w={190}
        h={78}
        tone="steer"
        title="Human gate"
        lines={['You try the demo']}
      />
      <Arrow id={id} d="M194 102C240 96 236 44 281 41" />
      <Arrow id={id} d="M194 128C240 134 236 186 281 189" />
      <Arrow id={id} back d="M380 82v65" />
      <Label x={390} y={119}>
        finishes after
      </Label>
      <Arrow id={id} d="M478 41C524 44 520 96 565 102" />
      <Arrow id={id} d="M478 189C524 186 520 134 565 128" />
    </>
  );
}

function GraphNarrow({ id }) {
  return (
    <>
      <Box
        x={75}
        y={1}
        w={190}
        h={64}
        tone="proof"
        title="Audio library"
        lines={['Add pause support']}
      />
      <Box
        x={1}
        y={117}
        w={152}
        h={64}
        tone="proof"
        title="Demo app"
        lines={['Add Pause button']}
      />
      <Box x={187} y={117} w={152} h={64} tone="proof" title="Docs" lines={['Explain pausing']} />
      <Box
        x={75}
        y={233}
        w={190}
        h={64}
        tone="steer"
        title="Human gate"
        lines={['You try the demo']}
      />
      <Arrow id={id} d="M130 68 92 113" />
      <Arrow id={id} d="M210 68 248 113" />
      <Arrow id={id} back d="M156 149h27" />
      <Arrow id={id} d="M92 184 130 229" />
      <Arrow id={id} d="M248 184 210 229" />
    </>
  );
}

export function WorkGraph() {
  return (
    <Diagram
      id="mm-graph"
      title="A small work graph"
      desc="The audio library change comes first. The demo app and the docs start after it. The docs can only finish after the demo app. A human gate comes last."
      caption="A solid arrow means the next task cannot start yet. The dashed arrow means the docs may start, but they finish after the demo app."
      wide={{ draw: GraphWide, height: 230 }}
      narrow={{ draw: GraphNarrow, height: 298 }}
    />
  );
}

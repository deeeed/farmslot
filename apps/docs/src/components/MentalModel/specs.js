import { Arrow, Box, Diagram } from './primitives';

const SPEC_LINES = ['Recipes, task folders,', 'Observable Work and the gateway API'];

function SpecsWide({ id }) {
  return (
    <>
      <Box
        x={1}
        y={1}
        w={367}
        h={84}
        tone="where"
        eyebrow="Recommended"
        title="Farmslot apps"
        lines={['Command Center, Companion and CLI']}
      />
      <Box
        x={392}
        y={1}
        w={367}
        h={84}
        dashed
        eyebrow="Your choice"
        title="Your own client"
        lines={['A dashboard, a bot or a script']}
      />
      <Arrow id={id} both d="M184 90v28" />
      <Arrow id={id} both d="M575 90v28" />
      <Box x={1} y={123} w={758} h={86} tone="proof" title="Specs" lines={SPEC_LINES} />
      <Arrow id={id} both d="M184 214v28" />
      <Arrow id={id} both d="M575 214v28" />
      <Box
        x={1}
        y={247}
        w={367}
        h={84}
        tone="where"
        eyebrow="Recommended"
        title="Farmslot services"
        lines={['Gateway, node and recipe engine']}
      />
      <Box
        x={392}
        y={247}
        w={367}
        h={84}
        dashed
        eyebrow="Your choice"
        title="Your own worker or runner"
        lines={['Any agent that follows the specs']}
      />
    </>
  );
}

function SpecsNarrow({ id }) {
  return (
    <>
      <Box
        x={1}
        y={1}
        w={338}
        h={84}
        tone="where"
        eyebrow="Recommended"
        title="Farmslot apps"
        lines={['Command Center, Companion and CLI']}
      />
      <Box
        x={1}
        y={95}
        w={338}
        h={84}
        dashed
        eyebrow="Your choice"
        title="Your own client"
        lines={['A dashboard, a bot or a script']}
      />
      <Arrow id={id} both d="M170 184v28" />
      <Box x={1} y={217} w={338} h={86} tone="proof" title="Specs" lines={SPEC_LINES} />
      <Arrow id={id} both d="M170 308v28" />
      <Box
        x={1}
        y={341}
        w={338}
        h={84}
        tone="where"
        eyebrow="Recommended"
        title="Farmslot services"
        lines={['Gateway, node and recipe engine']}
      />
      <Box
        x={1}
        y={435}
        w={338}
        h={84}
        dashed
        eyebrow="Your choice"
        title="Your own worker or runner"
        lines={['Any agent that follows the specs']}
      />
    </>
  );
}

export function SpecsDiagram() {
  return (
    <Diagram
      id="mm-specs"
      title="Specs and implementations"
      desc="The specs sit in the middle. Farmslot apps and services implement them, and your own client, worker or runner can implement them too."
      caption="Solid boxes ship with Farmslot. Dashed boxes are yours to build on the same specs."
      wide={{ draw: SpecsWide, height: 332 }}
      narrow={{ draw: SpecsNarrow, height: 520 }}
    />
  );
}

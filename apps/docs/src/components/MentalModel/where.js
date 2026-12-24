import { Arrow, Box, Diagram, Label } from './primitives';
import styles from './styles.module.css';

function Node({ x, y, w, h, title, children }) {
  return (
    <g data-box={title}>
      <rect className={styles.area} x={x} y={y} width={w} height={h} rx="12" />
      <text className={styles.title} x={x + 14} y={y + 27}>
        {title}
      </text>
      {children}
    </g>
  );
}

const SLOT_LINES = ['Isolated copy of the app', 'with its own ports'];
const WORKSPACE_LINES = ['Any folder you open', 'a chat in'];
const PACK_LINES = ['Install steps', 'Health checks', 'Task templates', 'Recipes'];

function WhereWide({ id }) {
  return (
    <>
      <Box
        x={230}
        y={1}
        w={529}
        h={66}
        tone="where"
        title="Gateway"
        lines={['Holds every run, slot claim and approval']}
      />
      <Arrow id={id} both d="M360 72v44" />
      <Arrow id={id} both d="M630 72v44" />
      <Label x={495} y={98} anchor="middle">
        commands out, events back
      </Label>
      <Node x={230} y={121} w={257} h={222} title="Node on your laptop">
        <Box x={244} y={162} w={229} h={78} tone="where" title="Slot 1" lines={SLOT_LINES} />
        <Box x={244} y={252} w={229} h={78} tone="where" title="Slot 2" lines={SLOT_LINES} />
      </Node>
      <Node x={502} y={121} w={257} h={222} title="Node on a server">
        <Box x={516} y={162} w={229} h={78} tone="where" title="Slot 3" lines={SLOT_LINES} />
        <Box
          x={516}
          y={252}
          w={229}
          h={78}
          dashed
          title="Standalone workspace"
          lines={WORKSPACE_LINES}
        />
      </Node>
      <Box x={1} y={162} w={170} h={126} tone="where" title="Project pack" lines={PACK_LINES} />
      <Arrow id={id} d="M175 201h64" />
      <Label x={1} y={314}>
        describes how to set
      </Label>
      <Label x={1} y={332}>
        up every slot
      </Label>
    </>
  );
}

function WhereNarrow({ id }) {
  return (
    <>
      <Box
        x={1}
        y={1}
        w={338}
        h={66}
        tone="where"
        title="Gateway"
        lines={['Holds every run, slot claim and approval']}
      />
      <Arrow id={id} both d="M34 72v38" />
      <Label x={50} y={96}>
        commands out, events back
      </Label>
      <Node x={1} y={115} w={338} h={216} title="Node on your laptop">
        <Box x={15} y={154} w={310} h={78} tone="where" title="Slot 1" lines={SLOT_LINES} />
        <Box x={15} y={242} w={310} h={78} tone="where" title="Slot 2" lines={SLOT_LINES} />
      </Node>
      <Node x={1} y={345} w={338} h={216} title="Node on a server">
        <Box x={15} y={384} w={310} h={78} tone="where" title="Slot 3" lines={SLOT_LINES} />
        <Box
          x={15}
          y={472}
          w={310}
          h={78}
          dashed
          title="Standalone workspace"
          lines={WORKSPACE_LINES}
        />
      </Node>
      <Arrow id={id} d="M34 606v-40" />
      <Label x={50} y={591}>
        describes how to set up every slot
      </Label>
      <Box x={1} y={610} w={338} h={126} tone="where" title="Project pack" lines={PACK_LINES} />
    </>
  );
}

export function WhereWorkRuns() {
  return (
    <Diagram
      id="mm-where"
      title="Where work runs"
      desc="One gateway talks to a node on each machine. Nodes hold slots, which a project pack describes, and workspaces, which are plain folders."
      caption="Scheduled runs go to slots. The scheduler never picks the dashed workspace."
      wide={{ draw: WhereWide, height: 345 }}
      narrow={{ draw: WhereNarrow, height: 738 }}
    />
  );
}

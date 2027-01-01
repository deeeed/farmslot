import type { GatewayDoctorSectionDefinition } from '@farmslot/protocol';

export const DOCTOR_SECTION_DEFINITIONS: GatewayDoctorSectionDefinition[] = [
  {
    id: 'gateway',
    label: 'Gateway',
    description: 'Gateway version, checkout freshness, and connected node summary.',
  },
  {
    id: 'workspace',
    label: 'Workspace',
    description: 'Imported projects and configured farm slots.',
  },
  {
    id: 'readiness',
    label: 'Pack readiness',
    description: 'Declared project requires (tools, env, files) with exact fix commands.',
  },
  {
    id: 'capture',
    label: 'Evidence capture',
    description: 'External screenshot/video capture helper readiness.',
  },
  {
    id: 'browser',
    label: 'Browser/CDP',
    description: 'Chrome/Chromium and active CDP debugging session detection.',
  },
  {
    id: 'simulator',
    label: 'iOS simulator',
    description: 'macOS Xcode simulator tooling availability.',
  },
  {
    id: 'android',
    label: 'Android',
    description: 'ADB availability and connected Android device summary.',
  },
  {
    id: 'node-parity',
    label: 'Node parity',
    description:
      'Connected nodes share Node versions, credentials, Skills ref and helper versions.',
  },
  {
    id: 'setup',
    label: 'First-run setup',
    description: 'Agent and GitHub sign-ins and speech-to-text on the gateway machine.',
  },
];

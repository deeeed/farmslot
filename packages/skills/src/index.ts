export const FARMSLOT_SKILLS_PACKAGE = '@farmslot/skills';

export const FARMSLOT_SKILL_NAMES = [
  'recipe-cook',
  'recipe-quality',
  'recipe-doctor',
  'recipe-harness',
  'proof-before-pr',
  'observable-work',
  'local-eval',
  'project-adopt',
  'packet',
  'farmslot-session',
  'farmslot-drop',
  'task-resume',
  'operator-learn',
  'retro-bulk',
  'worker-template-quality',
] as const;

export type FarmslotSkillName = (typeof FARMSLOT_SKILL_NAMES)[number];

export const FARMSLOT_SKILL_INSTALL_LAYOUTS = ['agents', 'claude', 'codex', 'cursor'] as const;

export type FarmslotSkillInstallLayout = (typeof FARMSLOT_SKILL_INSTALL_LAYOUTS)[number];

export const FARMSLOT_SKILL_INSTALL_MODES = ['copy', 'link'] as const;

export type FarmslotSkillInstallMode = (typeof FARMSLOT_SKILL_INSTALL_MODES)[number];

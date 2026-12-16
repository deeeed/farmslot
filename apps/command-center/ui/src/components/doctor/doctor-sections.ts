// doctor-sections.ts: pure section state helpers for the Gateway Doctor view.
import type {
  GatewayDoctorSectionDefinition,
  GatewayDoctorSectionReport,
} from '@farmslot/protocol';

export function initialSectionStates(
  definitions: GatewayDoctorSectionDefinition[],
): GatewayDoctorSectionReport[] {
  return definitions.map((section) => ({
    id: section.id,
    label: section.label,
    description: section.description,
    status: 'pending',
    section: null,
    error: '',
    checkedAt: null,
  }));
}

export function doctorSummary(sections: GatewayDoctorSectionReport[]) {
  const checks = sections.flatMap((section) => section.section?.checks ?? []);
  return {
    ok: checks.filter((check) => check.ok && !check.warn).length,
    warn: checks.filter((check) => check.ok && check.warn).length,
    fail:
      checks.filter((check) => !check.ok).length +
      sections.filter((section) => section.status === 'error').length,
    running: sections.filter((section) => section.status === 'running').length,
    pending: sections.filter((section) => section.status === 'pending').length,
  };
}

export function sectionStatusLabel(section: GatewayDoctorSectionReport): string {
  if (section.status === 'complete' && section.section) {
    const checks = section.section.checks;
    if (checks.some((check) => !check.ok)) return 'fail';
    if (checks.some((check) => check.warn)) return 'warn';
    return 'ok';
  }
  return section.status;
}

export function sectionStatusClass(section: GatewayDoctorSectionReport): string {
  const label = sectionStatusLabel(section);
  if (label === 'ok') return 'ok';
  if (label === 'warn' || label === 'running') return 'warn';
  if (label === 'fail' || label === 'error') return 'fail';
  return 'muted';
}

export function sectionPlaceholder(section: GatewayDoctorSectionReport): string {
  if (section.status === 'running') return 'Running checks for this section…';
  if (section.status === 'error') return 'Section failed before checks were returned.';
  return 'Pending: this section will run independently.';
}

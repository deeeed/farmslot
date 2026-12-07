import type { SlotStatus } from '@farmslot/protocol';

export function resolveLocalGatewayMachine(
  slots: readonly Pick<SlotStatus, 'machine' | 'health'>[] | undefined,
): string | undefined {
  return slots?.find((slot) => slot.health.ssh === 'LOCAL')?.machine;
}

import type { NodeLinkMode } from '@farmslot/protocol/node/slot-by-repo';

interface AuthenticatedPrincipal {
  subjectKind?: string;
  generation?: number;
}

/**
 * Whether this node offers its link. A node that dials out cannot tell whether the gateway reaches
 * it over SSH, so it offers the link unless its pool turns it off, and the gateway chooses. Without
 * the explicit setting, a node that has no issued identity keeps its older services only.
 */
export function offersNodeLink(
  mode: NodeLinkMode,
  principal: AuthenticatedPrincipal | undefined,
): boolean {
  if (mode === 'on' || mode === 'off') return mode === 'on';
  return principal?.subjectKind === 'node' && principal.generation !== undefined;
}

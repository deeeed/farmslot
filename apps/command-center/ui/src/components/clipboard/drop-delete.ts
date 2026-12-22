import { type DropDeleteResult, Methods } from '@farmslot/protocol';

interface DropDeleteGateway {
  request<T>(method: string, params?: unknown): Promise<T>;
}

/** Deletes a drop for the whole farm. An already deleted one is no error: it is gone either way. */
export async function deleteDrop(gateway: DropDeleteGateway, idOrSlug: string): Promise<void> {
  await gateway.request<DropDeleteResult>(Methods.DROP_DELETE, { idOrSlug });
}

export function confirmDropDelete(title: string): boolean {
  return window.confirm(`Delete "${title}" and its files for everyone? This cannot be undone.`);
}

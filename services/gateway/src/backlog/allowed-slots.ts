export function assertAllowedSlots(
  allowedSlots: string[] | null | undefined,
  action: string,
): void {
  if (Array.isArray(allowedSlots) && allowedSlots.length === 0) {
    throw new Error(`Cannot ${action}: active slot filters resolved to no matching slots`);
  }
}

export function normalizeAllowedSlots(allowedSlots: string[] | null | undefined): string[] | null {
  return Array.isArray(allowedSlots) && allowedSlots.length > 0 ? [...allowedSlots] : null;
}

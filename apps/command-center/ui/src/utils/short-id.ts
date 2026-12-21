/** A run id's leading characters, or `-` without one. Family ids use protocol's `shortFamilyId`. */
export function shortId(id: string | null | undefined): string {
  return id ? id.slice(0, 8) : '-';
}

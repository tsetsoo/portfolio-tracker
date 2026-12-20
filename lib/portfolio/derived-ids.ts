/**
 * Ids of overview positions that are computed, not stored as a holding:
 * wallet balances, the handpicked list, and venue lots (Revolut X). They
 * cannot be edited or deleted as holdings.
 */
const DERIVED_PREFIXES = ["wallet:", "handpicked:", "revolutx:"];

export function isDerivedHoldingId(id: string): boolean {
  return DERIVED_PREFIXES.some((prefix) => id.startsWith(prefix));
}

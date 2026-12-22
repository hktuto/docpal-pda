/**
 * Sticky-shelf settle rule for the put-away page (owner 2026-12-23 decision).
 *
 * The put-away page's shelf is sticky (spec 2026-10-06 shelf-direct flow):
 * a selected shelf stays selected across scans until it is manually cleared
 * with the banner ×. Every successful commit path that CONSUMED the sticky
 * shelf — label scan, missing-fields retry, carton scan, pending piece
 * commit ("Add to shelf"), skip-scan, CN batch confirm — must clear it
 * afterwards, so the next scan stages as pending again instead of silently
 * committing onto the stale shelf.
 *
 * A FAILED commit never clears: a 409 missing_required_fields (or any
 * error) leaves the operator on the same piece and the retry re-uses the
 * shelf.
 *
 * Every page commit path routes through this one helper so the rule cannot
 * drift between paths.
 */

/** Clear the sticky shelf only when the commit succeeded; keep it otherwise. */
export function settleStickyShelf(
  selectedShelf: { value: string | null },
  committed: boolean
): void {
  if (committed) selectedShelf.value = null;
}

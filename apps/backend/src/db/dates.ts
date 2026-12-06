import { sql, type SQL } from "drizzle-orm";

// Date-only rendering for UTC wall-clock timestamp columns.
//
// delivery_date (and friends) hold date-only business semantics, but the
// columns are `timestamp` and the house convention stores UTC wall-clock
// (schema-tables.md): the upstream sync writes HK midnight 2026-12-08 as
// '2026-12-07 16:00:00'. A bare `::date` would show the UTC calendar day and
// disagree with a +0800 client (the BUG behind the PDA picking list showing
// the delivery date one day earlier than the admin console). This renders
// the business-calendar day — HK/SZ, UTC+8 — as a plain YYYY-MM-DD so the
// API returns date-only values and clients display the string verbatim.

/** Business calendar timezone (HK & SZ, fixed UTC+8). */
export const BUSINESS_TZ = "Asia/Hong_Kong";

/** SQL fragment rendering a timestamp column as "YYYY-MM-DD" in the business
 *  calendar: `(col AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Hong_Kong')::date::text`. */
export function businessDateText(col: SQL): SQL {
  return sql`(${col} AT TIME ZONE 'UTC' AT TIME ZONE ${sql.raw(`'${BUSINESS_TZ}'`)})::date::text`;
}

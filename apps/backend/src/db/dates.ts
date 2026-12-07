import { sql, type SQL } from "drizzle-orm";

// Date-only rendering for date-only timestamp columns.
//
// Two storage conventions coexist, verified 2026-12-07 against HK/SZ/SH prod:
//
// - picking_orders.delivery_date stores the HK wall-clock value directly
//   (invoice orders store end-of-day '2026-12-08 23:59:00' / '23:57:00', TN
//   orders midnight '2026-12-08 00:00:00'; no UTC-converted '16:00:00' rows
//   exist). Rendering goes through `::date::text` (deliveryDateText) — a +8
//   conversion would roll end-of-day values into the next day.
//
// - Other date-only columns (receiving_orders.delivery_date and friends) hold
//   UTC wall-clock (PR #11): upstream sync writes HK midnight 2026-12-08 as
//   '2026-12-07 16:00:00'. businessDateText renders the business-calendar day
//   (HK/SZ, UTC+8) as plain YYYY-MM-DD so the API returns date-only values
//   and clients display the string verbatim.

/** Business calendar timezone (HK & SZ, fixed UTC+8). */
export const BUSINESS_TZ = "Asia/Hong_Kong";

/** SQL fragment rendering a timestamp column as "YYYY-MM-DD" in the business
 *  calendar: `(col AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Hong_Kong')::date::text`. */
export function businessDateText(col: SQL): SQL {
  return sql`(${col} AT TIME ZONE 'UTC' AT TIME ZONE ${sql.raw(`'${BUSINESS_TZ}'`)})::date::text`;
}

/** SQL fragment rendering a stored HK wall-clock date-only timestamp as its
 *  calendar day (`col::date::text`) — no timezone conversion. Used for
 *  picking_orders.delivery_date, which the upstream sync writes as the HK
 *  wall-clock value (verified on HK/SZ/SH prod, 2026-12-07). */
export function deliveryDateText(col: SQL): SQL {
  return sql`${col}::date::text`;
}

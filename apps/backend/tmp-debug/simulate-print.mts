process.env.DATABASE_URL = 'postgres://warehouse:warehouse@localhost:5432/warehouse_hk';
import { db } from '../src/db.js';
import { getPickingOrderDetail } from '../src/db/picking.js';
import { resolveLabelPrintRulesForOrder } from '../src/db/labelPrint.js';
import { buildLinkedLabelPrintParams } from '../src/db/labelPrintParams.js';
import { queryGet } from '../src/db/query.js';
import { labelPrints } from '../src/db/schema/index.js';
import { newId } from '../src/db/id.js';
import { now } from '../src/db/now.js';
import { sql } from 'drizzle-orm';

async function main() {
  const orderId = '01M4SMCM0B3T6MXN7GN6PBVCE5';
  const actorId = (await queryGet<{id:string}>(db, sql`SELECT id FROM users LIMIT 1`))!.id;
  const { matches } = await resolveLabelPrintRulesForOrder(db, orderId);
  const match = matches.find((m) => m.printTemplateId === 'gd-rfdl-01');
  if (!match) throw new Error('gd-rfdl-01 rule does not match the order');
  const order = await getPickingOrderDetail(db, orderId, null);
  const rows = await buildLinkedLabelPrintParams({ db, order, match });
  console.log('rows:', rows.length);
  await db.insert(labelPrints).values({
    id: newId(),
    pickingOrderId: orderId,
    ruleId: match.ruleId,
    labelType: match.labelType,
    printTemplateId: match.printTemplateId,
    printerName: 'SIMULATED-PRINT',
    serviceId: null,
    deviceKey: null,
    expectedLabelCount: rows.length,
    payload: rows,
    result: { simulated: true },
    printedBy: actorId,
    createdDate: now(),
    lastUpdateDate: now(),
  });
  console.log('label_prints row inserted (simulated print).');
  const qrcodes = rows.map((r, i) => ({
    n: i + 1,
    packageId: r.packageId,
    qrcode1: r.params.qrcode1,
    qrcode2: r.params.qrcode2,
  }));
  const seen = new Map<string, number>();
  for (const q of qrcodes) {
    const n = (seen.get(q.qrcode1) ?? 0) + 1;
    seen.set(q.qrcode1, n);
    console.log(`#${String(n).padStart(2, '0')}  ${q.qrcode1}`);
  }
  process.exit(0);
}
main();

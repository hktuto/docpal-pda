import { test } from "node:test";
import assert from "node:assert/strict";
import { FLOW_STEPS, parseFlowConfig, mergeFlowConfigJson, applyFlowConfig, cnReceiving, pdaViewConfig, pickingListConfig, _resetFlowConfigForTests } from "./config.js";

// FLOW_CONFIG parsing/validation (spec 2026-08-10-flow-config-design.md).
// Pure unit tests — no database.

test("parseFlowConfig: unset → defaults (all steps enabled, dock stock allowed)", () => {
  const cfg = parseFlowConfig(undefined);
  for (const step of FLOW_STEPS) {
    // Opt-in flows default disabled: CN receiving + the packaging stage + the
    // standalone label-check stage (spec 2026-12-01-label-check-step-design).
    if (step === "receiving-cn" || step === "packaging" || step === "label-check") continue;
    assert.equal(cfg.steps[step].enabled, true, step);
  }
  assert.equal(cfg.pickingAllocation.allowDockStock, true);
});

test("parseFlowConfig: receiving-cn defaults to disabled; enabling the step resolves cnReceiving()", () => {
  assert.equal(parseFlowConfig(undefined).steps["receiving-cn"].enabled, false);
  assert.equal(cnReceiving(), false);
  // A CN warehouse disables standard receiving and enables receiving-cn.
  applyFlowConfig(
    parseFlowConfig('{"steps":{"receiving":{"enabled":false},"receiving-cn":{"enabled":true}}}')
  );
  assert.equal(cnReceiving(), true);
  _resetFlowConfigForTests();
  assert.equal(cnReceiving(), false);
});

test("parseFlowConfig: empty object → defaults", () => {
  const cfg = parseFlowConfig("{}");
  assert.equal(cfg.steps.picking.enabled, true);
  assert.equal(cfg.pickingAllocation.allowDockStock, true);
});

test("parseFlowConfig: packaging opt-in default-off; shipping default-on", () => {
  assert.equal(parseFlowConfig(undefined).steps.packaging.enabled, false);
  assert.equal(parseFlowConfig(undefined).steps.shipping.enabled, true);
  const cfg = parseFlowConfig('{"steps":{"packaging":{"enabled":true}}}');
  assert.equal(cfg.steps.packaging.enabled, true);
});

test("parseFlowConfig: partial JSON merges over defaults", () => {
  // measuring is a retired step key (pack-at-verify phase 2) — the validator
  // silently skips it, so a live step is used here.
  const cfg = parseFlowConfig(
    '{"steps":{"goods-verify":{"enabled":false},"picking":{"allocation":{"allowDockStock":false}}}}'
  );
  assert.equal(cfg.steps["goods-verify"].enabled, false);
  assert.equal(cfg.steps.receiving.enabled, true);
  assert.equal(cfg.steps.picking.enabled, true);
  assert.equal(cfg.pickingAllocation.allowDockStock, false);
});

test("parseFlowConfig: invalid JSON → throw", () => {
  assert.throws(() => parseFlowConfig("{nope"), /not valid JSON/);
  assert.throws(() => parseFlowConfig("[]"), /must be a JSON object/);
  assert.throws(() => parseFlowConfig('"x"'), /must be a JSON object/);
});

test("parseFlowConfig: unknown keys → throw", () => {
  assert.throws(() => parseFlowConfig('{"holds":{}}'), /unknown key "holds"/);
  assert.throws(() => parseFlowConfig('{"steps":{"receving":{"enabled":false}}}'), /unknown step "receving"/);
  assert.throws(() => parseFlowConfig('{"steps":{"picking":{"enabled":true,"foo":1}}}'), /unknown key "foo"/);
  assert.throws(
    () => parseFlowConfig('{"steps":{"picking":{"allocation":{"dock":false}}}}'),
    /unknown key "dock"/
  );
  // allocation is only meaningful on picking
  assert.throws(() => parseFlowConfig('{"steps":{"receiving":{"allocation":{}}}}'), /unknown key "allocation"/);
});

test("parseFlowConfig: wrong value types → throw", () => {
  assert.throws(() => parseFlowConfig('{"steps":[]}'), /steps must be an object/);
  assert.throws(() => parseFlowConfig('{"steps":{"picking":{"enabled":"no"}}}'), /enabled must be a boolean/);
  assert.throws(
    () => parseFlowConfig('{"steps":{"picking":{"allocation":{"allowDockStock":"no"}}}}'),
    /allowDockStock must be a boolean/
  );
});

test("parseFlowConfig: put-away disabled + dock stock disallowed → deadlock, throw", () => {
  assert.throws(
    () =>
      parseFlowConfig(
        '{"steps":{"put-away":{"enabled":false},"picking":{"allocation":{"allowDockStock":false}}}}'
      ),
    /never become allocatable/
  );
});

test("parseFlowConfig: put-away task keys merge over defaults", () => {
  const cfg = parseFlowConfig('{"steps":{"put-away":{"autoCreateTasks":true,"suggestShelf":"off","skipScan":true}}}');
  assert.equal(cfg.putAway.autoCreateTasks, true);
  assert.equal(cfg.putAway.suggestShelf, "off");
  assert.equal(cfg.putAway.skipScan, true);
  assert.equal(cfg.steps["put-away"].enabled, true);
  // defaults when unset
  const def = parseFlowConfig(undefined);
  assert.equal(def.putAway.autoCreateTasks, false);
  assert.equal(def.putAway.suggestShelf, "existing-stock");
  assert.equal(def.putAway.skipScan, false);
});

test("parseFlowConfig: put-away task key validation", () => {
  assert.throws(() => parseFlowConfig('{"steps":{"put-away":{"autoCreateTasks":"yes"}}}'), /autoCreateTasks must be a boolean/);
  assert.throws(() => parseFlowConfig('{"steps":{"put-away":{"suggestShelf":"magic"}}}'), /suggestShelf must be "existing-stock" or "off"/);
  assert.throws(() => parseFlowConfig('{"steps":{"put-away":{"skipScan":"yes"}}}'), /skipScan must be a boolean/);
  // the keys only exist on put-away
  assert.throws(() => parseFlowConfig('{"steps":{"picking":{"autoCreateTasks":true}}}'), /unknown key "autoCreateTasks"/);
  assert.throws(() => parseFlowConfig('{"steps":{"receiving":{"suggestShelf":"off"}}}'), /unknown key "suggestShelf"/);
  assert.throws(() => parseFlowConfig('{"steps":{"picking":{"skipScan":true}}}'), /unknown key "skipScan"/);
});

test("parseFlowConfig: goods-verify mode merges over the \"confirm\" default", () => {
  const cfg = parseFlowConfig('{"steps":{"goods-verify":{"mode":"count"}}}');
  assert.equal(cfg.goodsVerify.mode, "count");
  assert.equal(cfg.steps["goods-verify"].enabled, true);
  // default when unset
  assert.equal(parseFlowConfig(undefined).goodsVerify.mode, "confirm");
});

test("parseFlowConfig: goods-verify mode validation", () => {
  assert.throws(() => parseFlowConfig('{"steps":{"goods-verify":{"mode":"magic"}}}'), /mode must be "confirm" or "count"/);
  assert.throws(() => parseFlowConfig('{"steps":{"goods-verify":{"mode":true}}}'), /mode must be "confirm" or "count"/);
  // the key only exists on goods-verify
  assert.throws(() => parseFlowConfig('{"steps":{"picking":{"mode":"count"}}}'), /unknown key "mode"/);
});

test("parseFlowConfig: allowedOrgIds merges over the [] default", () => {
  assert.deepEqual(parseFlowConfig(undefined).allowedOrgIds, []);
  assert.deepEqual(parseFlowConfig("{}").allowedOrgIds, []);
  assert.deepEqual(parseFlowConfig('{"allowedOrgIds":[2,3]}').allowedOrgIds, [2, 3]);
});

test("parseFlowConfig: allowedOrgIds validation", () => {
  assert.throws(() => parseFlowConfig('{"allowedOrgIds":2}'), /allowedOrgIds must be an array of integers/);
  assert.throws(() => parseFlowConfig('{"allowedOrgIds":["2"]}'), /allowedOrgIds must be an array of integers/);
  assert.throws(() => parseFlowConfig('{"allowedOrgIds":[2.5]}'), /allowedOrgIds must be an array of integers/);
  assert.throws(() => parseFlowConfig('{"allowedOrgIds":[null]}'), /allowedOrgIds must be an array of integers/);
});

test("parseFlowConfig: receivingSubInventoryRules merges over the [] default", () => {
  assert.deepEqual(parseFlowConfig(undefined).receivingSubInventoryRules, []);
  assert.deepEqual(parseFlowConfig("{}").receivingSubInventoryRules, []);
  const cfg = parseFlowConfig(
    '{"receivingSubInventoryRules":[' +
      '{"orgIds":[140,143],"patterns":[' +
        '{"poNoPattern":"319*","subInventoryCode":"SZHK2"},' +
        '{"poNoPattern":"11*W","subInventoryCode":"GZHK2"}],' +
      '"default":"STORE1"},' +
      '{"orgIds":[9],"patterns":[],"default":null}]}'
  );
  assert.deepEqual(cfg.receivingSubInventoryRules, [
    {
      orgIds: [140, 143],
      patterns: [
        { poNoPattern: "319*", subInventoryCode: "SZHK2" },
        { poNoPattern: "11*W", subInventoryCode: "GZHK2" },
      ],
      default: "STORE1",
    },
    { orgIds: [9], patterns: [], default: null },
  ]);
});

test("parseFlowConfig: legacy flat rules normalize to groups", () => {
  const cfg = parseFlowConfig(
    '{"receivingSubInventoryRules":[' +
      '{"orgIds":[140],"poNoPattern":"319*","subInventoryCode":"SZHK2"},' +
      '{"orgIds":[140],"poNoPrefix":"329","subInventoryCode":"GZHK2"},' +
      '{"orgIds":[140],"poNoPrefix":"","subInventoryCode":"STORE1"}]}'
  );
  assert.deepEqual(cfg.receivingSubInventoryRules, [
    { orgIds: [140], patterns: [{ poNoPattern: "319*", subInventoryCode: "SZHK2" }], default: null },
    { orgIds: [140], patterns: [{ poNoPattern: "329*", subInventoryCode: "GZHK2" }], default: null },
    { orgIds: [140], patterns: [{ poNoPattern: "*", subInventoryCode: "STORE1" }], default: null },
  ]);
});

test("parseFlowConfig: receivingSubInventoryRules validation", () => {
  assert.throws(() => parseFlowConfig('{"receivingSubInventoryRules":{}}'), /must be an array/);
  assert.throws(() => parseFlowConfig('{"receivingSubInventoryRules":["x"]}'), /\[0\] must be an object/);
  assert.throws(
    () => parseFlowConfig('{"receivingSubInventoryRules":[{"orgIds":[],"patterns":[],"default":null}]}'),
    /orgIds must be a non-empty array of integers/
  );
  assert.throws(
    () => parseFlowConfig('{"receivingSubInventoryRules":[{"orgIds":[1.5],"patterns":[],"default":null}]}'),
    /orgIds must be a non-empty array of integers/
  );
  assert.throws(
    () => parseFlowConfig('{"receivingSubInventoryRules":[{"orgIds":[1]}]}'),
    /needs patterns\[\]/
  );
  assert.throws(
    () => parseFlowConfig('{"receivingSubInventoryRules":[{"orgIds":[1],"patterns":["x"]}]}'),
    /patterns\[0\] must be an object/
  );
  assert.throws(
    () => parseFlowConfig('{"receivingSubInventoryRules":[{"orgIds":[1],"patterns":[{"poNoPattern":"","subInventoryCode":"A"}]}]}'),
    /poNoPattern must be a non-empty glob string/
  );
  assert.throws(
    () => parseFlowConfig('{"receivingSubInventoryRules":[{"orgIds":[1],"patterns":[{"poNoPattern":"*","subInventoryCode":""}]}]}'),
    /subInventoryCode must be a non-empty string/
  );
  assert.throws(
    () => parseFlowConfig('{"receivingSubInventoryRules":[{"orgIds":[1],"patterns":[],"default":2}]}'),
    /default must be a non-empty string or null/
  );
  assert.throws(
    () => parseFlowConfig('{"receivingSubInventoryRules":[{"orgIds":[1],"patterns":[],"default":null,"x":1}]}'),
    /unknown key "x"/
  );
});

test("parseFlowConfig: pickingFromSubinventoryOrgs merges over the [] default", () => {
  assert.deepEqual(parseFlowConfig(undefined).pickingFromSubinventoryOrgs, []);
  assert.deepEqual(parseFlowConfig("{}").pickingFromSubinventoryOrgs, []);
  const cfg = parseFlowConfig(
    '{"pickingFromSubinventoryOrgs":[' +
      '{"orgId":143,"fromSubinventories":["SZHK2","GZHK2","SHHK2","BJHK2"]},' +
      '{"orgId":220,"fromSubinventories":["THHK2"]}]}'
  );
  assert.deepEqual(cfg.pickingFromSubinventoryOrgs, [
    { orgId: 143, fromSubinventories: ["SZHK2", "GZHK2", "SHHK2", "BJHK2"] },
    { orgId: 220, fromSubinventories: ["THHK2"] },
  ]);
});

test("parseFlowConfig: pickingFromSubinventoryOrgs validation", () => {
  assert.throws(() => parseFlowConfig('{"pickingFromSubinventoryOrgs":{}}'), /must be an array/);
  assert.throws(() => parseFlowConfig('{"pickingFromSubinventoryOrgs":["x"]}'), /\[0\] must be an object/);
  assert.throws(
    () => parseFlowConfig('{"pickingFromSubinventoryOrgs":[{"orgId":"143","fromSubinventories":["A"]}]}'),
    /orgId must be an integer/
  );
  assert.throws(
    () => parseFlowConfig('{"pickingFromSubinventoryOrgs":[{"orgId":143,"fromSubinventories":[]}]}'),
    /fromSubinventories must be a non-empty array of non-empty strings/
  );
  assert.throws(
    () => parseFlowConfig('{"pickingFromSubinventoryOrgs":[{"orgId":143,"fromSubinventories":["A",""]}]}'),
    /fromSubinventories must be a non-empty array of non-empty strings/
  );
  assert.throws(
    () => parseFlowConfig('{"pickingFromSubinventoryOrgs":[{"orgId":143,"fromSubinventories":["A"],"x":1}]}'),
    /unknown key "x"/
  );
  assert.throws(
    () =>
      parseFlowConfig(
        '{"pickingFromSubinventoryOrgs":[{"orgId":143,"fromSubinventories":["A"]},{"orgId":140,"fromSubinventories":["A"]}]}'
      ),
    /duplicate from_subinventory "A"/
  );
});

test("parseFlowConfig: dateCodeDisplayTemplate merges over the default", () => {
  assert.equal(parseFlowConfig(undefined).dateCodeDisplayTemplate, "[date_code][coo]");
  assert.equal(parseFlowConfig("{}").dateCodeDisplayTemplate, "[date_code][coo]");
  assert.equal(parseFlowConfig('{"dateCodeDisplayTemplate":"[date_code]"}').dateCodeDisplayTemplate, "[date_code]");
  assert.equal(
    parseFlowConfig('{"dateCodeDisplayTemplate":"DC:[date_code]-[coo]/[lot_code]"}').dateCodeDisplayTemplate,
    "DC:[date_code]-[coo]/[lot_code]"
  );
});

test("parseFlowConfig: dateCodeDisplayTemplate validation", () => {
  assert.throws(() => parseFlowConfig('{"dateCodeDisplayTemplate":1}'), /dateCodeDisplayTemplate must be a non-empty string/);
  assert.throws(() => parseFlowConfig('{"dateCodeDisplayTemplate":""}'), /dateCodeDisplayTemplate must be a non-empty string/);
  assert.throws(() => parseFlowConfig('{"dateCodeDisplayTemplate":"   "}'), /dateCodeDisplayTemplate must be a non-empty string/);
});

test("parseFlowConfig: dateCodeBrandFormats merges over the default", () => {
  assert.deepEqual(parseFlowConfig(undefined).dateCodeBrandFormats, {});
  assert.deepEqual(parseFlowConfig("{}").dateCodeBrandFormats, {});
  assert.deepEqual(
    parseFlowConfig('{"dateCodeBrandFormats":{"NCC":"yymm","KOA":"wwyy"}}').dateCodeBrandFormats,
    { NCC: "yymm", KOA: "wwyy" }
  );
  // Brand keys are trimmed.
  assert.deepEqual(parseFlowConfig('{"dateCodeBrandFormats":{" NCC ":"yymm"}}').dateCodeBrandFormats, {
    NCC: "yymm",
  });
  // mmyy (month-first MMYY render) is part of the display vocabulary.
  assert.deepEqual(parseFlowConfig('{"dateCodeBrandFormats":{"NCC":"mmyy"}}').dateCodeBrandFormats, {
    NCC: "mmyy",
  });
});

test("parseFlowConfig: dateCodeBrandFormats validation", () => {
  assert.throws(() => parseFlowConfig('{"dateCodeBrandFormats":[]}'), /dateCodeBrandFormats must be an object/);
  assert.throws(() => parseFlowConfig('{"dateCodeBrandFormats":{"NCC":"nope"}}'), /must be one of/);
  assert.throws(() => parseFlowConfig('{"dateCodeBrandFormats":{"":"yymm"}}'), /brand key must be a non-empty string/);
  assert.throws(() => parseFlowConfig('{"dateCodeBrandFormats":{"NCC":1}}'), /must be one of/);
});

test("parseFlowConfig: receivingOrderNameTemplate merges over the default", () => {
  assert.equal(parseFlowConfig(undefined).receivingOrderNameTemplate, "[batch_no]");
  assert.equal(parseFlowConfig("{}").receivingOrderNameTemplate, "[batch_no]");
  assert.equal(parseFlowConfig('{"receivingOrderNameTemplate":"[batch_no]"}').receivingOrderNameTemplate, "[batch_no]");
  assert.equal(
    parseFlowConfig('{"receivingOrderNameTemplate":"[invoice_no] [batch_no]"}').receivingOrderNameTemplate,
    "[invoice_no] [batch_no]"
  );
});

test("parseFlowConfig: receivingOrderNameTemplate validation", () => {
  assert.throws(() => parseFlowConfig('{"receivingOrderNameTemplate":1}'), /receivingOrderNameTemplate must be a non-empty string/);
  assert.throws(() => parseFlowConfig('{"receivingOrderNameTemplate":""}'), /receivingOrderNameTemplate must be a non-empty string/);
  assert.throws(() => parseFlowConfig('{"receivingOrderNameTemplate":"   "}'), /receivingOrderNameTemplate must be a non-empty string/);
});

test("parseFlowConfig: pdaListTemplates defaults", () => {
  for (const raw of [undefined, "{}"]) {
    const cfg = parseFlowConfig(raw);
    assert.equal(cfg.pdaListTemplates.receiving.title, "[name]");
    assert.equal(cfg.pdaListTemplates.receiving.meta, "[supplier_name] · [delivery_date]");
    assert.equal(cfg.pdaListTemplates.picking.title, "[order_no]");
    assert.equal(cfg.pdaListTemplates["put-away"].meta, "[supplier_name]");
    assert.equal(cfg.pdaListTemplates["goods-verify"].title, "[wcl_item_no]");
    // Pack queue default since pack-at-verify (2026-11-20): order no + progress.
    assert.equal(cfg.pdaListTemplates.verify.title, "[order_no]");
  }
});

test("parseFlowConfig: pdaListTemplates merges per list/field over the defaults", () => {
  const cfg = parseFlowConfig(
    '{"pdaListTemplates":{"receiving":{"meta":"[invoice_no]"},"verify":{"title":"[shipping_box_id] ([destination_country])","meta":"[order_nos]"}}}'
  );
  // overridden field
  assert.equal(cfg.pdaListTemplates.receiving.meta, "[invoice_no]");
  // untouched field of a touched list keeps the default
  assert.equal(cfg.pdaListTemplates.receiving.title, "[name]");
  // fully replaced list
  assert.equal(cfg.pdaListTemplates.verify.title, "[shipping_box_id] ([destination_country])");
  // untouched list keeps the default
  assert.equal(cfg.pdaListTemplates.picking.meta, "[customer_code] · [po_no]");
});

test("parseFlowConfig: pdaListTemplates validation", () => {
  assert.throws(() => parseFlowConfig('{"pdaListTemplates":1}'), /pdaListTemplates must be an object/);
  assert.throws(() => parseFlowConfig('{"pdaListTemplates":[]}'), /pdaListTemplates must be an object/);
  assert.throws(() => parseFlowConfig('{"pdaListTemplates":{"stock-search":{"title":"x"}}}'), /unknown list key "stock-search"/);
  assert.throws(() => parseFlowConfig('{"pdaListTemplates":{"receiving":"x"}}'), /receiving must be an object/);
  assert.throws(() => parseFlowConfig('{"pdaListTemplates":{"receiving":{"header":"x"}}}'), /unknown key "header"/);
  assert.throws(() => parseFlowConfig('{"pdaListTemplates":{"receiving":{"title":""}}}'), /receiving.title must be a non-empty string/);
  assert.throws(() => parseFlowConfig('{"pdaListTemplates":{"receiving":{"meta":"  "}}}'), /receiving.meta must be a non-empty string/);
});

test("parseFlowConfig: pdaViewConfig defaults", () => {
  for (const raw of [undefined, "{}"]) {
    const cfg = parseFlowConfig(raw);
    assert.deepEqual(cfg.pdaViewConfig, {});
  }
});

test("parseFlowConfig: pdaViewConfig stores a validated partial", () => {
  const cfg = parseFlowConfig(
    '{"pdaViewConfig":{"lists":{"receiving":{"meta":["[invoice_no]","[supplier_name]"],"chip":"remaining_items"},"stock-search":{"title":"[part_no]"}},"receivingDetail":{"defaultGrouping":"carton","itemFields":["wcl_item_no","box_id"]},"pickingDetail":{"expandedFields":["qty"]}}}'
  );
  assert.deepEqual(cfg.pdaViewConfig.lists?.receiving, { meta: ["[invoice_no]", "[supplier_name]"], chip: "remaining_items" });
  assert.deepEqual(cfg.pdaViewConfig.lists?.["stock-search"], { title: "[part_no]" });
  assert.deepEqual(cfg.pdaViewConfig.receivingDetail, { defaultGrouping: "carton", itemFields: ["wcl_item_no", "box_id"] });
  assert.deepEqual(cfg.pdaViewConfig.pickingDetail, { expandedFields: ["qty"] });
  assert.equal(cfg.pdaViewConfig.putAwayDetail, undefined);
});

test("parseFlowConfig: pdaViewConfig validation", () => {
  assert.throws(() => parseFlowConfig('{"pdaViewConfig":1}'), /pdaViewConfig must be an object/);
  assert.throws(() => parseFlowConfig('{"pdaViewConfig":{"bogus":{}}}'), /pdaViewConfig: unknown key "bogus"/);
  assert.throws(() => parseFlowConfig('{"pdaViewConfig":{"lists":{"bogus-list":{"title":"x"}}}}'), /pdaViewConfig.lists: unknown list key "bogus-list"/);
  assert.throws(() => parseFlowConfig('{"pdaViewConfig":{"lists":{"receiving":{"chip":"working_by_name"}}}}'), /receiving.chip must be one of/);
  assert.throws(() => parseFlowConfig('{"pdaViewConfig":{"lists":{"stock-search":{"chip":"status"}}}}'), /stock-search.chip must be one of/);
  assert.throws(() => parseFlowConfig('{"pdaViewConfig":{"lists":{"receiving":{"meta":[]}}}}'), /receiving.meta must be an array of 1-2/);
  assert.throws(() => parseFlowConfig('{"pdaViewConfig":{"lists":{"receiving":{"meta":["a","b","c"]}}}}'), /receiving.meta must be an array of 1-2/);
  assert.throws(() => parseFlowConfig('{"pdaViewConfig":{"lists":{"receiving":{"meta":["a","  "]}}}}'), /receiving.meta must be an array of 1-2/);
  assert.throws(() => parseFlowConfig('{"pdaViewConfig":{"lists":{"receiving":{"meta":"[invoice_no]"}}}}'), /receiving.meta must be an array of 1-2/);
  assert.throws(() => parseFlowConfig('{"pdaViewConfig":{"lists":{"receiving":{"header":"x"}}}}'), /receiving: unknown key "header"/);
  assert.throws(() => parseFlowConfig('{"pdaViewConfig":{"pickingDetail":{"defaultGrouping":"invoice"}}}'), /pickingDetail: unknown key "defaultGrouping"/);
  assert.throws(() => parseFlowConfig('{"pdaViewConfig":{"receivingDetail":{"defaultGrouping":"bogus"}}}'), /receivingDetail.defaultGrouping must be one of/);
  assert.throws(() => parseFlowConfig('{"pdaViewConfig":{"receivingDetail":{"itemFields":["bogus"]}}}'), /receivingDetail.itemFields: unknown field "bogus"/);
  assert.throws(() => parseFlowConfig('{"pdaViewConfig":{"pickingDetail":{"expandedFields":[]}}}'), /pickingDetail.expandedFields must be a non-empty array/);
  assert.throws(() => parseFlowConfig('{"pdaViewConfig":{"putAwayDetail":{"itemFields":["expected_qty","shelf"]}}}'), /putAwayDetail.itemFields: unknown field "shelf"/);
  assert.throws(() => parseFlowConfig('{"pdaViewConfig":{"pickingDetail":{"collapsedStyle":"bogus"}}}'), /pickingDetail.collapsedStyle must be one of/);
  assert.throws(() => parseFlowConfig('{"pdaViewConfig":{"receivingDetail":{"collapsedStyle":"fields"}}}'), /receivingDetail: unknown key "collapsedStyle"/);
});

test("parseFlowConfig: pdaViewConfig pickingDetail collapsedStyle", () => {
  const cfg = parseFlowConfig('{"pdaViewConfig":{"pickingDetail":{"collapsedStyle":"fields"}}}');
  assert.deepEqual(cfg.pdaViewConfig.pickingDetail, { collapsedStyle: "fields" });
});

test("parseFlowConfig: pdaViewConfig pickingDetail mergeByPart (spec 2026-12-15)", () => {
  // Merge-by-part default stays unset (undefined = default true downstream).
  assert.equal(parseFlowConfig("{}").pdaViewConfig.pickingDetail, undefined);
  const cfg = parseFlowConfig('{"pdaViewConfig":{"pickingDetail":{"mergeByPart":false}}}');
  assert.deepEqual(cfg.pdaViewConfig.pickingDetail, { mergeByPart: false });
  // pickingDetail-only: receivingDetail/putAwayDetail reject it.
  assert.throws(() => parseFlowConfig('{"pdaViewConfig":{"receivingDetail":{"mergeByPart":false}}}'), /receivingDetail: unknown key "mergeByPart"/);
  assert.throws(() => parseFlowConfig('{"pdaViewConfig":{"putAwayDetail":{"mergeByPart":false}}}'), /putAwayDetail: unknown key "mergeByPart"/);
  assert.throws(() => parseFlowConfig('{"pdaViewConfig":{"pickingDetail":{"mergeByPart":"no"}}}'), /pickingDetail.mergeByPart must be a boolean/);
});

test("parseFlowConfig: pickingList defaults + validation (spec 2026-12-15)", () => {
  const cfg = parseFlowConfig("{}");
  assert.deepEqual(cfg.pickingList, { itemOrder: "line", dateCodeLayoutOption: false });

  const custom = parseFlowConfig('{"pickingList":{"itemOrder":"partNo","dateCodeLayoutOption":true}}');
  assert.deepEqual(custom.pickingList, { itemOrder: "partNo", dateCodeLayoutOption: true });

  assert.throws(() => parseFlowConfig('{"pickingList":"x"}'), /pickingList must be an object/);
  assert.throws(() => parseFlowConfig('{"pickingList":{"itemOrder":"bogus"}}'), /pickingList.itemOrder must be "line" or "partNo"/);
  assert.throws(() => parseFlowConfig('{"pickingList":{"dateCodeLayoutOption":"yes"}}'), /pickingList.dateCodeLayoutOption must be a boolean/);
  assert.throws(() => parseFlowConfig('{"pickingList":{"bogus":1}}'), /pickingList: unknown key "bogus"/);
});

test("pickingListConfig accessor: merge over defaults", () => {
  try {
    applyFlowConfig(mergeFlowConfigJson({ pickingList: { itemOrder: "partNo" } }));
    assert.deepEqual(pickingListConfig(), { itemOrder: "partNo", dateCodeLayoutOption: false });
  } finally {
    _resetFlowConfigForTests();
  }
});

test("pdaViewConfig accessor: resolution defaults", () => {
  try {
    applyFlowConfig(mergeFlowConfigJson({}));
    const view = pdaViewConfig();
    assert.deepEqual(view.lists.receiving, {
      title: "[name]",
      meta: ["[supplier_name] · [delivery_date]"],
      chip: "status",
    });
    // Pack queue (spec 2026-11-20-pack-at-verify): the `verify` key styles the
    // pack queue now — order no + pack progress.
    assert.deepEqual(view.lists.verify, {
      title: "[order_no]",
      meta: ["[rescanned_qty]/[total_qty] · [remaining_count]"],
      chip: "remaining_count",
    });
    assert.deepEqual(view.lists["stock-search"], { title: "[wcl_item_no]", meta: ["[part_no]"], chip: "none" });
    assert.equal(view.receivingDetail.defaultGrouping, "invoice");
    assert.equal(view.pickingDetail.collapsedStyle, "allocations");
    assert.equal(view.pickingDetail.mergeByPart, true);
    assert.deepEqual(view.pickingDetail.itemFields, ["wcl_item_no", "qty", "picked_qty"]);
    assert.deepEqual(view.putAwayDetail.itemFields, ["wcl_item_no", "expected_qty", "remaining_qty", "suggested_shelf"]);
  } finally {
    _resetFlowConfigForTests();
  }
});

test("pdaViewConfig accessor: pdaViewConfig.lists override wins", () => {
  try {
    applyFlowConfig(mergeFlowConfigJson({
      pdaViewConfig: { lists: { receiving: { meta: ["[invoice_no]"], chip: "none" } } },
    }));
    const view = pdaViewConfig();
    assert.deepEqual(view.lists.receiving, { title: "[name]", meta: ["[invoice_no]"], chip: "none" });
  } finally {
    _resetFlowConfigForTests();
  }
});

test("pdaViewConfig accessor: legacy pdaListTemplates customization migrates", () => {
  try {
    applyFlowConfig(mergeFlowConfigJson({
      pdaListTemplates: { receiving: { meta: "[invoice_no]" } },
    }));
    const view = pdaViewConfig();
    assert.deepEqual(view.lists.receiving, {
      title: "[name]",
      meta: ["[invoice_no]"],
      chip: "status",
    });
    // untouched lists stay default
    assert.equal(view.lists.picking.meta[0], "[customer_code] · [po_no]");
  } finally {
    _resetFlowConfigForTests();
  }
});

test("pdaViewConfig accessor: pdaViewConfig.lists entry ignores the legacy key for that list", () => {
  try {
    applyFlowConfig(mergeFlowConfigJson({
      pdaListTemplates: { receiving: { meta: "[invoice_no]" } },
      pdaViewConfig: { lists: { receiving: { chip: "remaining_items" } } },
    }));
    const view = pdaViewConfig();
    // partial new-key override: title/meta come from the defaults, not the legacy key
    assert.deepEqual(view.lists.receiving, {
      title: "[name]",
      meta: ["[supplier_name] · [delivery_date]"],
      chip: "remaining_items",
    });
  } finally {
    _resetFlowConfigForTests();
  }
});

test("pdaViewConfig accessor: detail overrides merge over defaults", () => {
  try {
    applyFlowConfig(mergeFlowConfigJson({
      pdaViewConfig: {
        receivingDetail: { defaultGrouping: "part-no" },
        putAwayDetail: { itemFields: ["wcl_item_no", "suggested_shelf"] },
      },
    }));
    const view = pdaViewConfig();
    assert.equal(view.receivingDetail.defaultGrouping, "part-no");
    assert.deepEqual(view.receivingDetail.itemFields, ["wcl_item_no", "expected_qty", "po_no", "po_line"]);
    assert.deepEqual(view.putAwayDetail.itemFields, ["wcl_item_no", "suggested_shelf"]);
    assert.deepEqual(view.pickingDetail.itemFields, ["wcl_item_no", "qty", "picked_qty"]);
  } finally {
    _resetFlowConfigForTests();
  }
});

test("parseFlowConfig: dateCodeFormat merges over the \"wwyy\" default", () => {
  assert.equal(parseFlowConfig(undefined).dateCodeFormat, "wwyy");
  assert.equal(parseFlowConfig("{}").dateCodeFormat, "wwyy");
  assert.equal(parseFlowConfig('{"dateCodeFormat":"wwyy"}').dateCodeFormat, "wwyy");
  assert.equal(parseFlowConfig('{"dateCodeFormat":"yyww"}').dateCodeFormat, "yyww");
});

test("parseFlowConfig: dateCodeFormat validation", () => {
  assert.throws(() => parseFlowConfig('{"dateCodeFormat":"WWYY"}'), /dateCodeFormat must be "wwyy" or "yyww"/);
  assert.throws(() => parseFlowConfig('{"dateCodeFormat":"yymm"}'), /dateCodeFormat must be "wwyy" or "yyww"/);
  assert.throws(() => parseFlowConfig('{"dateCodeFormat":1}'), /dateCodeFormat must be "wwyy" or "yyww"/);
});

test("parseFlowConfig: dateCodeWeekConvention defaults to iso and accepts sunday", () => {
  assert.equal(parseFlowConfig(undefined).dateCodeWeekConvention, "iso");
  assert.equal(parseFlowConfig("{}").dateCodeWeekConvention, "iso");
  assert.equal(parseFlowConfig('{"dateCodeWeekConvention":"iso"}').dateCodeWeekConvention, "iso");
  assert.equal(parseFlowConfig('{"dateCodeWeekConvention":"sunday"}').dateCodeWeekConvention, "sunday");
  assert.equal(
    mergeFlowConfigJson({ dateCodeWeekConvention: "sunday" }).dateCodeWeekConvention,
    "sunday"
  );
});

test("parseFlowConfig: dateCodeWeekConvention validation", () => {
  assert.throws(() => parseFlowConfig('{"dateCodeWeekConvention":"monday"}'), /dateCodeWeekConvention must be one of iso \| sunday/);
  assert.throws(() => parseFlowConfig('{"dateCodeWeekConvention":true}'), /dateCodeWeekConvention must be one of iso \| sunday/);
});

test("parseFlowConfig: receivingCn.directPutAway defaults false and validates (owner decision 2026-12-14)", () => {
  assert.equal(parseFlowConfig(undefined).receivingCn.directPutAway, false);
  assert.equal(parseFlowConfig("{}").receivingCn.directPutAway, false);
  assert.equal(parseFlowConfig('{"receivingCn":{"directPutAway":true}}').receivingCn.directPutAway, true);
  assert.equal(mergeFlowConfigJson({ receivingCn: {} }).receivingCn.directPutAway, false);
  assert.throws(() => parseFlowConfig('{"receivingCn":{"directPutAway":"yes"}}'), /receivingCn\.directPutAway must be a boolean/);
  assert.throws(() => parseFlowConfig('{"receivingCn":{"other":1}}'), /receivingCn: unknown key "other"/);
  assert.throws(() => parseFlowConfig('{"receivingCn":true}'), /receivingCn must be an object/);
});

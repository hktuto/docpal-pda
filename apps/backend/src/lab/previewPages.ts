// ---------------------------------------------------------------------------
// Dev preview pages (GET /dev/picking-order, GET /dev/label): read-only HTML
// views over REAL order data, for the owner to copy scannable QR strings and
// printed-label payloads into the PDA and test the label rule verify flow.
// Companion to the Dev Lab generator pages (page.ts / orderLabPage.ts): the
// lab BUILDS arbitrary labels; these pages PREVIEW what real orders actually
// contain. Plain JS (no build step), string concat — no template literals
// (the page strings go through c.html verbatim). Values are injected with
// textContent, never innerHTML.
// ---------------------------------------------------------------------------

import { LAB_CSS, LAB_HEAD } from "./pageCommon.js";

const PAGE_TAIL = [
  "<p style='color:#666;font-size:12px'>Dev-only preview (never mounted in production) — PNG rendering goes through POST /dev/lab/barcode (bwip-js).</p>",
  "</body></html>",
].join("\n");

// One scannable row: header + copyable raw + barcode PNG + decoded readback.
// Shared by both pages; the header/batch lines differ per page.
function renderRow(): string {
  return [
    "function card(cls){var d=document.createElement('div');d.className=cls;return d}",
    "function line(parent,text){var p=document.createElement('div');p.textContent=text;p.style.margin='2px 0';parent.appendChild(p);return p}",
    "function codeBlock(parent,text,pre){",
    " var ta=document.createElement('textarea');ta.rows=3;ta.readOnly=true;ta.value=text;ta.title='click to select, then copy';",
    " ta.style.fontFamily='ui-monospace,monospace';ta.style.fontSize='12px';ta.style.width='100%';",
    " ta.onclick=function(){ta.select()};parent.appendChild(ta);return ta}",
    "function barcode(parent,text,bcid){",
    " postJSON('/dev/lab/barcode',{bcid:bcid,text:text}).then(function(j){",
    "  var img=document.createElement('img');img.src='data:image/png;base64,'+j.image;",
    "  img.style.cssText='display:block;max-width:100%;image-rendering:pixelated;border:1px solid #ddd;background:#fff;padding:8px;border-radius:6px';",
    "  parent.appendChild(img)",
    " }).catch(function(e){line(parent,'PNG render failed: '+e.message)})}",
    "function decodedBlock(parent,obj){",
    " var pre=document.createElement('pre');pre.textContent=obj===null?'(no decoder readback)':JSON.stringify(obj,null,2);",
    " parent.appendChild(pre);return pre}",
    "function kvTable(parent,obj){",
    " var t=document.createElement('table');t.style.cssText='border-collapse:collapse;font-size:12px';",
    " for(var k in obj){var tr=document.createElement('tr');",
    "  var td1=document.createElement('td');td1.textContent=k;td1.style.cssText='border:1px solid #ddd;padding:2px 8px;font-weight:600';",
    "  var td2=document.createElement('td');td2.textContent=obj[k]===null||obj[k]===undefined?'':String(obj[k]);td2.style.cssText='border:1px solid #ddd;padding:2px 8px';",
    "  tr.appendChild(td1);tr.appendChild(td2);t.appendChild(tr)}",
    " parent.appendChild(t);return t}",
    "function renderRow(host,row){",
    " var c=card('target');c.style.cssText+='background:#fff;border:1px solid #ddd;border-radius:8px;padding:12px;margin:10px 0';",
    " line(c,row.head).style.fontWeight='600';",
    " if(row.batch)line(c,row.batch).style.color='#555';",
    " if(row.note)line(c,row.note).style.color='#b45309';",
    " if(row.raw!==null&&row.raw!==undefined&&row.raw!==''){",
    "  line(c,'Raw scan string (click to select, then copy):').style.cssText+='margin-top:8px;color:#666;font-size:12px';",
    "  codeBlock(c,row.raw);",
    "  if(row.bcid)barcode(c,row.raw,row.bcid);",
    "  if(row.decoded!==undefined){line(c,'Decoded back by the real backend parser (what the PDA scan sends):').style.cssText+='color:#666;font-size:12px';decodedBlock(c,row.decoded)}}",
    " if(row.raw2){line(c,'Raw variant 2 (click to select, then copy):').style.cssText+='margin-top:8px;color:#666;font-size:12px';codeBlock(c,row.raw2);if(row.bcid2)barcode(c,row.raw2,row.bcid2)}",
    " if(row.decodedOnly)decodedBlock(c,row.decoded);",
    " if(row.kv)kvTable(c,row.kv);",
    " host.appendChild(c)}",
    "function postJSON(url,body){return fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})",
    ".then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||r.status);return j})})}",
].join("\n");
}

/** GET /dev/picking-order — real picking-order scan targets (allocated
 *  allocations with their real batch snapshot, raw label per target). */
export function buildPickingOrderPreviewPage(): string {
  return [
    LAB_HEAD,
    "<title>Dev preview — picking-order scan targets</title>",
    LAB_CSS,
    "<h1>Dev preview — picking-order scan targets</h1>",
    "<p style='color:#666'>Real allocations of a live picking order (allocation_status allocated/partial). "
      + "Copy the raw string into the PDA scan (hardware scanner via the PNG, or the keyboard-wedge/manual entry). "
      + "Generation with tweaked fields stays on /dev/lab/picking.</p>",
    "<label>Picking order (allocated)</label><select id=order></select>",
    "<div id=hint style='color:#666;font-size:12px;margin:4px 0'></div>",
    "<div id=targets></div>",
    "<script>",
    "(function(){",
    "var $=function(id){return document.getElementById(id)};",
    renderRow(),
    "fetch('/dev/picking-order/orders').then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||r.status);return j})}).then(function(d){",
    " var sel=$('order');var orders=d.orders||[];",
    " if(!orders.length){var o=document.createElement('option');o.value='';o.textContent='(no allocated picking orders)';sel.appendChild(o);return}",
    " orders.forEach(function(o,i){var op=document.createElement('option');op.value=o.id;",
    "  op.textContent=o.orderNo+' \\u00b7 '+o.status+' \\u00b7 alloc '+o.allocationStatus+(o.customerCode?' \\u00b7 '+o.customerCode:'');sel.appendChild(op)});",
    " sel.onchange=loadTargets;loadTargets();",
    "}).catch(function(e){$('hint').textContent='orders load failed: '+e.message});",
    "function loadTargets(){",
    " var id=$('order').value;if(!id)return;",
    " $('targets').textContent='';$('hint').textContent='loading\\u2026';",
    " fetch('/dev/picking-order/orders/'+encodeURIComponent(id)+'/targets').then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||r.status);return j})}).then(function(d){",
    "  $('hint').textContent=(d.order?d.order.orderNo+' \\u00b7 '+d.order.status+' \\u00b7 alloc '+d.order.allocationStatus:'')+' \\u00b7 '+((d.targets||[]).length)+' scan targets';",
    "  (d.targets||[]).forEach(function(t){renderRow($('targets'),t)});",
    " }).catch(function(e){$('hint').textContent='targets load failed: '+e.message})}",
    "})();",
    "</script>",
    PAGE_TAIL,
  ].join("\n");
}

/** GET /dev/receiving-order-cn — CN receiving-order scan targets: per-part
 *  item labels built from the order's real line data + the box-scan (掃箱)
 *  carton QRs. Targets carry kind="item" | "box". */
export function buildReceivingCnPreviewPage(): string {
  return [
    LAB_HEAD,
    "<title>Dev preview — CN receiving scan targets</title>",
    LAB_CSS,
    "<h1>Dev preview — CN receiving scan targets</h1>",
    "<p style='color:#666'>Pending/scanning CN receiving orders (receiving_orders_cn). Item targets are per part group — the CN aggregate matcher credits FIFO across every open line of a part — built from the order's real line data with the brand's label builder and fed back through the real decoder. Box targets carry the printed carton QR (+ KOA carton-check variant when the box is KOA-only).</p>",
    "<label>CN receiving order (pending / scanning)</label><select id=order></select>",
    "<div id=hint style='color:#666;font-size:12px;margin:4px 0'></div>",
    "<div id=targets></div>",
    "<script>",
    "(function(){",
    "var $=function(id){return document.getElementById(id)};",
    renderRow(),
    "fetch('/dev/receiving-order-cn/orders').then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||r.status);return j})}).then(function(d){",
    " var sel=$('order');var orders=d.orders||[];",
    " if(!orders.length){var o=document.createElement('option');o.value='';o.textContent='(no pending/scanning CN orders)';sel.appendChild(o);return}",
    " orders.forEach(function(o){var op=document.createElement('option');op.value=o.id;",
    "  op.textContent=o.batchNo+' \\u00b7 '+o.status+' \\u00b7 '+(o.invoiceNos||'?')+(o.brands?' \\u00b7 '+o.brands:'')+' \\u00b7 '+o.itemCount+' items ('+(o.itemCount-o.resolvedCount)+' open)';sel.appendChild(op)});",
    " sel.onchange=loadTargets;loadTargets();",
    "}).catch(function(e){$('hint').textContent='orders load failed: '+e.message});",
    "function loadTargets(){",
    " var id=$('order').value;if(!id)return;",
    " $('targets').textContent='';$('hint').textContent='loading\\u2026';",
    " fetch('/dev/receiving-order-cn/orders/'+encodeURIComponent(id)+'/targets').then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||r.status);return j})}).then(function(d){",
    "  $('targets').textContent='';",
    "  var all=d.targets||[];var items=all.filter(function(t){return t.kind==='item'});var boxes=all.filter(function(t){return t.kind==='box'});",
    "  $('hint').textContent=(d.order?d.order.batchNo+' \\u00b7 '+d.order.status:'')+(d.note?' \\u00b7 '+d.note:'')+' \\u00b7 '+items.length+' item groups \\u00b7 '+boxes.length+' boxes';",
    "  var host=$('targets');",
    "  if(items.length){var h=document.createElement('h2');h.textContent='Item labels';host.appendChild(h)}",
    "  items.forEach(function(t){t.kv=matchKv(t);renderRow(host,t)});",
    "  if(boxes.length){var h2=document.createElement('h2');h2.textContent='Box scans (掃箱)';host.appendChild(h2)}",
    "  boxes.forEach(function(t){t.kv=boxKv(t);if(t.rawKoaCartonCheck){t.raw2=t.rawKoaCartonCheck;t.bcid2='qrcode'}renderRow(host,t)});",
    " }).catch(function(e){$('hint').textContent='targets load failed: '+e.message})}",
    "function matchKv(t){",
    " if(!t.match)return null;var kv={};",
    " t.match.lines.forEach(function(l){kv['credit '+(l.poNo||'?')+(l.poLine?' line '+l.poLine:'')+(l.ctnNo?' ctn '+l.ctnNo:'')+' '+(l.itemId||'').slice(0,8)]='+'+l.credit+' (scan_qty '+(l.scanQty||0)+'\\u2192'+((l.scanQty||0)+l.credit)+', line_qty '+l.lineQty+')'});",
    " kv.overQty=t.match.overQty;",
    " if(t.match.stampNote)kv.stamp=t.match.stampNote;",
    " return kv}",
    "function boxKv(t){",
    " var kv={};",
    " t.takes.forEach(function(k){kv['take '+(k.itemId||'').slice(0,8)]='+'+k.qty});",
    " kv.takeQty=t.takeQty;",
    " if(t.unknownQtyCount)kv.unknownQtyLines=t.unknownQtyCount;",
    " if(t.doneCount)kv.doneLines=t.doneCount;",
    " return kv}",
    "})();",
    "</script>",
    PAGE_TAIL,
  ].join("\n");
}

/** GET /dev/label — everything a picking-finished order would print
 *  (recorded label_prints payload rows, dry-rendered rows for rules never
 *  printed, verify expected values + template parse readback). */
export function buildLabelPreviewPage(): string {
  return [
    LAB_HEAD,
    "<title>Dev preview — order label print preview</title>",
    LAB_CSS,
    "<h1>Dev preview — order label print preview</h1>",
    "<p style='color:#666'>Picking-finished orders: every row the label rules would print. "
      + "source=recorded reads the last label_prints payload verbatim (reprint semantics); source=dry-render runs the mapping engine only — nothing is sent to the print service. "
      + "verify shows the rule's template parse of the raw + the package's expected fields.</p>",
    "<label>Picking order (picking_finished / shipped)</label><select id=order></select>",
    "<div id=hint style='color:#666;font-size:12px;margin:4px 0'></div>",
    "<div id=labels></div>",
    "<script>",
    "(function(){",
    "var $=function(id){return document.getElementById(id)};",
    renderRow(),
    "fetch('/dev/label/orders').then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||r.status);return j})}).then(function(d){",
    " var sel=$('order');var orders=d.orders||[];",
    " if(!orders.length){var o=document.createElement('option');o.value='';o.textContent='(no picking_finished / shipped orders)';sel.appendChild(o);return}",
    " orders.forEach(function(o,i){var op=document.createElement('option');op.value=o.id;",
    "  op.textContent=o.orderNo+' \\u00b7 '+o.status+(o.customerCode?' \\u00b7 '+o.customerCode:'')+(o.printCount?' \\u00b7 printed \\u00d7'+o.printCount:'');sel.appendChild(op)});",
    " sel.onchange=loadLabels;loadLabels();",
    "}).catch(function(e){$('hint').textContent='orders load failed: '+e.message});",
    "function loadLabels(){",
    " var id=$('order').value;if(!id)return;",
    " $('labels').textContent='';$('hint').textContent='loading\\u2026';",
    " fetch('/dev/label/orders/'+encodeURIComponent(id)+'/labels').then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||r.status);return j})}).then(function(d){",
    "  var host=$('labels');host.textContent='';",
    "  (d.rules||[]).forEach(function(rule){",
    "   var h=document.createElement('h2');h.textContent='Rule: '+rule.name+' \\u00b7 '+rule.labelType+' \\u00b7 '+rule.labelSource+' \\u00b7 template '+(rule.printTemplateId||'(none)');host.appendChild(h);",
    "   if(rule.verify){",
    "    line(host,'Verify: mode '+rule.verify.mode+' \\u00b7 source '+rule.verify.source+(rule.verify.codeType?' \\u00b7 codeType '+rule.verify.codeType:'')+(rule.verify.qrParam?' \\u00b7 qrParam '+rule.verify.qrParam:''));",
    "    if(rule.verify.template)line(host,'Template: '+rule.verify.template).style.fontFamily='ui-monospace,monospace';",
    "    var roles=(rule.verify.fields||[]).map(function(f){return f.key+(f.role&&f.role!==f.key?'('+f.role+')':'')}).join(', ');",
    "    if(roles)line(host,'Fields: '+roles).style.color='#555';",
    "   } else { line(host,'Verify: no verify template on any matched rule (legacy raw-exact-match mode)').style.color='#555' }",
    "   var rows=(d.labels||[]).filter(function(l){return l.ruleId===rule.ruleId});",
    "   if(!rows.length)line(host,'(no label rows — external/auto-machine rules print nothing)').style.color='#b45309';",
    "   rows.forEach(function(row){",
    "    row.head='['+row.source+'] '+(row.packageId?('package '+row.packageId):'box '+(row.shippingBoxId||'?'))+(row.pkg&&row.pkg.qty!=null?' \\u00b7 qty '+row.pkg.qty:'')+' \\u00b7 rule '+row.ruleId.slice(0,8);",
    "    row.kv={};",
    "    if(row.expected){for(var k in row.expected)row.kv['expected '+k]=row.expected[k]}",
    "    if(row.parsed){for(var k2 in row.parsed)row.kv['parsed '+k2]=row.parsed[k2]}",
    "    if(row.parseError)row.kv['parse error']=row.parseError;",
    "    if(row.params){for(var k3 in row.params)row.kv['param '+k3]=row.params[k3]}",
    "    renderRow(host,row)});",
    "  });",
    "  $('hint').textContent=(d.order?d.order.orderNo+' \\u00b7 '+d.order.status:'')+' \\u00b7 '+((d.rules||[]).length)+' rules \\u00b7 '+((d.labels||[]).length)+' label rows';",
    " }).catch(function(e){$('hint').textContent='labels load failed: '+e.message})}",
    "})();",
    "</script>",
    PAGE_TAIL,
  ].join("\n");
}

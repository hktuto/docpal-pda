

## Functions List
1. Cusomter Profile Management
  1.1. Goods WithIn Years XX
  1.2. Customer Labels (Outer, Inner)
  1.3. Packing List (Per Invoice or Group in 1 Packing List)

2. Supplier Profile Management
 2.1 QRCode Setting (brand-level since 2026-12: Brand Configs + QR Code Profiles pages; supplier_profiles keeps the override + pin)
 2.2 DateCode Format (per-brand on Brand Configs; warehouse default on Flow Config)
 2.3 Outdated Limit (months)
 
3. WMS Management
 3.1 Shelves Location
 3.2 Sub Inventory
 3.3 Print Internal Barcode labels
 3.4 Net Weight Formula
 3.5 Box Types
 3.6 Country List
 3.7 Scan Part Exceptions (manual source-key → target wcl_item_no map)

4. Invoice/Picking Management
 4.1 Change Item DateCode
 4.2 Change Supplier Packing List Delivery Date
 4.3 reorder picking order
 
5. Cancel Order Management
  5.1 cancel-records — read-only ingest log of upstream cancelled invoices / TN lines (`/cancel-records`)
  
6. Internal Transfer Management
  6.1 internal-transfer-orders — read-only list + detail of upstream-synced internal transfer orders (`/internal-transfer-orders`)
  - flow actions tbc
  
7. Document generation
  7.1 "Delivery Order List" (Excel)
  7.2 "Packing List" (Excel)
  7.3 "Shipper" (Excel)
  7.4 "TN" or "Invoice" (Excel)



## TOC
- Customer Management
  - List of all customer with filter and sort, click to open detail
    - detail of customer (1.1, 1.2)
  - Profile list (CRUD profiles, assign member customers, jsonb rule)
- Supplier Management
  - list of supplier with filter and sort
    - detail of supplier (2.1 2.2 2.3)
  - Date Code Counter Periods — CRUD counter→month periods for supplier label date-code encodings (e.g. KOA month counter); forward/backward counter ranges anchored to a period-start month
- Warehouse Management
  - shelves list ( create)
    - detail shelf (print qrcode, list box inside) (3.1)
  - shelf box list ( batch create ) 3.3
    - detail box ( print qrcode, list parts inside )
  - Sub inventory list 3.2
    - detail sub inventory ( update label )
  - Box Size 3.5
    - list box size ( create, delete )
      - detail box size (update value)
  - Country List 3.6
    - list country 
      - detail ( update label )
  - Stock Search
    - search stock by supplier and/or part no ( parts summary + lot list )
  - Scan Part Exceptions
    - list/search the manual "source key → target wcl_item_no" map for scans that match no parts-master row; create (with parts-master picker) / edit / deactivate; sort by use_count to review what the operators actually hit
  - Item Ledger
    - pick a part (search by wcl item no / part no), view current stock lots + totals and the full in/out transaction history (receiving order in, picking order out, date code / lot code / COO / COW per record)
- Invoice/Picking Management
  - list picking order with filter and sort , reorder picking order 4.3
    - New VMI — upload a VMI_Template_*.xlsx, one picking order per VMI Ref.No (decoded in the browser, gated on parts master + Sub Inventory→org)
    - detail picking order ( change item datacode, delevery date, download packing list and TN  ) 4.1, 4.2, 7.2, 7.4
- Receving Management
  - list receiving order with filter and sort
    - detail receiving order ( edit item details — date code / lot code / COO / COW / ctn no, single or batch, download shipper / finished shipper, and delivery order list ) 7.2, 7.3
  - Customer Receiving Upload (CN) — upload the customer receiving Excel (收貨確認及付款通知書); the app decodes it in-browser for verify/edit, submits the original file + verified JSON to a DocPal workflow, and tracks workflow status per upload. The /receiving-cn page lists the synced CN receiving orders (with still-processing uploads merged on top as pending rows), drill into an order for invoices/items/put-away task status; the upload wizard lives at /receiving-cn/new.
- Shipping Management
  - Packaging (打包, flow step `packaging` — opt-in, CN) — /packaging lists verified orders awaiting the confirm; detail records 按箱 (packing-record box count + total weight) or 按卡板 (per-cart box count + weight rows, totals derived server-side); packaged orders read back the numbers incl. per-cart breakdown. Same queue the PDA /packaging page works.
  - list shipping orders BY ORDER (read-only overview, `GET /shipping-orders/by-order`): per-order ready box/cart counts + `packaged` ✓ (packaging step); row links to the picking-order detail
    - shipping detail = the picking-order detail: packaging row (weight / packing-record box count vs scanned auto count / carts) + 標記出貨 button (ships every ready box) + copy summary for the delivery provider; per-box contents stay on the order's boxes table
- Issues
  - receiving issues, picking issues
  - Outdated warnings — supplier date-code scan warnings from picking / put-away scans, whole-order resolution with note; pending-count badge in nav; warning chip links from the picking / receiving order detail pages
  - Bug reports — in-app "Report a bug" inbox (PDA header + admin sidebar): category chips + note + optional photo, auto-captured route/user/activity trail; open → triaged → closed queue with unread badge, uat_ref cross-references the docs/uat ledger row
- Ad-hoc Put-Aways
  - read-only list of ad-hoc put-away batches (supplier, shelf, date range filters) with detail view showing full item list
- Settings
  - flow config, display config (date-code display template, receiving order name template), PDA view config (per-page PDA list/detail view editor), app download, user badges, user scope, task assignments (per-flow PDA task assignee picker: receiving-cn / picking / labeling / put-away / put-away-cn / measuring / verify / packaging; also editable on the picking-order and receiving-cn detail pages)
- Dropdown & Policy
  - Net Weight Formulas (was under Warehouse)
  - Box Sizes (was under Warehouse)
  - Country List (was under Warehouse)
  - Label Print Rules — CRUD rules mapping AND/OR conditions (org / sub-inventory / supplier / order no / customer) to a print template per label type (carton / item box / item), with priority and activate/deactivate (was under Settings)
  - Custom Print Label — upload a CSV, parse it in the browser, print the labels (placeholder page: file picker only)
- Inventory Labels — per-warehouse sub-inventory display labels; map a friendly label to each (org_id, sub_inventory_code) pair, with sort order and active flag

import { and, asc, count, eq, ilike, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { isCurrency, orderedCurrencies } from "../../currencies";
import type { Database } from "../../db/client";
import { items, locations, orderLines, orders, suppliers, warehouseReceiptLines, warehouseReceipts } from "../../db/schema";
import { loadLandedCosts } from "../costs/landed-cost";
import { cents, fromCents, loadLedger } from "../ledger/ledger";
import { main, newestFirst, orderColumns, PO_MAX_LENGTH, round2, unitSymbol } from "../orders/orders.routes";
import { dollarCost, dollarCostTotal, orderSettlement } from "../orders/money";
import { orderFilter } from "./reports";

// Owner: Agent R. RPT-O2 GET /reports/orders (docs/phase2-contracts.md section 4.2; shape in 8.R; the comprehensive
// report's additions in docs/order-report.md; money per docs/unified-ledger.md): every order with its settlement,
// closure and landed cost, filtered. Settled, outstanding and payment status are the ledger's FIFO projection, so
// value - settled = outstanding on every row (never negative); agent payments are sea freight, apart.

export const ORDER_STATES = ["pending", "active", "closed"] as const;
export const PAYMENT_STATES = ["awaiting_goods", "unpaid", "partly", "paid"] as const;

export const orderReportsQuery = z
  .strictObject({
    po: z.string().trim().max(PO_MAX_LENGTH).optional(),
    /** A case-insensitive part of the supplier's name. */
    supplier: z.string().trim().max(200).optional(),
    supplierId: z.uuid().optional(),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    status: z.enum(ORDER_STATES).optional(),
    /** The order's stage (1-6): the shipment status filter (3 in a container, 4 clearing, 5 on the road, 6 in the warehouse). */
    stage: z
      .string()
      .regex(/^[1-6]$/)
      .transform(Number)
      .optional(),
    currency: z.string().refine(isCurrency).optional(),
    warehouseId: z.uuid().optional(),
    paymentStatus: z.enum(PAYMENT_STATES).optional(),
  })
  .refine((query) => !query.from || !query.to || query.from <= query.to);
type Query = z.infer<typeof orderReportsQuery>;

/** Pending: not yet received (stage 1); closed: section 1's rule (ORD-1 `closed`); active: the rest. */
const stateOf = (row: { stage: number; closed: boolean }) => (row.stage === 1 ? "pending" : row.closed ? "closed" : "active");
const sum = <T>(rows: T[], pick: (row: T) => number) => rows.reduce((total, row) => total + pick(row), 0);
/** RPT-O2 rows carry the agent's INR only (docs/unified-ledger.md). */
const withoutAgentCny = <T extends { agentPaidCny: unknown }>({ agentPaidCny: _agentPaidCny, ...rest }: T) => rest;
/** `%`, `_` and `\` typed in the PO filter match themselves (LIKE's default escape is `\`). */
const escapeLike = (value: string) => value.replace(/[\\%_]/g, "\\$&");

/** RPT-O2's response: the filtered orders, their summary, the filter echo (names) and the page's select options. */
export const orderReports = async (db: Database, q: Query) => (await buildOrderReports(db, q)).report;

/**
 * Totals per order currency (never added across currencies); a held account's orders (D4) are listed but count in no
 * total. RPT-O2's summary and RPT-S1's suppliers.
 */
export function currencyTotals<T extends { currency: string; held: boolean; orderValueCny: number; poValueCny: number; settledCny: number | null; outstandingCny: number | null }>(list: T[]) {
  return orderedCurrencies(list.map((row) => row.currency)).map((currency) => {
    const inCurrency = list.filter((row) => row.currency === currency && !row.held);
    return {
      currency,
      orderValueCny: round2(sum(inCurrency, (row) => row.orderValueCny)),
      poValueCny: round2(sum(inCurrency, (row) => row.poValueCny)),
      settledCny: fromCents(sum(inCurrency, (row) => cents(row.settledCny ?? 0))),
      outstandingCny: fromCents(sum(inCurrency, (row) => cents(row.outstandingCny ?? 0))),
    };
  });
}

/** The report's SQL filters, over `orders` joined to `suppliers` (status and payment status are applied after, in memory). */
function reportWhere(q: Query) {
  const po = q.po || undefined;
  const supplierText = q.supplier || undefined;
  // Orders with some of their own goods on a stocked receipt at that warehouse.
  const stockedAt = sql`exists (select 1 from ${warehouseReceiptLines}
    join ${warehouseReceipts} on ${warehouseReceipts.id} = ${warehouseReceiptLines.receiptId} and ${warehouseReceipts.status} = 'stocked'
    join ${orderLines} on ${orderLines.id} = ${warehouseReceiptLines.orderLineId}
    where ${orderLines.orderId} = ${orders.id} and ${warehouseReceipts.locationId} = ${q.warehouseId})`;
  return and(
    orderFilter(q),
    po ? ilike(orders.poNumber, `%${escapeLike(po)}%`) : undefined,
    supplierText ? ilike(suppliers.name, `%${escapeLike(supplierText)}%`) : undefined,
    q.stage ? eq(orders.stage, q.stage) : undefined,
    q.currency ? eq(orders.currency, q.currency) : undefined,
    q.warehouseId ? stockedAt : undefined,
  );
}

/** The ids of the orders the report's SQL filters keep: a subquery, a superset of its rows (RPT-S1 reads their lines beside it). */
export const reportOrderIds = (db: Database, q: Query) =>
  db.select({ id: orders.id }).from(orders).innerJoin(suppliers, eq(suppliers.id, orders.supplierId)).where(reportWhere(q));

/** The report and each kept order's landed cost (RPT-S1 adds its parts). Seven queries, plus loadLandedCosts. */
export async function buildOrderReports(db: Database, q: Query) {
  const po = q.po || undefined;
  const supplierText = q.supplier || undefined;
  const nameOf = (table: typeof suppliers | typeof locations, id?: string) => (id ? db.select({ name: table.name }).from(table).where(eq(table.id, id)) : []);

  const [rows, supplierOptions, warehouseOptions, supplier, warehouse, ledger] = await Promise.all([
    db
      .select({ ...orderColumns, supplierCode: suppliers.code, usdRate: orders.usdRate })
      .from(orders)
      .innerJoin(suppliers, eq(suppliers.id, orders.supplierId))
      .innerJoin(main, and(eq(main.orderId, orders.id), eq(main.position, 0)))
      .innerJoin(items, eq(items.id, main.itemId))
      .where(reportWhere(q))
      .orderBy(...newestFirst),
    db
      .select({ id: suppliers.id, name: suppliers.name })
      .from(suppliers)
      .where(eq(suppliers.status, "Active"))
      .orderBy(asc(suppliers.createdAt), asc(suppliers.name)),
    db
      .select({ id: locations.id, name: locations.name })
      .from(locations)
      .where(and(eq(locations.type, "Warehouse"), eq(locations.status, "Active")))
      .orderBy(asc(locations.createdAt), asc(locations.name)),
    nameOf(suppliers, q.supplierId),
    nameOf(locations, q.warehouseId),
    // Every row is the supplier's when one is given (orderFilter), and each account's FIFO projection reads only its own
    // rows: that supplier's ledger settles them exactly as the whole one does.
    loadLedger(db, q.supplierId ? { supplierIds: [q.supplierId] } : {}),
  ]);
  // Status and payment status come from the row's own figures and the projection, so they are applied here. A held or
  // unposted order has no payment status, so it matches none.
  const kept = rows.filter((row) => (!q.status || stateOf(row) === q.status) && (!q.paymentStatus || ledger.order(row.id)?.paymentStatus === q.paymentStatus));
  const ids = kept.map((row) => row.id);
  const [costs, lineTotals] = await Promise.all([
    loadLandedCosts(db, ids, ledger),
    // Every line of the kept orders, per unit: how many items and how much was ordered (never added across units).
    ids.length
      ? db
          .select({ orderId: orderLines.orderId, unit: unitSymbol, lines: count(), quantity: sql<number>`sum(${orderLines.quantity})`.mapWith(Number) })
          .from(orderLines)
          .innerJoin(items, eq(items.id, orderLines.itemId))
          .where(inArray(orderLines.orderId, ids))
          .groupBy(orderLines.orderId, unitSymbol)
      : [],
  ]);
  const list = kept.map((row) => {
    const cost = costs.get(row.id)!;
    const units = lineTotals.filter((total) => total.orderId === row.id).sort((a, b) => (a.unit === "pcs" ? -1 : b.unit === "pcs" ? 1 : a.unit.localeCompare(b.unit)));
    return {
      id: row.id,
      po: row.po,
      orderDate: row.orderDate,
      deliveryDate: row.deliveryDate,
      stage: row.stage,
      supplier: { id: row.supplierId, name: row.supplierName, code: row.supplierCode },
      currency: row.currency,
      /** The rate saved on the order (null for older orders) and the PO value at it; paidInr stays at each payment's own rate. */
      exchangeRate: row.exchangeRate,
      orderValueInr: row.orderValueInr,
      item: row.item,
      quantity: row.quantity,
      unit: row.unit,
      received: row.received,
      stocked: row.stocked,
      /** Distinct lines on the order, and the ordered quantity per unit over every line. */
      lineCount: sum(units, (total) => total.lines),
      quantities: units.map((total) => ({ unit: total.unit, quantity: total.quantity })),
      closed: row.closed,
      closedOn: row.closedOn,
      /** Received quantity × rate; poValueCny is the ordered quantity × rate, for reference. */
      orderValueCny: row.orderValueCny,
      poValueCny: row.poValueCny,
      /** INR per 1 USD saved on the order (0019; null when none was known), and the order value in USD (money.ts `dollarCost`). */
      usdRate: row.usdRate,
      dollarCost: dollarCost(row),
      ...withoutAgentCny(orderSettlement(ledger.order(row.id), row)),
      /** null until the order has any cost (as the Landed Cost list hides costless orders). */
      landedCostInr: cost.totalInr > 0 ? cost.totalInr : null,
      perPieceInr: cost.totalInr > 0 ? cost.perPieceInr : null,
    };
  });
  const report = {
    rows: list,
    summary: {
      orders: list.length,
      byCurrency: currencyTotals(list),
      /** USD over the orders not held; `usd` null when any has no USD rate (`missing` of them). */
      dollarCost: dollarCostTotal(list.filter((row) => !row.held).map((row) => row.dollarCost)),
      // A held account's orders (D4) count in no total, their landed cost included.
      paidInr: fromCents(sum(list.filter((row) => !row.held), (row) => cents(row.paidInr ?? 0))),
      landedCostInr: round2(sum(list.filter((row) => !row.held), (row) => row.landedCostInr ?? 0)),
    },
    filter: {
      po: po ?? null,
      supplierName: supplierText ?? null,
      supplier: supplier[0]?.name ?? null,
      from: q.from ?? null,
      to: q.to ?? null,
      status: q.status ?? null,
      stage: q.stage ?? null,
      currency: q.currency ?? null,
      warehouse: warehouse[0]?.name ?? null,
      paymentStatus: q.paymentStatus ?? null,
    },
    options: { suppliers: supplierOptions, warehouses: warehouseOptions },
  };
  // The ledger read here (that supplier's when the query names one), so a caller needing the same one reads it once.
  return { report, costs, ledger };
}

import { and, asc, desc, eq, exists, inArray, or, sql } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";

import { requirePermission } from "../../auth/current-user";
import { clearingAgents, clearings, containers, transports, warehouseReceipts } from "../../db/schema";
import { conflict, notFound, validationFailed } from "../../http/errors";
import { parse } from "../../http/validate";
import type { RouteContext } from "../context";
import { recordFinalCostsOfContainer } from "../costs/landed-cost";
import { round2 } from "../orders/orders.routes";
import { moveOrdersToStage, settleStages } from "../stages-shared";
import {
  addDays,
  closed,
  complete,
  containerOrders,
  daysBetween,
  goodsIn,
  goodsView,
  inr,
  isUuid,
  lockContainer,
  lockContainerOrders,
  optionalDate,
  STAGE_MESSAGES,
  text,
  todayInIndia,
} from "./common";

// Owner: A5. CLR-1 GET /clearings, CLR-2 GET /clearings/:containerId, CLR-3 PUT /clearings/:containerId
// (docs/wave3-contracts.md sections 2, 3 and 5; shapes in section 8), CLR-4 DELETE /clearings/:containerId.

export const CLEARING_MESSAGES = {
  agent: "Choose a clearing agent from the list.",
  arrivedOn: "Enter the date it arrived at the port.",
  arrivedFuture: "The arrival date can't be after today.",
  arrivedBeforeLoading: "The arrival date can't be before the loading date.",
  beforeArrival: "This date can't be before the arrival at port.",
  clearedBeforeDuty: "The cleared date can't be before the duty was paid.",
  billOfEntry: "Enter the bill of entry number.",
  dutyPaidOn: "Enter the date the duty was paid.",
  clearedOn: "Enter the date it was cleared.",
  // Proposed wording (CLR-4).
  tripDepends: (number: string, lr: string, stocked: boolean) =>
    stocked
      ? `The clearing of container ${number} can't be deleted: transport trip ${lr} and its warehouse receipt depend on it. Warehouse receipts can't be removed in the app.`
      : `The clearing of container ${number} can't be deleted: transport trip ${lr} depends on it. Delete that trip first.`,
};
const M = CLEARING_MESSAGES;

const clearingBody = z.strictObject({
  clearingAgentId: z.uuid({ error: M.agent }),
  arrivedOn: z.iso.date({ error: M.arrivedOn }),
  handedOn: optionalDate(),
  billOfEntry: text(),
  dutyPaidOn: optionalDate(),
  clearedOn: optionalDate(),
  goodsValueInr: inr().nullable().default(null),
  customsDutyInr: inr().default(0),
  otherDutiesInr: inr().default(0),
  agentChargesInr: inr().default(0),
  portChargesInr: inr().default(0),
  complete,
});
type ClearingBody = z.infer<typeof clearingBody>;

const costOf = sql<number>`${clearings.customsDutyInr} + ${clearings.otherDutiesInr} + ${clearings.agentChargesInr} + ${clearings.portChargesInr}`.mapWith(Number);

/** The date rules (section 5), plus what "Mark cleared" needs. */
function dateProblems(input: ClearingBody, loadedOn: string | null) {
  const today = todayInIndia();
  const problems: Record<string, string> = {};
  if (input.arrivedOn > today) problems.arrivedOn = M.arrivedFuture;
  else if (loadedOn && input.arrivedOn < loadedOn) problems.arrivedOn = M.arrivedBeforeLoading;
  for (const key of ["handedOn", "dutyPaidOn", "clearedOn"] as const) {
    const day = input[key];
    if (day && day > today) problems[key] = STAGE_MESSAGES.future;
    else if (day && day < input.arrivedOn) problems[key] = M.beforeArrival;
  }
  if (!problems.clearedOn && input.clearedOn && input.dutyPaidOn && input.clearedOn < input.dutyPaidOn) problems.clearedOn = M.clearedBeforeDuty;
  if (input.complete) {
    if (!input.billOfEntry) problems.billOfEntry = M.billOfEntry;
    if (!input.dutyPaidOn) problems.dutyPaidOn = M.dutyPaidOn;
    if (!input.clearedOn) problems.clearedOn = M.clearedOn;
  }
  return problems;
}

export function clearingRoutes({ db }: RouteContext) {
  const router = Router();

  // CLR-1. One row per arrived container (a clearing needs one), newest arrival first; KPIs over today in India.
  router.get("/clearings", requirePermission("clearing", "View"), async (_req, res) => {
    // The agents (active ones plus any on a clearing) do not depend on the rows: both load together.
    const agentsQuery = db
      .select({ id: clearingAgents.id, name: clearingAgents.name })
      .from(clearingAgents)
      .where(
        or(
          eq(clearingAgents.status, "Active"),
          exists(db.select({ id: clearings.id }).from(clearings).where(eq(clearings.clearingAgentId, clearingAgents.id))),
        ),
      )
      .orderBy(asc(clearingAgents.createdAt), asc(clearingAgents.name));
    const rowsQuery = db
      .select({
        containerId: containers.id,
        number: containers.number,
        terms: containers.terms,
        eta: containers.eta,
        agentId: clearingAgents.id,
        agentName: clearingAgents.name,
        arrivedOn: clearings.arrivedOn,
        handedOn: clearings.handedOn,
        billOfEntry: clearings.billOfEntry,
        dutyPaidOn: clearings.dutyPaidOn,
        clearedOn: clearings.clearedOn,
        status: clearings.status,
        clearingCostInr: costOf,
        // The four charges apart and the value of goods for duty (docs/report-downloads.md); null while waiting.
        goodsValueInr: clearings.goodsValueInr,
        customsDutyInr: clearings.customsDutyInr,
        otherDutiesInr: clearings.otherDutiesInr,
        agentChargesInr: clearings.agentChargesInr,
        portChargesInr: clearings.portChargesInr,
        tripLr: transports.lrNumber,
        tripStatus: transports.status,
        warehouseReceipt: warehouseReceipts.status,
      })
      .from(containers)
      .leftJoin(clearings, eq(clearings.containerId, containers.id))
      .leftJoin(clearingAgents, eq(clearingAgents.id, clearings.clearingAgentId))
      .leftJoin(transports, eq(transports.containerId, containers.id))
      .leftJoin(warehouseReceipts, eq(warehouseReceipts.transportId, transports.id))
      .where(eq(containers.status, "arrived"))
      .orderBy(desc(sql`coalesce(${clearings.arrivedOn}, ${containers.eta})`), desc(containers.createdAt));
    // Each listed (arrived) container's POs, read beside the rows.
    const arrived = db.select({ id: containers.id }).from(containers).where(eq(containers.status, "arrived"));
    const [rows, agents, byContainer] = await Promise.all([rowsQuery, agentsQuery, containerOrders(db, arrived)]);
    const list = rows.map(({ agentId, agentName, status, clearingCostInr, tripLr, tripStatus, warehouseReceipt, ...row }) => ({
      ...row,
      agent: agentId ? { id: agentId, name: agentName! } : null,
      billOfEntry: row.billOfEntry ?? "",
      orders: byContainer.get(row.containerId)?.orders ?? [],
      status: status ?? "waiting",
      clearingCostInr: status ? clearingCostInr : 0,
      // What depends on the clearing (CLR-4 refuses while there is a trip).
      trip: tripLr ? { lrNumber: tripLr, status: tripStatus!, warehouseReceipt } : null,
    }));

    const since = addDays(todayInIndia(), -29);
    const cleared = list.filter((row) => row.status === "cleared" && row.clearedOn! >= since);
    const days = cleared.reduce((sum, row) => sum + daysBetween(row.arrivedOn!, row.clearedOn!), 0);
    res.json({
      kpis: {
        inClearingNow: list.filter((row) => row.status !== "cleared").length,
        clearedLast30Days: cleared.length,
        averageDaysToClear: cleared.length ? Math.round((days / cleared.length) * 10) / 10 : null,
        clearingCostLast30DaysInr: round2(cleared.reduce((sum, row) => sum + row.clearingCostInr, 0)),
      },
      rows: list,
      agents,
    });
  });

  // CLR-2. Any container (the form says when it hasn't arrived); agents are the active ones plus the saved one.
  router.get("/clearings/:containerId", requirePermission("clearing", "View"), async (req, res) => {
    const id = String(req.params.containerId);
    if (!isUuid(id)) throw notFound("Container");
    // Everything together, the saved agent by subquery; an unknown container is 404 once the reads are in.
    const [[container], [clearing = null], goods, agents] = await Promise.all([
      db
        .select({
          id: containers.id,
          number: containers.number,
          status: containers.status,
          terms: containers.terms,
          loadedOn: containers.loadedOn,
          eta: containers.eta,
        })
        .from(containers)
        .where(eq(containers.id, id)),
      db
        .select({
          id: clearings.id,
          clearingAgentId: clearings.clearingAgentId,
          arrivedOn: clearings.arrivedOn,
          handedOn: clearings.handedOn,
          billOfEntry: clearings.billOfEntry,
          dutyPaidOn: clearings.dutyPaidOn,
          clearedOn: clearings.clearedOn,
          goodsValueInr: clearings.goodsValueInr,
          customsDutyInr: clearings.customsDutyInr,
          otherDutiesInr: clearings.otherDutiesInr,
          agentChargesInr: clearings.agentChargesInr,
          portChargesInr: clearings.portChargesInr,
          status: clearings.status,
        })
        .from(clearings)
        .where(eq(clearings.containerId, id)),
      goodsIn(db, id),
      db
        .select({ id: clearingAgents.id, name: clearingAgents.name, contactPerson: clearingAgents.contactPerson, phone: clearingAgents.phone })
        .from(clearingAgents)
        .where(
          or(
            eq(clearingAgents.status, "Active"),
            inArray(clearingAgents.id, db.select({ id: clearings.clearingAgentId }).from(clearings).where(eq(clearings.containerId, id))),
          ),
        )
        .orderBy(asc(clearingAgents.createdAt), asc(clearingAgents.name)),
    ]);
    if (!container) throw notFound("Container");
    res.json({ container, clearing, ...goodsView(goods), agents });
  });

  // CLR-3. One transaction: the container row, then the clearing row, locked. The first save moves the orders to 4.
  router.put("/clearings/:containerId", requirePermission("clearing", "Enter"), async (req, res) => {
    const id = String(req.params.containerId);
    if (!isUuid(id)) throw notFound("Container");
    const input = parse(clearingBody, req.body);
    const clearing = await db.transaction(async (tx) => {
      const container = await lockContainer(tx, id);
      if (container.status !== "arrived") throw conflict("container_not_arrived", STAGE_MESSAGES.notArrived);
      const saved = (await tx.select({ id: clearings.id, status: clearings.status }).from(clearings).where(eq(clearings.containerId, id)).for("update"))[0];
      if (saved?.status === "cleared") throw closed();

      const problems = dateProblems(input, container.loadedOn);
      const agent = await tx
        .select({ id: clearingAgents.id })
        .from(clearingAgents)
        .where(and(eq(clearingAgents.id, input.clearingAgentId), eq(clearingAgents.status, "Active")));
      if (agent.length === 0) problems.clearingAgentId = M.agent;
      if (Object.keys(problems).length > 0) throw validationFailed(problems);

      const { complete: done, ...values } = input;
      const row = { ...values, status: done ? "cleared" : "in_clearing", updatedBy: req.user!.id };
      const written = saved
        ? await tx.update(clearings).set(row).where(eq(clearings.id, saved.id)).returning({ id: clearings.id, status: clearings.status })
        : await tx
            .insert(clearings)
            .values({ ...row, containerId: id, createdBy: req.user!.id })
            .returning({ id: clearings.id, status: clearings.status });
      // Every save, not only the first: the move is forward-only, so later saves change nothing.
      await moveOrdersToStage(tx, id, 4);
      // A save that completes an order's landed cost protects it from now on (costs/landed-cost.ts).
      await recordFinalCostsOfContainer(tx, id);
      return written[0]!;
    });
    res.json({ clearing });
  });

  // CLR-4. Management only (clearing Full). One transaction: the container, then the clearing, locked as CLR-3 and TRN-3
  // lock them, so no trip can start between the check and the delete. A trip (TRN-3 needs a cleared clearing), and
  // with it any warehouse receipt, refuses it. Only the clearing row goes, cleared or not: its charges leave the landed
  // cost (computed live), the container stays arrived (waiting for clearing again), its orders step back
  // (settleStages). Payments are recorded per order, never per clearing, and stay.
  router.delete("/clearings/:containerId", requirePermission("clearing", "Full"), async (req, res) => {
    const id = String(req.params.containerId);
    if (!isUuid(id)) throw notFound("Clearing");
    const number = await db.transaction(async (tx) => {
      const container = (await tx.select({ number: containers.number }).from(containers).where(eq(containers.id, id)).for("update"))[0];
      const clearing = container && (await tx.select({ id: clearings.id }).from(clearings).where(eq(clearings.containerId, id)).for("update"))[0];
      if (!container || !clearing) throw notFound("Clearing");
      const trip = (
        await tx
          .select({ lr: transports.lrNumber, receipt: warehouseReceipts.status })
          .from(transports)
          .leftJoin(warehouseReceipts, eq(warehouseReceipts.transportId, transports.id))
          .where(eq(transports.containerId, id))
      )[0];
      if (trip) throw conflict("in_use", M.tripDepends(container.number, trip.lr, trip.receipt !== null));
      const orderIds = await lockContainerOrders(tx, id);
      await tx.delete(clearings).where(eq(clearings.id, clearing.id));
      await settleStages(tx, orderIds);
      return container.number;
    });
    // ponytail: the server log is the deletion record; an audit table needs a migration, add one when audits are asked for.
    console.info(`Clearing of container ${number} (${id}) deleted by user ${req.user!.id}.`);
    res.status(204).end();
  });

  return router;
}

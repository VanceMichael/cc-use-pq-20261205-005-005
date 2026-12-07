import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { FleetCatalog, deviceInput, inspectionInput, modeInput, operatorInput, stationInput } from "../network/catalog.js";
import { RoamingRules, agreementInput, rateInput } from "../network/agreements.js";
import { Billing, tariffInput } from "../finance/charges.js";
import { ClearingDesk, acknowledgeInput, closeInput } from "../finance/clearing.js";
import {
  DisputeDesk,
  cancelDisputeInput,
  confirmDisputeInput,
  openDisputeInput,
  opinionInput,
  requirePartyActor,
  withdrawOpinionInput,
} from "../finance/disputes.js";
import { RentalDesk, borrowInput, paymentInput, returnInput } from "../rentals/lifecycle.js";
import { ClaimsOffice, openClaimInput, resolveClaimInput } from "../operations/claims.js";
import { TransferOffice, cancelTransferInput, handoverInput, receiveTransferInput, requestTransferInput } from "../operations/transfers.js";
import { OperationReports } from "../operations/reports.js";
import { Reconciliation } from "../operations/reconcile.js";
import { Store } from "../storage/store.js";
import type { Action } from "../storage/store.js";
import { MAX_EPOCH, fields, id, optionalId } from "../shared/values.js";
import { forbidden, missing, ServiceError } from "../shared/errors.js";
import { authenticateWith, configPrincipals, principalKey, requireCustomer, requireOrigin, requireScope, requireStation } from "./principals.js";
import type { Principal } from "./principals.js";
import { jsonBody, pageLimit, queryInteger, queryTime, send, sendError } from "./transport.js";

type Change = (body: unknown, actor: Principal) => Action<unknown>;
type Read = (query: URLSearchParams, actor: Principal) => unknown;

function action<T>(subject: string, response: T, facts: Record<string, unknown>): Action<T> {
  return { subject, response, facts };
}

function needId(query: URLSearchParams, key: string): string {
  return id(query.get(key), key);
}

function afterId(query: URLSearchParams): string | undefined {
  return optionalId(query.get("after") ?? undefined, "下一页起点");
}

interface Options {
  database: string;
  credentials: unknown;
  clock?: () => number;
}

export function createService(options: Options) {
  const authenticate = authenticateWith(configPrincipals(options.credentials));
  const store = new Store(options.database);
  const clock = options.clock ?? Date.now;
  const fleet = new FleetCatalog(store.db);
  const routes = new RoamingRules(store.db, fleet);
  const billing = new Billing(store.db, fleet);
  const rentals = new RentalDesk(store.db, fleet, routes, billing);
  const clearing = new ClearingDesk(store.db, fleet, routes);
  const claims = new ClaimsOffice(store.db, rentals, billing);
  const transfers = new TransferOffice(store.db, fleet);
  const reconciliation = new Reconciliation(store.db);
  const reports = new OperationReports(store.db, fleet);
  const disputes = new DisputeDesk(store.db);

  const openDispute: Change = (body, actor) => {
    const input = openDisputeInput(body);
    const dispute = disputes.open(input, actor);
    return action(dispute.id, dispute, {
      rentalId: dispute.rentalId, origin: dispute.originId, host: dispute.hostId,
      round: dispute.round, baseFee: dispute.baseFee, status: dispute.status,
    });
  };

  const submitDisputeOpinion: Change = (body, actor) => {
    const input = opinionInput(body);
    const current = disputes.getDispute(input.disputeId);
    const party = requirePartyActor(actor, current);
    const dispute = disputes.submitOpinion(input, party, actor.id);
    return action(dispute.id, dispute, {
      party, proposedFee: input.proposedFee, status: dispute.status,
      agreedAmount: dispute.agreedAmount,
    });
  };

  const withdrawDisputeOpinion: Change = (body, actor) => {
    const input = withdrawOpinionInput(body);
    const current = disputes.getDispute(input.disputeId);
    const party = requirePartyActor(actor, current);
    const dispute = disputes.withdrawOpinion(input, party);
    return action(dispute.id, dispute, { party, withdrawnAt: input.at, status: dispute.status });
  };

  const cancelDispute: Change = (body, actor) => {
    const input = cancelDisputeInput(body);
    const current = disputes.getDispute(input.id);
    requirePartyActor(actor, current);
    const dispute = disputes.cancelDispute(input);
    return action(dispute.id, dispute, { status: dispute.status, closedAt: dispute.closedAt });
  };

  const confirmDispute: Change = (body, actor) => {
    requireScope(actor, "finance");
    const input = confirmDisputeInput(body);
    const dispute = disputes.confirmCorrection(input);
    return action(dispute.id, dispute, {
      correctionId: dispute.correctionId, delta: dispute.correction?.delta ?? 0,
      agreedFee: dispute.agreedAmount, periodStart: dispute.correction?.periodStart ?? null,
    });
  };

  const changes: Record<string, Change> = {
    "/v1/operators": (body, actor) => {
      requireScope(actor, "network");
      const operator = fleet.addOperator(operatorInput(body));
      return action(operator.id, operator, { region: operator.region, currency: operator.currency });
    },
    "/v1/stations": (body, actor) => {
      requireScope(actor, "network");
      const station = fleet.addStation(stationInput(body));
      return action(station.id, station, { operator: station.operatorId, slots: station.slots });
    },
    "/v1/station-mode": (body, actor) => {
      const input = modeInput(body);
      requireStation(actor, input.stationId);
      const previous = fleet.getStation(input.stationId);
      const station = fleet.changeMode(input);
      return action(station.id, station, { from: previous.mode, to: station.mode });
    },
    "/v1/devices": (body, actor) => {
      const input = deviceInput(body);
      requireOrigin(actor, input.ownerId);
      const device = fleet.enroll(input);
      return action(device.id, device, { owner: device.ownerId, station: input.stationId, slot: input.slot });
    },
    "/v1/inspection": (body, actor) => {
      const input = inspectionInput(body);
      requireStation(actor, input.stationId);
      const slot = fleet.inspect(input);
      return action(slot.deviceId!, slot, {
        station: slot.stationId, slot: slot.number, passed: input.passed, released: slot.state === "ready",
      });
    },
    "/v1/agreements": (body, actor) => {
      requireScope(actor, "network");
      const rule = routes.addAgreement(agreementInput(body));
      return action(rule.id, rule, { origin: rule.origin, host: rule.host, effectiveAt: rule.effectiveAt, honorUntil: rule.honorUntil });
    },
    "/v1/rates": (body, actor) => {
      requireScope(actor, "finance");
      const rate = routes.addRate(rateInput(body));
      return action(rate.id, rate, { from: rate.from, to: rate.to, startsAt: rate.startsAt, endsAt: rate.endsAt });
    },
    "/v1/tariffs": (body, actor) => {
      const input = tariffInput(body);
      requireOrigin(actor, input.operatorId);
      const tariff = billing.addTariff(input);
      return action(tariff.id, tariff, { operator: tariff.operatorId, startsAt: tariff.startsAt, endsAt: tariff.endsAt });
    },
    "/v1/borrow": (body, actor) => {
      const input = borrowInput(body);
      requireStation(actor, input.stationId);
      const loan = rentals.borrow(input);
      return action(loan.id, loan, { device: loan.deviceId, station: loan.originStation, tariff: loan.tariff.id });
    },
    "/v1/return": (body, actor) => {
      const input = returnInput(body);
      requireStation(actor, input.stationId);
      const { rental, receipt, slot } = rentals.acceptReturn(input);
      const fee = clearing.postReturn(rental, receipt);
      const invoice = billing.getInvoice(rental.id);
      return action(rental.id, { receipt, slot, invoice, accrual: fee }, {
        returnId: receipt.id, station: receipt.stationId, slot: receipt.slot,
        fee: invoice.charge.fee, pendingRate: fee !== null && fee.fee === null,
      });
    },
    "/v1/collection": (body, actor) => {
      const input = paymentInput(body);
      requireOrigin(actor, rentals.get(input.rentalId).originId);
      const invoice = billing.collect(input.rentalId, input.receipt, input.amount, input.at);
      return action(input.rentalId, invoice, { receipt: input.receipt, collected: invoice.collected });
    },
    "/v1/convert-fee": (body, actor) => {
      requireScope(actor, "finance");
      const input = fields(body, ["rentalId"]);
      const row = clearing.retryConversion(id(input.rentalId, "借单"));
      return action(row.rentalId, row, { rate: row.rate?.id ?? null, fee: row.fee, currency: row.currency });
    },
    "/v1/close-clearing": (body, actor) => {
      requireScope(actor, "finance");
      const statement = clearing.createStatement(closeInput(body));
      reconciliation.requireCleanStatement(statement);
      return action(statement.id, statement, {
        origin: statement.originId, host: statement.hostId, total: statement.total, members: statement.entries.length,
      });
    },
    "/v1/ack-clearing": (body, actor) => {
      const input = acknowledgeInput(body);
      const current = clearing.getStatement(input.id);
      requireOrigin(actor, current.hostId);
      reconciliation.requireCleanStatement(current);
      const statement = clearing.acknowledge(input.id, input.at);
      return action(input.id, statement, { host: statement.hostId, receivedAt: statement.acknowledgedAt });
    },
    "/v1/disputes": openDispute,
    "/v1/dispute": openDispute,
    "/v1/open-dispute": openDispute,
    "/v1/fee-disputes": openDispute,
    "/v1/dispute-opinions": submitDisputeOpinion,
    "/v1/dispute-opinion": submitDisputeOpinion,
    "/v1/dispute-reviews": submitDisputeOpinion,
    "/v1/dispute-review": submitDisputeOpinion,
    "/v1/submit-dispute-opinion": submitDisputeOpinion,
    "/v1/dispute-opinion-withdraw": withdrawDisputeOpinion,
    "/v1/withdraw-dispute-opinion": withdrawDisputeOpinion,
    "/v1/withdraw-dispute-review": withdrawDisputeOpinion,
    "/v1/disputes/cancel": cancelDispute,
    "/v1/cancel-dispute": cancelDispute,
    "/v1/disputes/confirm": confirmDispute,
    "/v1/confirm-dispute": confirmDispute,
    "/v1/confirm-correction": confirmDispute,
    "/v1/create-correction": confirmDispute,
    "/v1/issue-correction": confirmDispute,
    "/v1/claims": (body, actor) => {
      const input = openClaimInput(body);
      requireCustomer(actor, input.customerId);
      const claim = claims.open(input);
      return action(claim.rentalId, claim, { claimId: claim.id, category: claim.category, receivedAt: claim.submittedAt });
    },
    "/v1/resolve-claim": (body, actor) => {
      const input = resolveClaimInput(body);
      const priorClaim = claims.get(input.id);
      requireOrigin(actor, rentals.get(priorClaim.rentalId).originId);
      const claim = claims.resolve(input);
      return action(claim.rentalId, claim, { claimId: claim.id, decision: claim.decision, refund: claim.amount });
    },
    "/v1/transfers": (body, actor) => {
      const input = requestTransferInput(body);
      requireOrigin(actor, fleet.getDevice(input.deviceId).ownerId);
      const transfer = transfers.open(input);
      return action(transfer.deviceId, transfer, {
        transferId: transfer.id, from: transfer.fromStation, to: transfer.destination, status: transfer.status,
      });
    },
    "/v1/handover": (body, actor) => {
      const input = handoverInput(body);
      requireStation(actor, transfers.get(input.id).fromStation);
      const transfer = transfers.handover(input);
      return action(transfer.deviceId, transfer, { transferId: transfer.id, status: transfer.status, at: transfer.handedAt });
    },
    "/v1/receive-transfer": (body, actor) => {
      const input = receiveTransferInput(body);
      requireStation(actor, transfers.get(input.id).destination);
      const result = transfers.receive(input);
      return action(result.transfer.deviceId, result, {
        transferId: result.transfer.id, status: result.transfer.status, slot: result.slot.number, available: result.slot.state,
      });
    },
    "/v1/cancel-transfer": (body, actor) => {
      const input = cancelTransferInput(body);
      requireOrigin(actor, transfers.get(input.id).ownerId);
      const transfer = transfers.cancel(input);
      return action(transfer.deviceId, transfer, { transferId: transfer.id, status: transfer.status });
    },
  };

  function readableRental(actor: Principal, rentalId: string) {
    const rental = rentals.get(rentalId);
    switch (actor.scope) {
      case "customer":
        requireCustomer(actor, rental.customerId);
        break;
      case "origin":
        requireOrigin(actor, rental.originId);
        break;
      default:
        requireScope(actor, "network");
    }
    return rental;
  }

  const reads: Record<string, Read> = {
    "/v1/inventory": (query, actor) => {
      requireScope(actor, "station", "network");
      const station = needId(query, "stationId");
      if (actor.scope === "station") {
        requireStation(actor, station);
      }
      return fleet.inventory(station);
    },
    "/v1/estimate": (query, actor) => {
      requireScope(actor, "customer", "station", "origin", "network");
      return rentals.estimate(needId(query, "stationId"), queryTime(query),
        queryInteger(query, "durationMinutes", 0, 30 * 24 * 60, 60));
    },
    "/v1/rental": (query, actor) => {
      const key = needId(query, "rentalId");
      const rental = readableRental(actor, key);
      const receipt = rentals.findReturn(key);
      return {
        rental,
        receipt,
        billing: receipt ? billing.customerStatement(key) : null,
        claims: receipt ? claims.forRental(key) : [],
      };
    },
    "/v1/return-options": (query, actor) => {
      const key = needId(query, "rentalId");
      readableRental(actor, key);
      return rentals.returnOptions(key, queryTime(query));
    },
    "/v1/overdue": (query, actor) => {
      const operatorId = needId(query, "operatorId");
      requireOrigin(actor, operatorId);
      return rentals.listOpen(operatorId, queryTime(query), queryInteger(query, "days", 1, 30, 3));
    },
    "/v1/claim-worklist": (query, actor) => {
      requireScope(actor, "origin");
      return claims.worklist(actor.id, afterId(query), pageLimit(query));
    },
    "/v1/transfer-inbox": (query, actor) => {
      requireScope(actor, "station");
      return transfers.stationInbox(actor.id, afterId(query), pageLimit(query));
    },
    "/v1/clearing": (query, actor) => {
      requireScope(actor, "finance");
      return clearing.report(needId(query, "originId"), needId(query, "hostId"), queryTime(query, "periodStart"));
    },
    "/v1/dispute": (query, actor) => {
      const view = disputes.getDispute(needId(query, "id"));
      if (actor.scope === "finance") {
        return view;
      }
      if (actor.scope === "origin" && (actor.id === view.originId || actor.id === view.hostId)) {
        return view;
      }
      if (actor.scope === "origin") {
        missing("费用争议");
      }
      forbidden("该角色没有费用争议读取权限");
    },
    "/v1/dispute-detail": (query, actor) => reads["/v1/dispute"](query, actor),
    "/v1/disputes": (query, actor) => {
      const limit = pageLimit(query);
      const after = afterId(query);
      const rentalId = optionalId(query.get("rentalId") ?? query.get("accrualId") ?? undefined, "接收明细");
      const originId = optionalId(query.get("originId") ?? undefined, "出借方");
      const hostId = optionalId(query.get("hostId") ?? undefined, "接收方");
      const status = query.get("status") ?? undefined;
      if (actor.scope === "finance") {
        return disputes.listDisputes({ rentalId, originId, hostId, status, after, limit });
      }
      if (actor.scope === "origin") {
        return disputes.listDisputes({ rentalId, originId, hostId, status, after, limit, partyOperatorId: actor.id });
      }
      forbidden("该角色没有费用争议读取权限");
    },
    "/v1/dispute-worklist": (query, actor) => {
      requireScope(actor, "origin");
      return disputes.worklist(actor.id, afterId(query), pageLimit(query));
    },
    "/v1/correction": (query, actor) => {
      const view = disputes.getCorrection(needId(query, "id"));
      if (actor.scope === "finance") {
        return view;
      }
      if (actor.scope === "origin" && (actor.id === view.originId || actor.id === view.hostId)) {
        return view;
      }
      if (actor.scope === "origin") {
        missing("修正行");
      }
      forbidden("该角色没有修正行读取权限");
    },
    "/v1/correction-detail": (query, actor) => reads["/v1/correction"](query, actor),
    "/v1/corrections": (query, actor) => {
      const limit = pageLimit(query);
      const after = afterId(query);
      const rentalId = optionalId(query.get("rentalId") ?? query.get("accrualId") ?? undefined, "接收明细");
      const originId = optionalId(query.get("originId") ?? undefined, "出借方");
      const hostId = optionalId(query.get("hostId") ?? undefined, "接收方");
      const periodRaw = query.get("periodStart");
      const periodStart = periodRaw === null ? undefined : queryTime(query, "periodStart");
      if (actor.scope === "finance") {
        return disputes.listCorrections({ rentalId, originId, hostId, periodStart, after, limit });
      }
      if (actor.scope === "origin") {
        return disputes.listCorrections({ rentalId, originId, hostId, periodStart, after, limit, partyOperatorId: actor.id });
      }
      forbidden("该角色没有修正行读取权限");
    },
    "/v1/statement": (query, actor) => {
      requireScope(actor, "finance", "origin");
      const statement = clearing.getStatement(needId(query, "id"));
      if (actor.scope === "origin" && actor.id !== statement.originId && actor.id !== statement.hostId) {
        missing("清算单");
      }
      return {
        ...statement,
        verification: reconciliation.checkStatement(statement),
        corrections: disputes.correctionsForStatement(statement.id),
      };
    },
    "/v1/operation-day": (query, actor) => {
      requireScope(actor, "origin");
      return reports.day(actor.id, queryTime(query, "periodStart"));
    },
    "/v1/audit": (_query, actor) => {
      requireScope(actor, "finance", "network");
      return reconciliation.audit();
    },
    "/v1/activity": (query, actor) => {
      requireScope(actor, "network");
      return store.trace(needId(query, "subject"), queryInteger(query, "after", 0, MAX_EPOCH, 0), pageLimit(query));
    },
  };

  async function dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      let url: URL;
      try {
        url = new URL(req.url ?? "/", "http://localhost");
      } catch {
        throw new ServiceError(400, "bad_target", "请求地址无效");
      }
      const path = url.pathname;
      if (path === "/health" && req.method === "GET") {
        send(res, 200, { alive: true });
        return;
      }
      const actor = authenticate(req.headers.authorization);
      const read = Object.hasOwn(reads, path) ? reads[path] : undefined;
      const change = Object.hasOwn(changes, path) ? changes[path] : undefined;
      if (req.method === "GET" && read) {
        send(res, 200, { data: store.read(() => read(url.searchParams, actor)) });
      } else if (req.method === "POST" && change) {
        const key = id(req.headers["idempotency-key"], "请求标记");
        const body = await jsonBody(req);
        const result = store.write(principalKey(actor), path, key, body, clock(), () => change(body, actor));
        send(res, result.replayed ? 200 : 201, { data: result.value, replayed: result.replayed });
      } else if (read || change) {
        res.setHeader("Allow", read && change ? "GET, POST" : read ? "GET" : "POST");
        throw new ServiceError(405, "method_not_allowed", "接口不支持该请求方法");
      } else {
        missing("服务接口");
      }
    } catch (error) {
      if (!res.destroyed) {
        sendError(res, error);
      }
    }
  }

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 6_000 }, (req, res) => {
    void dispatch(req, res);
  });
  server.on("close", () => store.close());
  return server;
}

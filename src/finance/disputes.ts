import type { DatabaseSync } from "node:sqlite";
import { conflict, forbidden, missing } from "../shared/errors.js";
import { clearingDay, epoch, fields, id, integer, safeAdd, text } from "../shared/values.js";
import type { Currency } from "../shared/values.js";

export type Party = "origin" | "host";
export type DisputeStatus = "open" | "agreed" | "confirmed" | "withdrawn";
export type CorrectionDirection = "reduce" | "increase" | "none";

export interface DisputeActor {
  scope: string;
  id: string;
}

export interface OpinionInput {
  disputeId: string;
  proposedFee: number;
  versionRef: string | null;
  note: string;
  at: number;
}

export interface WithdrawOpinionInput {
  disputeId: string;
  at: number;
  note: string | null;
}

export interface OpenDisputeInput {
  id: string;
  rentalId: string;
  at: number;
  reason: string;
  versionRef: string | null;
  proposedFee: number | null;
  note: string | null;
}

export interface CancelDisputeInput {
  id: string;
  at: number;
  note: string | null;
}

export interface ConfirmDisputeInput {
  id: string;
  correctionId: string | null;
  at: number;
  note: string | null;
}

function pick(body: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    if (body[key] !== undefined) {
      return body[key];
    }
  }
  return undefined;
}

function optionalText(value: unknown, label: string, max = 160): string | null {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  return text(value, label, max);
}

function optionalInteger(value: unknown, label: string, low: number, high: number): number | null {
  if (value === undefined || value === null) {
    return null;
  }
  return integer(value, label, low, high);
}

const OPEN_KEYS = [
  "id", "disputeId", "rentalId", "accrualId", "lineId", "receivedId",
  "at", "openedAt", "time", "reason", "description", "detail",
  "versionRef", "version", "feeVersion", "agreementId",
  "proposedFee", "proposedAmount", "amount", "fee",
  "note", "opinionNote",
] as const;

export function openDisputeInput(value: unknown): OpenDisputeInput {
  const body = fields(value, OPEN_KEYS);
  return {
    id: id(pick(body, ["id", "disputeId"]), "费用争议单"),
    rentalId: id(pick(body, ["rentalId", "accrualId", "lineId", "receivedId"]), "接收明细"),
    at: epoch(pick(body, ["at", "openedAt", "time"]), "发起时间"),
    reason: text(pick(body, ["reason", "description", "detail"]), "争议理由", 800),
    versionRef: optionalText(pick(body, ["versionRef", "version", "feeVersion", "agreementId"]), "接收费版本", 160),
    proposedFee: optionalInteger(pick(body, ["proposedFee", "proposedAmount", "amount", "fee"]), "核对金额", 0, 100_000_000),
    note: optionalText(pick(body, ["note", "opinionNote"]), "核对说明", 800),
  };
}

const OPINION_KEYS = [
  "disputeId", "id", "proposedFee", "proposedAmount", "amount", "fee", "agreedFee",
  "versionRef", "version", "feeVersion", "agreementId", "versionId",
  "note", "comment", "resolution", "description", "at", "time", "submittedAt",
] as const;

export function opinionInput(value: unknown): OpinionInput {
  const body = fields(value, OPINION_KEYS);
  const note = optionalText(pick(body, ["note", "comment", "resolution", "description"]), "核对说明", 800);
  return {
    disputeId: id(pick(body, ["disputeId", "id"]), "费用争议单"),
    proposedFee: integer(pick(body, ["proposedFee", "proposedAmount", "amount", "fee", "agreedFee"]), "核对金额", 0, 100_000_000),
    versionRef: optionalText(pick(body, ["versionRef", "version", "feeVersion", "agreementId", "versionId"]), "接收费版本", 160),
    note: note ?? "两方核对的接收费用金额",
    at: epoch(pick(body, ["at", "time", "submittedAt"]), "核对时间"),
  };
}

const WITHDRAW_KEYS = ["disputeId", "id", "at", "time", "note", "reason"] as const;

export function withdrawOpinionInput(value: unknown): WithdrawOpinionInput {
  const body = fields(value, WITHDRAW_KEYS);
  return {
    disputeId: id(pick(body, ["disputeId", "id"]), "费用争议单"),
    at: epoch(pick(body, ["at", "time"]), "撤回时间"),
    note: optionalText(pick(body, ["note", "reason"]), "撤回说明", 800),
  };
}

const CANCEL_KEYS = ["id", "disputeId", "at", "time", "note", "reason"] as const;

export function cancelDisputeInput(value: unknown): CancelDisputeInput {
  const body = fields(value, CANCEL_KEYS);
  return {
    id: id(pick(body, ["id", "disputeId"]), "费用争议单"),
    at: epoch(pick(body, ["at", "time"]), "撤回时间"),
    note: optionalText(pick(body, ["note", "reason"]), "撤回原因", 800),
  };
}

const CONFIRM_KEYS = [
  "id", "disputeId", "correctionId", "correctionNo", "adjustmentId", "newCorrectionId",
  "at", "time", "note", "resolution",
] as const;

export function confirmDisputeInput(value: unknown): ConfirmDisputeInput {
  const body = fields(value, CONFIRM_KEYS);
  return {
    id: id(pick(body, ["id", "disputeId"]), "费用争议单"),
    correctionId: optionalText(pick(body, ["correctionId", "correctionNo", "adjustmentId", "newCorrectionId"]), "修正行编号", 64),
    at: epoch(pick(body, ["at", "time"]), "确认时间"),
    note: optionalText(pick(body, ["note", "resolution"]), "修正说明", 800),
  };
}

export interface OpinionView {
  party: Party;
  operatorId: string;
  proposedFee: number;
  amount: number;
  versionRef: string | null;
  note: string;
  submittedAt: number;
  updatedAt: number;
  withdrawnAt: number | null;
  withdrawNote: string | null;
  active: boolean;
}

export interface OriginalLineView {
  rentalId: string;
  returnId: string;
  originId: string;
  hostId: string;
  earnedAt: number;
  sourceFee: number;
  sourceCurrency: Currency;
  currency: Currency;
  fee: number | null;
  statementId: string | null;
  statementTotal: number | null;
  acknowledgedAt: number | null;
  periodStart: number | null;
}

export interface CorrectionView {
  id: string;
  correctionId: string;
  disputeId: string;
  rentalId: string;
  accrualId: string;
  returnId: string;
  sourceStatementId: string | null;
  originId: string;
  hostId: string;
  currency: Currency;
  round: number;
  baseFee: number;
  agreedFee: number;
  delta: number;
  difference: number;
  direction: CorrectionDirection;
  note: string | null;
  issuedAt: number;
  at: number;
  periodStart: number;
}

export interface DisputeView {
  id: string;
  disputeId: string;
  rentalId: string;
  accrualId: string;
  returnId: string;
  originId: string;
  hostId: string;
  currency: Currency;
  originalFee: number;
  baseFee: number;
  round: number;
  reason: string;
  versionRef: string | null;
  openedBy: string;
  openedAt: number;
  status: DisputeStatus;
  agreedAmount: number | null;
  agreedAt: number | null;
  confirmedAt: number | null;
  correctionId: string | null;
  closedAt: number | null;
  agreed: boolean;
  confirmed: boolean;
  opinions: OpinionView[];
  correction: CorrectionView | null;
  original: OriginalLineView;
}

export interface CorrectionDetailView extends CorrectionView {
  dispute: DisputeView;
  original: OriginalLineView;
}

export interface DisputeListQuery {
  rentalId?: string;
  originId?: string;
  hostId?: string;
  status?: string;
  partyOperatorId?: string;
  after?: string;
  limit: number;
}

export interface CorrectionListQuery {
  rentalId?: string;
  originId?: string;
  hostId?: string;
  periodStart?: number;
  partyOperatorId?: string;
  after?: string;
  limit: number;
}

const ORIGINAL_FIELDS = `SELECT a.rental_id AS rentalId,a.return_id AS returnId,a.origin_id AS originId,
  a.host_id AS hostId,a.earned_at AS earnedAt,a.source_fee AS sourceFee,
  a.source_currency AS sourceCurrency,a.currency AS currency,a.fee AS fee,
  a.statement_id AS statementId,s.total AS statementTotal,s.ack_at AS acknowledgedAt,
  s.period_start AS periodStart
  FROM accruals a LEFT JOIN statements s ON s.id=a.statement_id WHERE a.rental_id=?`;

function numberOrNull(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

export class DisputeDesk {
  constructor(private readonly db: DatabaseSync) {}

  private originalLine(rentalId: string): OriginalLineView {
    const row = this.db.prepare(ORIGINAL_FIELDS).get(rentalId) as Record<string, unknown> | undefined;
    if (!row) {
      missing("接收明细");
    }
    return {
      rentalId: String(row.rentalId),
      returnId: String(row.returnId),
      originId: String(row.originId),
      hostId: String(row.hostId),
      earnedAt: Number(row.earnedAt),
      sourceFee: Number(row.sourceFee),
      sourceCurrency: String(row.sourceCurrency) as Currency,
      currency: String(row.currency) as Currency,
      fee: numberOrNull(row.fee),
      statementId: row.statementId === null ? null : String(row.statementId),
      statementTotal: numberOrNull(row.statementTotal),
      acknowledgedAt: numberOrNull(row.acknowledgedAt),
      periodStart: numberOrNull(row.periodStart),
    };
  }

  private opinionViews(disputeId: string): OpinionView[] {
    const rows = this.db.prepare(`SELECT party,operator_id AS operatorId,proposed_fee AS proposedFee,
        version_ref AS versionRef,note,submitted_at AS submittedAt,updated_at AS updatedAt,
        withdrawn_at AS withdrawnAt,withdraw_note AS withdrawNote
      FROM fee_dispute_opinions WHERE dispute_id=? ORDER BY party`).all(disputeId) as Record<string, unknown>[];
    return rows.map(row => {
      const withdrawnAt = numberOrNull(row.withdrawnAt);
      const proposedFee = Number(row.proposedFee);
      return {
        party: String(row.party) as Party,
        operatorId: String(row.operatorId),
        proposedFee,
        amount: proposedFee,
        versionRef: row.versionRef === null ? null : String(row.versionRef),
        note: String(row.note),
        submittedAt: Number(row.submittedAt),
        updatedAt: Number(row.updatedAt),
        withdrawnAt,
        withdrawNote: row.withdrawNote === null ? null : String(row.withdrawNote),
        active: withdrawnAt === null,
      };
    });
  }

  private correctionView(row: Record<string, unknown>): CorrectionView {
    const delta = Number(row.delta);
    const issuedAt = Number(row.issued_at);
    return {
      id: String(row.id),
      correctionId: String(row.id),
      disputeId: String(row.dispute_id),
      rentalId: String(row.accrual_id),
      accrualId: String(row.accrual_id),
      returnId: String(row.return_id),
      sourceStatementId: row.source_statement_id === null ? null : String(row.source_statement_id),
      originId: String(row.origin_id),
      hostId: String(row.host_id),
      currency: String(row.currency) as Currency,
      round: Number(row.round),
      baseFee: Number(row.base_fee),
      agreedFee: Number(row.agreed_fee),
      delta,
      difference: delta,
      direction: String(row.direction) as CorrectionDirection,
      note: row.note === null ? null : String(row.note),
      issuedAt,
      at: issuedAt,
      periodStart: Number(row.period_start),
    };
  }

  private correctionByDispute(disputeId: string): CorrectionView | null {
    const row = this.db.prepare("SELECT * FROM fee_corrections WHERE dispute_id=?").get(disputeId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.correctionView(row) : null;
  }

  private mapDispute(row: Record<string, unknown>): DisputeView {
    const id = String(row.id);
    const agreedAmount = numberOrNull(row.agreed_amount);
    const status = String(row.status) as DisputeStatus;
    return {
      id,
      disputeId: id,
      rentalId: String(row.accrual_id),
      accrualId: String(row.accrual_id),
      returnId: String(row.return_id),
      originId: String(row.origin_id),
      hostId: String(row.host_id),
      currency: String(row.currency) as Currency,
      originalFee: Number(row.original_fee),
      baseFee: Number(row.base_fee),
      round: Number(row.round),
      reason: String(row.reason),
      versionRef: row.version_ref === null ? null : String(row.version_ref),
      openedBy: String(row.opened_by),
      openedAt: Number(row.opened_at),
      status,
      agreedAmount,
      agreedAt: numberOrNull(row.agreed_at),
      confirmedAt: numberOrNull(row.confirmed_at),
      correctionId: row.correction_id === null ? null : String(row.correction_id),
      closedAt: numberOrNull(row.closed_at),
      agreed: status === "agreed",
      confirmed: status === "confirmed",
      opinions: this.opinionViews(id),
      correction: this.correctionByDispute(id),
      original: this.originalLine(String(row.accrual_id)),
    };
  }

  getDispute(id: string): DisputeView {
    const row = this.db.prepare("SELECT * FROM fee_disputes WHERE id=?").get(id) as Record<string, unknown> | undefined;
    if (!row) {
      missing("费用争议");
    }
    return this.mapDispute(row);
  }

  /** 该行截至目前已经议定并入账的金额：原口径加历次确认差额。 */
  private effectiveBaseFee(rentalId: string, originalFee: number): number {
    const row = this.db.prepare("SELECT COALESCE(SUM(delta),0) AS total FROM fee_corrections WHERE accrual_id=?")
      .get(rentalId) as Record<string, unknown>;
    return safeAdd(originalFee, Number(row.total));
  }

  private nextRound(rentalId: string): number {
    const row = this.db.prepare("SELECT COALESCE(MAX(round),0)+1 AS next FROM fee_disputes WHERE accrual_id=?")
      .get(rentalId) as Record<string, unknown>;
    return Number(row.next);
  }

  /** 发起争议；运营方只能为自己参与的接收明细发起，财务可代两方发起。 */
  open(input: OpenDisputeInput, actor: DisputeActor): DisputeView {
    const original = this.originalLine(input.rentalId);
    if (original.fee === null) {
      conflict("dispute_fee_pending", "该接收明细尚未完成折算，暂不能发起金额争议");
    }
    let openerParty: Party | null = null;
    if (actor.scope === "finance") {
      // 财务发起的争议不预置任一方意见，由两方分别核对。
    } else if (actor.scope === "origin") {
      if (actor.id === original.originId) {
        openerParty = "origin";
      } else if (actor.id === original.hostId) {
        openerParty = "host";
      } else {
        forbidden("该接收明细属于另外两家运营方");
      }
    } else {
      forbidden("该角色没有费用争议发起权限");
    }
    if (this.db.prepare("SELECT 1 FROM fee_disputes WHERE id=?").get(input.id)) {
      conflict("dispute_exists", "费用争议编号已使用");
    }
    const active = this.db.prepare(`SELECT id FROM fee_disputes
      WHERE accrual_id=? AND status IN ('open','agreed')`).get(input.rentalId) as Record<string, unknown> | undefined;
    if (active) {
      conflict("dispute_already_open", "该接收明细已有核对中或待确认的争议，不能重复发起", {
        disputeId: String(active.id),
      });
    }
    const baseFee = this.effectiveBaseFee(input.rentalId, original.fee);
    const round = this.nextRound(input.rentalId);
    const openedBy = actor.scope === "finance" ? "finance" : actor.id;
    this.db.prepare(`INSERT INTO fee_disputes(id,accrual_id,return_id,origin_id,host_id,currency,
        original_fee,base_fee,round,reason,version_ref,opened_by,opened_at,status)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'open')`).run(
      input.id, input.rentalId, original.returnId, original.originId, original.hostId, original.currency,
      original.fee, baseFee, round, input.reason, input.versionRef, openedBy, input.at,
    );
    if (openerParty && input.proposedFee !== null) {
      const operatorId = openerParty === "origin" ? original.originId : original.hostId;
      this.db.prepare(`INSERT INTO fee_dispute_opinions(dispute_id,party,operator_id,proposed_fee,
          version_ref,note,submitted_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`).run(
        input.id, openerParty, operatorId, input.proposedFee, input.versionRef,
        input.note ?? "发起争议时一并提交的核对意见", input.at, input.at,
      );
      this.settleAgreement(input.id, input.at);
    }
    return this.getDispute(input.id);
  }

  /** 提交本方核对意见；已有有效意见时即为改正（未议定前可反复改正）。 */
  submitOpinion(input: OpinionInput, party: Party, operatorId: string): DisputeView {
    const dispute = this.getDispute(input.disputeId);
    if (dispute.status !== "open") {
      conflict("opinion_locked", dispute.status === "agreed"
        ? "两方已经达成一致，核对意见锁定，只能由财务确认开出修正"
        : "争议已经结束，不能再提交或改正意见", { status: dispute.status });
    }
    if (input.at < dispute.openedAt) {
      conflict("opinion_time", "核对时间早于争议发起时间");
    }
    const existing = this.db.prepare("SELECT * FROM fee_dispute_opinions WHERE dispute_id=? AND party=?")
      .get(dispute.id, party) as Record<string, unknown> | undefined;
    if (!existing) {
      this.db.prepare(`INSERT INTO fee_dispute_opinions(dispute_id,party,operator_id,proposed_fee,
          version_ref,note,submitted_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`).run(
        dispute.id, party, operatorId, input.proposedFee, input.versionRef, input.note, input.at, input.at,
      );
    } else {
      if (input.at < Number(existing.updatedAt)) {
        conflict("opinion_time", "改正意见的办理时间早于上一次核对");
      }
      this.db.prepare(`UPDATE fee_dispute_opinions SET operator_id=?,proposed_fee=?,version_ref=?,
          note=?,updated_at=?,withdrawn_at=NULL,withdraw_note=NULL
        WHERE dispute_id=? AND party=?`).run(
        operatorId, input.proposedFee, input.versionRef, input.note, input.at, dispute.id, party,
      );
    }
    this.settleAgreement(dispute.id, input.at);
    return this.getDispute(dispute.id);
  }

  /** 撤回本方尚未议定的有效意见；撤回后可重新提交。 */
  withdrawOpinion(input: WithdrawOpinionInput, party: Party): DisputeView {
    const dispute = this.getDispute(input.disputeId);
    if (dispute.status !== "open") {
      conflict("opinion_locked", "争议已经议定或结束，不能撤回核对意见", { status: dispute.status });
    }
    const opinion = this.db.prepare("SELECT * FROM fee_dispute_opinions WHERE dispute_id=? AND party=?")
      .get(dispute.id, party) as Record<string, unknown> | undefined;
    if (!opinion || opinion.withdrawn_at !== null) {
      conflict("opinion_not_active", "本方没有可撤回的有效核对意见");
    }
    if (input.at < Number(opinion.updated_at)) {
      conflict("opinion_time", "撤回时间早于意见最后改正时间");
    }
    this.db.prepare("UPDATE fee_dispute_opinions SET withdrawn_at=?,withdraw_note=? WHERE dispute_id=? AND party=?")
      .run(input.at, input.note, dispute.id, party);
    return this.getDispute(dispute.id);
  }

  /** 撤回整张争议单；仅在两方尚未达成一致时允许。 */
  cancelDispute(input: CancelDisputeInput): DisputeView {
    const dispute = this.getDispute(input.id);
    if (dispute.status === "withdrawn") {
      conflict("dispute_withdrawn", "争议单已经撤回");
    }
    if (dispute.status === "confirmed") {
      conflict("dispute_confirmed", "争议已确认并开出修正，不能撤回");
    }
    if (dispute.status === "agreed") {
      conflict("dispute_agreed_locked", "两方已达成一致，须由财务确认开出修正，不能撤回争议");
    }
    if (input.at < dispute.openedAt) {
      conflict("dispute_time", "撤回时间早于争议发起时间");
    }
    this.db.prepare("UPDATE fee_disputes SET status='withdrawn',closed_at=? WHERE id=? AND status='open'")
      .run(input.at, dispute.id);
    return this.getDispute(dispute.id);
  }

  /** 财务确认两方一致结论并开出修正行；每张争议只允许确认一次。 */
  confirmCorrection(input: ConfirmDisputeInput): DisputeView {
    const dispute = this.getDispute(input.id);
    if (dispute.status === "confirmed") {
      conflict("dispute_confirmed", "两方一致结论已经确认，修正行只允许开出一次", {
        disputeId: dispute.id,
        correctionId: dispute.correctionId,
      });
    }
    if (dispute.status === "withdrawn") {
      conflict("dispute_withdrawn", "争议已撤回，不能确认开出修正");
    }
    if (dispute.status !== "agreed" || dispute.agreedAmount === null || dispute.agreedAt === null) {
      conflict("dispute_not_agreed", "两方核对意见尚未一致，不能开出修正", { status: dispute.status });
    }
    if (input.at < dispute.agreedAt) {
      conflict("confirm_time", "确认时间早于两方达成一致的时间");
    }
    const active = dispute.opinions.filter(opinion => opinion.active);
    if (active.length !== 2 || active.some(opinion => opinion.proposedFee !== dispute.agreedAmount)) {
      conflict("dispute_agreement_broken", "一致结论与两方当前有效意见不符");
    }
    const correctionId = input.correctionId ?? `correction-${dispute.id}`;
    if (this.db.prepare("SELECT 1 FROM fee_corrections WHERE id=?").get(correctionId)) {
      conflict("correction_exists", "修正行编号已使用");
    }
    const delta = safeAdd(dispute.agreedAmount - dispute.baseFee, 0);
    const direction: CorrectionDirection = delta < 0 ? "reduce" : delta > 0 ? "increase" : "none";
    const periodStart = clearingDay(input.at);
    this.db.prepare(`INSERT INTO fee_corrections(id,dispute_id,accrual_id,return_id,source_statement_id,
        origin_id,host_id,currency,round,base_fee,agreed_fee,delta,direction,note,issued_at,period_start)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      correctionId, dispute.id, dispute.rentalId, dispute.returnId, dispute.original.statementId,
      dispute.originId, dispute.hostId, dispute.currency, dispute.round, dispute.baseFee,
      dispute.agreedAmount, delta, direction, input.note, input.at, periodStart,
    );
    const result = this.db.prepare("UPDATE fee_disputes SET status='confirmed',confirmed_at=?,correction_id=? WHERE id=? AND status='agreed'")
      .run(input.at, correctionId, dispute.id);
    if (result.changes !== 1) {
      throw new Error("争议确认状态更新失败");
    }
    return this.getDispute(dispute.id);
  }

  /** 两方意见金额一致时把争议推进到 agreed；意见锁定由调用前的状态检查保证。 */
  private settleAgreement(disputeId: string, at: number): void {
    const rows = this.db.prepare("SELECT party,proposed_fee AS proposedFee,withdrawn_at AS withdrawnAt FROM fee_dispute_opinions WHERE dispute_id=?")
      .all(disputeId) as Record<string, unknown>[];
    const active = rows.filter(row => row.withdrawnAt === null);
    if (active.length === 2 && Number(active[0].proposedFee) === Number(active[1].proposedFee)) {
      const amount = Number(active[0].proposedFee);
      this.db.prepare("UPDATE fee_disputes SET status='agreed',agreed_amount=?,agreed_at=? WHERE id=? AND status='open'")
        .run(amount, at, disputeId);
    }
  }

  worklist(operatorId: string, after: string | undefined, limit: number): { results: DisputeView[]; next: string | null } {
    const rows = this.db.prepare(`SELECT id FROM fee_disputes
      WHERE (origin_id=? OR host_id=?) AND status IN ('open','agreed') AND id>?
      ORDER BY id LIMIT ?`).all(operatorId, operatorId, after ?? "", limit + 1) as Record<string, unknown>[];
    const picked = rows.slice(0, limit).map(row => this.getDispute(String(row.id)));
    return { results: picked, next: rows.length > limit ? String(rows[limit - 1].id) : null };
  }

  listDisputes(query: DisputeListQuery): { results: DisputeView[]; next: string | null } {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (query.partyOperatorId) {
      where.push("(origin_id=? OR host_id=?)");
      params.push(query.partyOperatorId, query.partyOperatorId);
    }
    if (query.rentalId) {
      where.push("accrual_id=?");
      params.push(query.rentalId);
    }
    if (query.originId) {
      where.push("origin_id=?");
      params.push(query.originId);
    }
    if (query.hostId) {
      where.push("host_id=?");
      params.push(query.hostId);
    }
    if (query.status) {
      if (!["open", "agreed", "confirmed", "withdrawn"].includes(query.status)) {
        conflict("invalid_dispute_status", "争议状态无效");
      }
      where.push("status=?");
      params.push(query.status);
    }
    where.push("id>?");
    params.push(query.after ?? "");
    const rows = this.db.prepare(`SELECT id FROM fee_disputes${where.length ? ` WHERE ${where.join(" AND ")}` : ""}
      ORDER BY id LIMIT ?`).all(...params, query.limit + 1) as Record<string, unknown>[];
    const picked = rows.slice(0, query.limit).map(row => this.getDispute(String(row.id)));
    return { results: picked, next: rows.length > query.limit ? String(rows[query.limit - 1].id) : null };
  }

  listCorrections(query: CorrectionListQuery): { results: CorrectionView[]; next: string | null } {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (query.partyOperatorId) {
      where.push("(origin_id=? OR host_id=?)");
      params.push(query.partyOperatorId, query.partyOperatorId);
    }
    if (query.rentalId) {
      where.push("accrual_id=?");
      params.push(query.rentalId);
    }
    if (query.originId) {
      where.push("origin_id=?");
      params.push(query.originId);
    }
    if (query.hostId) {
      where.push("host_id=?");
      params.push(query.hostId);
    }
    if (query.periodStart !== undefined) {
      where.push("period_start=?");
      params.push(query.periodStart);
    }
    where.push("id>?");
    params.push(query.after ?? "");
    const rows = this.db.prepare(`SELECT * FROM fee_corrections${where.length ? ` WHERE ${where.join(" AND ")}` : ""}
      ORDER BY issued_at,id LIMIT ?`).all(...params, query.limit + 1) as Record<string, unknown>[];
    const picked = rows.slice(0, query.limit).map(row => this.correctionView(row));
    return { results: picked, next: rows.length > query.limit ? String(rows[query.limit - 1].id) : null };
  }

  getCorrection(id: string): CorrectionDetailView {
    const row = this.db.prepare("SELECT * FROM fee_corrections WHERE id=?").get(id) as Record<string, unknown> | undefined;
    if (!row) {
      missing("修正行");
    }
    const correction = this.correctionView(row);
    return {
      ...correction,
      dispute: this.getDispute(correction.disputeId),
      original: this.originalLine(correction.rentalId),
    };
  }

  /** 运营日报在更正发生账期读取的独立差额行。 */
  correctionsForDay(operatorId: string, periodStart: number): CorrectionView[] {
    const rows = this.db.prepare(`SELECT * FROM fee_corrections
      WHERE period_start=? AND (origin_id=? OR host_id=?) ORDER BY issued_at,id`)
      .all(periodStart, operatorId, operatorId) as Record<string, unknown>[];
    return rows.map(row => this.correctionView(row));
  }

  correctionTotals(corrections: CorrectionView[]): Array<{ currency: Currency; count: number; delta: number }> {
    const groups = new Map<Currency, { currency: Currency; count: number; delta: number }>();
    for (const correction of corrections) {
      const group = groups.get(correction.currency) ?? { currency: correction.currency, count: 0, delta: 0 };
      group.count += 1;
      group.delta = safeAdd(group.delta, correction.delta);
      groups.set(correction.currency, group);
    }
    return [...groups.values()].sort((left, right) => left.currency.localeCompare(right.currency));
  }

  correctionsForStatement(statementId: string): CorrectionView[] {
    const rows = this.db.prepare("SELECT * FROM fee_corrections WHERE source_statement_id=? ORDER BY issued_at,id")
      .all(statementId) as Record<string, unknown>[];
    return rows.map(row => this.correctionView(row));
  }

  counts(): { disputes: number; openDisputes: number; agreedDisputes: number; corrections: number } {
    const total = Number((this.db.prepare("SELECT COUNT(*) AS total FROM fee_disputes").get() as Record<string, unknown>).total);
    const open = Number((this.db.prepare("SELECT COUNT(*) AS total FROM fee_disputes WHERE status='open'").get() as Record<string, unknown>).total);
    const agreed = Number((this.db.prepare("SELECT COUNT(*) AS total FROM fee_disputes WHERE status='agreed'").get() as Record<string, unknown>).total);
    const corrections = Number((this.db.prepare("SELECT COUNT(*) AS total FROM fee_corrections").get() as Record<string, unknown>).total);
    return { disputes: total, openDisputes: open, agreedDisputes: agreed, corrections };
  }
}

/** 校验操作人是争议两方之一，返回其所属方；否则抛出 403。 */
export function requirePartyActor(actor: DisputeActor, dispute: Pick<DisputeView, "originId" | "hostId">): Party {
  if (actor.scope !== "origin") {
    forbidden("该角色没有费用争议核对权限");
  }
  if (actor.id === dispute.originId) {
    return "origin";
  }
  if (actor.id === dispute.hostId) {
    return "host";
  }
  forbidden("该费用争议由另外两家运营方核对");
}

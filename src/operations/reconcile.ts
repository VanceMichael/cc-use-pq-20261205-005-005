import type { DatabaseSync } from "node:sqlite";
import { ServiceError } from "../shared/errors.js";
import { safeAdd } from "../shared/values.js";
import type { Accrual, Statement } from "../finance/clearing.js";

interface Finding {
  category: string;
  subject: string;
  evidence: Record<string, unknown>;
}

type NamedCount = { operatorId: string; total: number };

export class Reconciliation {
  constructor(private readonly db: DatabaseSync) {}

  private deviceFindings(): Finding[] {
    const rows = this.db.prepare(`WITH custody AS (
        SELECT device_id,'柜机槽位' AS place FROM slots WHERE device_id IS NOT NULL
        UNION ALL
        SELECT r.device_id,'未结束借单' FROM rentals r LEFT JOIN returns t ON t.rental_id=r.id
          WHERE t.id IS NULL
        UNION ALL
        SELECT device_id,'运输中' FROM transfers WHERE status='transit'
      )
      SELECT d.id,count(c.device_id) AS count,group_concat(c.place) AS places
      FROM devices d LEFT JOIN custody c ON c.device_id=d.id
      GROUP BY d.id HAVING count(c.device_id)<>1 ORDER BY d.id`).all();
    const incorrect: Finding[] = rows.map(row => ({
      category: "custody_count",
      subject: String(row.id),
      evidence: { expected: 1, actual: row.count, places: row.places },
    }));
    const wronglyAvailable = this.db.prepare(`SELECT d.id,s.station_id AS stationId,s.number
      FROM slots s JOIN devices d ON s.device_id=d.id JOIN stations c ON c.id=s.station_id
      WHERE s.state='ready' AND (d.condition!='good' OR d.owner_id!=c.operator_id)
      ORDER BY d.id`).all();
    return incorrect.concat(wronglyAvailable.map(row => ({
      category: "custody_available",
      subject: String(row.id),
      evidence: { stationId: row.stationId, slot: row.number, expected: "quarantine" },
    })));
  }

  private refundFindings(): Finding[] {
    const rows = this.db.prepare(`SELECT i.rental_id AS rentalId,i.refunded,
        COALESCE(sum(r.amount),0) AS total
      FROM invoices i LEFT JOIN refunds r ON i.rental_id=r.rental_id
      GROUP BY i.rental_id HAVING i.refunded<>COALESCE(sum(r.amount),0)
      ORDER BY i.rental_id`).all();
    return rows.map(row => ({
      category: "refund_total",
      subject: String(row.rentalId),
      evidence: { booked: row.refunded, fromReceipts: row.total },
    }));
  }

  checkStatement(statement: Statement & { entries: Accrual[] }) {
    const issues: Finding[] = [];
    let computed = 0;
    for (const entry of statement.entries) {
      if (entry.statementId !== statement.id || entry.currency !== statement.currency ||
        entry.originId !== statement.originId || entry.hostId !== statement.hostId ||
        entry.earnedAt < statement.periodStart || entry.earnedAt >= statement.periodEnd || entry.fee === null) {
        issues.push({
          category: "statement_entry",
          subject: entry.rentalId,
          evidence: { returnId: entry.returnId, earnedAt: entry.earnedAt, fee: entry.fee },
        });
      } else {
        computed = safeAdd(computed, entry.fee);
      }
    }
    if (computed !== statement.total || statement.entries.length === 0) {
      issues.push({
        category: "statement_total",
        subject: statement.id,
        evidence: { sealed: statement.total, recomputed: computed, members: statement.entries.length },
      });
    }
    return { statementId: statement.id, computed, issues };
  }

  private clearingFindings(): Finding[] {
    const rows = this.db.prepare(`SELECT b.id,b.total,count(a.rental_id) AS members,
        COALESCE(sum(a.fee),0) AS recomputed,
        COALESCE(sum(CASE WHEN a.statement_id IS NOT NULL AND
          (a.origin_id<>b.origin_id OR a.host_id<>b.host_id OR a.currency<>b.currency
          OR a.earned_at<b.period_start OR a.earned_at>=b.period_end OR a.fee IS NULL) THEN 1 ELSE 0 END),0)
        AS invalidMembers
      FROM statements b LEFT JOIN accruals a ON b.id=a.statement_id
      GROUP BY b.id HAVING b.total<>COALESCE(sum(a.fee),0) OR count(a.rental_id)=0 OR invalidMembers>0
      ORDER BY b.id`).all();
    return rows.map(({ id, ...evidence }) => ({ category: "statement_totals", subject: String(id), evidence }));
  }

  counts() {
    const operators = this.db.prepare(`SELECT owner_id AS operatorId,count(*) AS total FROM devices
      GROUP BY owner_id ORDER BY owner_id`).all() as unknown as NamedCount[];
    const open = this.db.prepare("SELECT COUNT(*) AS total FROM rentals r LEFT JOIN returns t ON t.rental_id=r.id WHERE t.id IS NULL").get();
    const pending = this.db.prepare("SELECT COUNT(*) AS total FROM accruals WHERE fee IS NULL").get();
    const transit = this.db.prepare("SELECT COUNT(*) AS total FROM transfers WHERE status='transit'").get();
    const openDisputes = this.db.prepare("SELECT COUNT(*) AS total FROM fee_disputes WHERE status IN ('open','agreed')").get();
    const corrections = this.db.prepare("SELECT COUNT(*) AS total FROM fee_corrections").get();
    return {
      operators,
      openRentals: Number(open?.total),
      pendingRates: Number(pending?.total),
      transit: Number(transit?.total),
      openDisputes: Number(openDisputes?.total),
      corrections: Number(corrections?.total),
    };
  }

  private disputeFindings(): Finding[] {
    const findings: Finding[] = [];
    const badCorrections = this.db.prepare(`SELECT c.id,c.delta,c.agreed_fee AS agreedFee,c.base_fee AS baseFee,
        c.direction,c.dispute_id AS disputeId,d.status,d.correction_id AS disputeCorrection
      FROM fee_corrections c JOIN fee_disputes d ON d.id=c.dispute_id
      WHERE c.delta<>c.agreed_fee-c.base_fee
        OR (c.delta<0 AND c.direction<>'reduce')
        OR (c.delta>0 AND c.direction<>'increase')
        OR (c.delta=0 AND c.direction<>'none')
        OR d.status<>'confirmed' OR d.correction_id<>c.id`).all() as Record<string, unknown>[];
    for (const row of badCorrections) {
      findings.push({
        category: "correction_consistency",
        subject: String(row.id),
        evidence: { ...row },
      });
    }
    const orphanConfirmed = this.db.prepare(`SELECT d.id,d.correction_id AS correctionId
      FROM fee_disputes d LEFT JOIN fee_corrections c ON c.id=d.correction_id
      WHERE d.status='confirmed' AND c.id IS NULL`).all() as Record<string, unknown>[];
    for (const row of orphanConfirmed) {
      findings.push({
        category: "dispute_without_correction",
        subject: String(row.id),
        evidence: { correctionId: row.correctionId },
      });
    }
    const duplicateActive = this.db.prepare(`SELECT accrual_id AS rentalId,count(*) AS total
      FROM fee_disputes WHERE status IN ('open','agreed') GROUP BY accrual_id HAVING count(*)>1`).all() as
      Record<string, unknown>[];
    for (const row of duplicateActive) {
      findings.push({
        category: "dispute_double_pending",
        subject: String(row.rentalId),
        evidence: { active: Number(row.total) },
      });
    }
    const brokenLinks = this.db.prepare(`SELECT c.id FROM fee_corrections c
      LEFT JOIN accruals a ON a.rental_id=c.accrual_id
      WHERE a.rental_id IS NULL OR a.origin_id<>c.origin_id OR a.host_id<>c.host_id OR a.currency<>c.currency`).all();
    for (const row of brokenLinks) {
      findings.push({ category: "correction_link", subject: String((row as Record<string, unknown>).id), evidence: {} });
    }
    return findings;
  }

  audit() {
    const issues = [
      ...this.deviceFindings(),
      ...this.refundFindings(),
      ...this.clearingFindings(),
      ...this.disputeFindings(),
    ];
    return {
      ...this.counts(),
      valid: issues.length === 0,
      issues,
    };
  }

  requireCleanStatement(statement: Statement & { entries: Accrual[] }): void {
    const verification = this.checkStatement(statement);
    if (verification.issues.length) {
      throw new ServiceError(409, "statement_inconsistent", "清算单数据尚无法对平", {
        statementId: statement.id,
        issueCount: verification.issues.length,
      });
    }
  }
}

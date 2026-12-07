import assert from "node:assert/strict";
import { DAY, MINUTE } from "../src/shared/values.js";
import { addRate, closeDay, DAY_START, dock, END, harness, loan, register, START } from "./support.js";

async function accept() {
  const h = await harness();
  try {
    await register(h);
    const borrowed = await h.ok("/v1/borrow", "gd-main", loan(), "borrow-order");
    assert.equal(borrowed.tariff.id, "initial-tariff");
    const returned = await h.ok("/v1/return", "hk-main", dock(), "roaming-return");
    assert.equal(returned.invoice.charge.fee, 600);
    assert.equal(returned.accrual.fee, null);
    assert.equal(returned.slot.state, "quarantine");
    await h.reject("/v1/close-clearing", "finance", closeDay(), 409, "pending_rates", "daily-clearing");
    await h.restart();
    await addRate(h);
    await h.ok("/v1/convert-fee", "finance", { rentalId: "loan-1" });
    const issued = await h.ok("/v1/close-clearing", "finance", closeDay(), "daily-clearing");
    assert.equal(issued.total, 136);
    assert.equal(issued.entries[0].returnId, returned.receipt.id);
    await h.ok("/v1/ack-clearing", "beta", { id: issued.id, at: START + 2 * DAY });
    await h.ok("/v1/collection", "alpha", { rentalId: "loan-1", receipt: "collect-1", amount: 600, at: END + 100 });
    await h.ok("/v1/claims", "reader", {
      id: "complaint", rentalId: "loan-1", customerId: "reader", category: "charge",
      at: END + MINUTE, description: "柜台核对的停费时间与显示有差别",
    });
    await h.ok("/v1/resolve-claim", "alpha", {
      id: "complaint", decision: "refund", amount: 100, at: END + 2 * MINUTE, resolution: "确认补退",
    });

    // 签收后两方核对发现清单一行用错接收费版本：发起争议，分别核对、改正意见。
    const disputeDay = DAY_START + 3 * DAY;
    const dispute = await h.ok("/v1/disputes", "alpha", {
      id: "disp-1", rentalId: "loan-1", at: disputeDay + MINUTE,
      reason: "清单行采用错误的接收费版本，正确版本为 120 HKD，按入柜日汇率折 108 CNY",
      versionRef: "hk-standard",
    }, "open-dispute");
    assert.equal(dispute.status, "open");
    await h.ok("/v1/dispute-opinion", "alpha", {
      disputeId: "disp-1", proposedFee: 120, at: disputeDay + 2 * MINUTE, note: "出借方初核",
    }, "opinion-alpha-1");
    await h.ok("/v1/dispute-opinion", "beta", {
      disputeId: "disp-1", proposedFee: 108, at: disputeDay + 3 * MINUTE,
      versionRef: "hk-fee-v2", note: "接收方按正确版本与汇率核对为 108",
    }, "opinion-beta");
    const agreed = await h.ok("/v1/dispute-opinion", "alpha", {
      disputeId: "disp-1", proposedFee: 108, at: disputeDay + 4 * MINUTE, note: "改正后与接收方一致",
    }, "opinion-alpha-2");
    assert.equal(agreed.status, "agreed");
    assert.equal(agreed.agreedAmount, 108);

    // 财务确认一次并开出修正；原清单仍按原金额对账。
    const correctionDay = DAY_START + 4 * DAY;
    const corrected = await h.ok("/v1/disputes/confirm", "finance", {
      id: "disp-1", correctionId: "corr-1", at: correctionDay + 30 * MINUTE,
      note: "确认两方一致差额 -28 CNY，计入更正账期",
    }, "confirm-dispute");
    assert.equal(corrected.status, "confirmed");
    assert.equal(corrected.correction.delta, -28);
    assert.equal(corrected.correction.periodStart, correctionDay);
    await h.reject("/v1/disputes/confirm", "finance", {
      id: "disp-1", correctionId: "corr-1", at: correctionDay + 31 * MINUTE,
    }, 409, "dispute_confirmed", "confirm-dispute-again");

    const oldStatement = await h.ok("/v1/statement?id=clear-1", "alpha");
    assert.equal(oldStatement.total, 136);
    assert.equal(oldStatement.verification.computed, 136);
    assert.equal(oldStatement.corrections[0].id, "corr-1");
    const originalDay = await h.ok(`/v1/operation-day?periodStart=${DAY_START}`, "alpha");
    assert.equal(originalDay.returns[0].fee, 136);
    assert.equal(originalDay.corrections.length, 0);
    const correctionReport = await h.ok(`/v1/operation-day?periodStart=${correctionDay}`, "alpha");
    assert.equal(correctionReport.returns.length, 0);
    assert.equal(correctionReport.corrections[0].delta, -28);
    const trace = await h.ok("/v1/correction?id=corr-1", "finance");
    assert.equal(trace.original.statementId, "clear-1");
    assert.equal(trace.original.returnId, returned.receipt.id);
    assert.equal(trace.dispute.agreedAmount, 108);

    const result = await h.ok("/v1/rental?rentalId=loan-1", "reader");
    const report = await h.ok("/v1/audit", "finance");
    assert.equal(result.billing.netPaid, 500);
    assert.equal(result.billing.refunds.length, 1);
    assert.equal(report.valid, true);
    assert.equal(report.corrections, 1);
    console.log(JSON.stringify({
      借出: borrowed.id, 入柜: returned.receipt.id, 接收清单: issued.id,
      接收费: issued.total, 应付币种: issued.currency, 用户实付: result.billing.netPaid,
      争议单: dispute.id, 议定金额: agreed.agreedAmount, 修正行: corrected.correction.id,
      确认差额: corrected.correction.delta, 更正账期: correctionDay,
      旧清单仍按原额: oldStatement.total, 更正日报差额: correctionReport.corrections[0].delta,
      库存与账本一致: report.valid,
    }));
  } finally {
    await h.close();
  }
}

await accept();

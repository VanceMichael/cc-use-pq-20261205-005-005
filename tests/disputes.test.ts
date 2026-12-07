import assert from "node:assert/strict";
import test from "node:test";
import { DAY, MINUTE } from "../src/shared/values.js";
import { addRate, closeDay, DAY_START, dock, END, harness, loan, register, START } from "./support.js";

const CORR_DAY_1 = DAY_START + 4 * DAY;
const OPEN_AT_1 = DAY_START + 3 * DAY + 60 * MINUTE;
const CONFIRM_AT_1 = CORR_DAY_1 + 120 * MINUTE;
const CORR_DAY_2 = DAY_START + 2 * DAY;
const CONFIRM_AT_2 = CORR_DAY_2 + 30 * MINUTE;

test("已签收清单的单行错误版本：两方核对、改正与撤回、一致后财务只确认一次，差额进入后续账期并可回溯", async t => {
  const h = await harness();
  t.after(h.close);
  await register(h, { rate: true });

  // 同一结算日两行接收明细，只争议其中 loan-1 一行。
  await h.ok("/v1/borrow", "gd-main", loan());
  await h.ok("/v1/borrow", "gd-main", loan({ id: "loan-2", customerId: "another", deviceId: "power-2" }));
  await h.ok("/v1/return", "hk-main", dock());
  await h.ok("/v1/return", "hk-main", dock({
    id: "proof-2", rentalId: "loan-2", deviceId: "power-2", slot: 2, receivedAt: END + 1,
  }));

  // 用户账单已确认：收款与申诉退款独立于运营方争议。
  await h.ok("/v1/collection", "alpha", {
    rentalId: "loan-1", receipt: "collect-1", amount: 600, at: END + 100,
  });
  await h.ok("/v1/claims", "reader", {
    id: "complaint-1", rentalId: "loan-1", customerId: "reader", category: "charge",
    at: END + DAY, description: "用户侧租费核对",
  });
  await h.ok("/v1/resolve-claim", "alpha", {
    id: "complaint-1", decision: "refund", amount: 100, at: END + DAY + MINUTE, resolution: "确认补退",
  });

  // 原清单出单并由接收方签收，两行各 136（151 HKD × 0.9 取整）。
  const statement = await h.ok("/v1/close-clearing", "finance", closeDay());
  assert.equal(statement.total, 272);
  assert.deepEqual(statement.entries.map((entry: { rentalId: string }) => entry.rentalId), ["loan-1", "loan-2"]);
  await h.ok("/v1/ack-clearing", "beta", { id: "clear-1", at: START + 2 * DAY });

  // 出借方就具体接收明细发起费用争议。
  const opened = await h.ok("/v1/disputes", "alpha", {
    id: "disp-1", rentalId: "loan-1", at: OPEN_AT_1,
    reason: "clear-1 中 loan-1 一行采用了错误的接收费版本 hk-standard(151 HKD)，应为 hk-fee-v2(120 HKD)",
    versionRef: "hk-standard",
  });
  assert.equal(opened.status, "open");
  assert.equal(opened.round, 1);
  assert.equal(opened.originalFee, 136);
  assert.equal(opened.baseFee, 136);
  assert.deepEqual(opened.opinions, []);

  // 两方分别核对：金额不一致时仍在核对中。
  const alphaFirst = await h.ok("/v1/dispute-opinion", "alpha", {
    disputeId: "disp-1", proposedFee: 120, versionRef: "hk-fee-v2",
    note: "出借方初核折算口径", at: OPEN_AT_1 + 2 * MINUTE,
  });
  assert.equal(alphaFirst.status, "open");
  const betaFirst = await h.ok("/v1/dispute-opinion", "beta", {
    disputeId: "disp-1", proposedFee: 108, versionRef: "hk-fee-v2",
    note: "正确版本 120 HKD 按入柜日汇率 9/10 折为 108 CNY", at: OPEN_AT_1 + 3 * MINUTE,
  });
  assert.equal(betaFirst.status, "open");
  assert.equal(betaFirst.opinions.length, 2);

  // 尚未议定的意见可以改正：出借方把 120 改为 108，两方即刻达成一致。
  const agreed = await h.ok("/v1/dispute-opinion", "alpha", {
    disputeId: "disp-1", proposedFee: 108, versionRef: "hk-fee-v2",
    note: "复核版本与汇率后改正为 108", at: OPEN_AT_1 + 4 * MINUTE,
  });
  assert.equal(agreed.status, "agreed");
  assert.equal(agreed.agreedAmount, 108);
  assert.equal(agreed.agreedAt, OPEN_AT_1 + 4 * MINUTE);
  const originOpinion = agreed.opinions.find((o: { party: string }) => o.party === "origin");
  const hostOpinion = agreed.opinions.find((o: { party: string }) => o.party === "host");
  assert.equal(originOpinion.proposedFee, 108);
  assert.equal(hostOpinion.proposedFee, 108);

  // 一致后意见锁定，不能再改正或撤回。
  await h.reject("/v1/dispute-opinion", "alpha", {
    disputeId: "disp-1", proposedFee: 100, note: "试图再改", at: OPEN_AT_1 + 5 * MINUTE,
  }, 409, "opinion_locked");
  await h.reject("/v1/dispute-opinion-withdraw", "beta", {
    disputeId: "disp-1", at: OPEN_AT_1 + 5 * MINUTE,
  }, 409, "opinion_locked");

  // 只有两方运营方可核对；无关运营方与用户不得读取或表态。
  await h.reject("/v1/dispute-opinion", "gamma", {
    disputeId: "disp-1", proposedFee: 108, note: "无关方", at: OPEN_AT_1 + 6 * MINUTE,
  }, 403, "forbidden");
  const readerDenied = await h.request("/v1/dispute?id=disp-1", "reader");
  assert.equal(readerDenied.status, 403);
  assert.equal(readerDenied.body.code, "forbidden");
  const gammaMissing = await h.request("/v1/dispute?id=disp-1", "gamma");
  assert.equal(gammaMissing.status, 404);
  assert.equal(gammaMissing.body.code, "not_found");

  // 待办与列表对两方可见。
  const worklist = await h.ok("/v1/dispute-worklist", "alpha");
  assert.equal(worklist.results.length, 1);
  assert.equal(worklist.results[0].id, "disp-1");
  const byLine = await h.ok("/v1/disputes?rentalId=loan-1", "finance");
  assert.equal(byLine.results.length, 1);
  assert.equal(byLine.results[0].id, "disp-1");
  // 读取别名路径与规范路径等价。
  const disputeAlias = await h.ok("/v1/dispute-detail?id=disp-1", "alpha");
  assert.equal(disputeAlias.id, "disp-1");

  // 只有财务能开出修正；运营方确认被拒。
  const confirmBody = {
    id: "disp-1", correctionId: "corr-1", at: CONFIRM_AT_1,
    note: "按两方一致金额开出差额修正，原清单继续按原金额对账",
  };
  await h.reject("/v1/disputes/confirm", "alpha", confirmBody, 403, "forbidden");

  const confirmed = await h.ok("/v1/disputes/confirm", "finance", confirmBody, "confirm-disp-1");
  assert.equal(confirmed.status, "confirmed");
  assert.equal(confirmed.confirmedAt, CONFIRM_AT_1);
  assert.equal(confirmed.correction.id, "corr-1");
  assert.equal(confirmed.correction.delta, -28);
  assert.equal(confirmed.correction.difference, -28);
  assert.equal(confirmed.correction.direction, "reduce");
  assert.equal(confirmed.correction.baseFee, 136);
  assert.equal(confirmed.correction.agreedFee, 108);
  assert.equal(confirmed.correction.periodStart, CORR_DAY_1);
  assert.equal(confirmed.correction.issuedAt, CONFIRM_AT_1);
  assert.equal(confirmed.correction.rentalId, "loan-1");
  assert.equal(confirmed.correction.returnId, "proof-1");
  assert.equal(confirmed.correction.sourceStatementId, "clear-1");
  assert.equal(confirmed.correction.disputeId, "disp-1");

  // 确认只允许一次：新标记再确认冲突，同一标记重试回读原响应。
  await h.reject("/v1/disputes/confirm", "finance", confirmBody, 409, "dispute_confirmed", "confirm-disp-2");
  const replay = await h.request("/v1/disputes/confirm", "finance", confirmBody, "confirm-disp-1");
  assert.equal(replay.status, 200);
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.data.correction.id, "corr-1");

  // 已发出的原清单按原金额继续对账，成员与总额不被重写。
  const inspected = await h.ok("/v1/statement?id=clear-1", "alpha");
  assert.equal(inspected.total, 272);
  assert.deepEqual(inspected.entries.map((e: { rentalId: string; fee: number }) => [e.rentalId, e.fee]), [
    ["loan-1", 136],
    ["loan-2", 136],
  ]);
  assert.equal(inspected.acknowledgedAt, START + 2 * DAY);
  assert.deepEqual(inspected.verification.issues, []);
  assert.equal(inspected.verification.computed, 272);
  assert.deepEqual(inspected.corrections.map((c: { id: string; delta: number }) => [c.id, c.delta]), [["corr-1", -28]]);

  const clearing = await h.ok(`/v1/clearing?originId=alpha&hostId=beta&periodStart=${DAY_START}`, "finance");
  assert.equal(clearing.statemented, 2);
  assert.equal(clearing.totalOpen, 0);
  assert.deepEqual(clearing.heldEntries, []);
  assert.deepEqual(clearing.corrections, []);

  // 原日日报保留原服务与原单口径，且不混入更正差额。
  const day0 = await h.ok(`/v1/operation-day?periodStart=${DAY_START}`, "alpha");
  assert.deepEqual(day0.returns.map((r: { id: string }) => r.id), ["loan-1", "loan-2"]);
  assert.deepEqual(day0.returns.map((r: { fee: number }) => r.fee), [136, 136]);
  assert.ok(day0.returns.every((r: { statementId: string }) => r.statementId === "clear-1"));
  assert.ok(day0.returns.every((r: { disputeId: string | null }) => r.disputeId === null));
  assert.equal(day0.corrections.length, 0);
  assert.deepEqual(day0.correctionTotals, []);
  assert.deepEqual(day0.debits, [{ hostId: "beta", open: 0, sealed: 272, missingRate: [] }]);

  // 更正发生账期的日报看到独立差额行，原归还不在该日。
  const dayCorrection = await h.ok(`/v1/operation-day?periodStart=${CORR_DAY_1}`, "alpha");
  assert.equal(dayCorrection.returns.length, 0);
  assert.equal(dayCorrection.corrections.length, 1);
  const correctionLine = dayCorrection.corrections[0];
  assert.equal(correctionLine.id, "corr-1");
  assert.equal(correctionLine.delta, -28);
  assert.equal(correctionLine.direction, "reduce");
  assert.equal(correctionLine.rentalId, "loan-1");
  assert.equal(correctionLine.returnId, "proof-1");
  assert.equal(correctionLine.sourceStatementId, "clear-1");
  assert.equal(correctionLine.disputeId, "disp-1");
  assert.deepEqual(dayCorrection.correctionTotals, [{ currency: "CNY", count: 1, delta: -28 }]);

  const betaDay = await h.ok(`/v1/operation-day?periodStart=${CORR_DAY_1}`, "beta");
  assert.equal(betaDay.corrections.length, 1);
  assert.equal(betaDay.corrections[0].delta, -28);

  // 新的行可以追到旧凭证、旧清单和两方同意的结论。
  const trace = await h.ok("/v1/correction?id=corr-1", "finance");
  assert.equal(trace.returnId, "proof-1");
  assert.equal(trace.original.rentalId, "loan-1");
  assert.equal(trace.original.returnId, "proof-1");
  assert.equal(trace.original.fee, 136);
  assert.equal(trace.original.statementId, "clear-1");
  assert.equal(trace.original.statementTotal, 272);
  assert.equal(trace.original.acknowledgedAt, START + 2 * DAY);
  assert.equal(trace.dispute.id, "disp-1");
  assert.equal(trace.dispute.status, "confirmed");
  assert.equal(trace.dispute.agreedAmount, 108);
  assert.deepEqual(
    trace.dispute.opinions.map((o: { party: string; proposedFee: number; active: boolean }) =>
      [o.party, o.proposedFee, o.active]),
    [["host", 108, true], ["origin", 108, true]],
  );
  const correctionList = await h.ok(
    `/v1/corrections?originId=alpha&hostId=beta&periodStart=${CORR_DAY_1}`, "finance",
  );
  assert.deepEqual(correctionList.results.map((c: { id: string }) => c.id), ["corr-1"]);
  const correctionAlias = await h.ok("/v1/correction-detail?id=corr-1", "beta");
  assert.equal(correctionAlias.dispute.id, "disp-1");

  // 消费者的收款与退款明细仍按自己的回执核对，争议不改动用户账单。
  const rental = await h.ok("/v1/rental?rentalId=loan-1", "reader");
  assert.equal(rental.billing.charge.fee, 600);
  assert.equal(rental.billing.receipt, "collect-1");
  assert.equal(rental.billing.collected, 600);
  assert.equal(rental.billing.refunded, 100);
  assert.equal(rental.billing.netPaid, 500);
  assert.equal(rental.billing.refunds.length, 1);
  assert.equal(rental.billing.refunds[0].amount, 100);
  assert.equal(rental.billing.refunds[0].complaintId, "complaint-1");
  assert.equal(rental.claims[0].decision, "refund");

  // 稽核账本仍然对平，争议与修正登记在案。
  const audit = await h.ok("/v1/audit", "finance");
  assert.equal(audit.valid, true);
  assert.equal(audit.corrections, 1);
  assert.equal(audit.openDisputes, 0);

  const activity = await h.ok("/v1/activity?subject=disp-1&limit=20", "network");
  assert.deepEqual(activity.results.map((item: { operation: string }) => item.operation), [
    "/v1/disputes",
    "/v1/dispute-opinion",
    "/v1/dispute-opinion",
    "/v1/dispute-opinion",
    "/v1/disputes/confirm",
  ]);
});

test("原应付尚未出单时争议挂起该明细，无争议金额照常出单，结论确认后原明细再补出", async t => {
  const h = await harness();
  t.after(h.close);
  await register(h, { rate: true });
  await h.ok("/v1/borrow", "gd-main", loan());
  await h.ok("/v1/borrow", "gd-main", loan({ id: "loan-2", customerId: "another", deviceId: "power-2" }));
  await h.ok("/v1/return", "hk-main", dock());
  await h.ok("/v1/return", "hk-main", dock({
    id: "proof-2", rentalId: "loan-2", deviceId: "power-2", slot: 2, receivedAt: END + 1,
  }));

  const openAt = END + 2 * MINUTE;
  await h.ok("/v1/disputes", "alpha", {
    id: "disp-1", rentalId: "loan-1", at: openAt, reason: "出单前核对发现接收费版本错误",
  });
  await h.ok("/v1/dispute-opinion", "alpha", {
    disputeId: "disp-1", proposedFee: 108, at: openAt + MINUTE, note: "出借方核对 108",
  });
  const agreed = await h.ok("/v1/dispute-opinion", "beta", {
    disputeId: "disp-1", proposedFee: 108, at: openAt + 2 * MINUTE, note: "接收方核对一致 108",
  });
  assert.equal(agreed.status, "agreed");

  const clearingUrl = `/v1/clearing?originId=alpha&hostId=beta&periodStart=${DAY_START}`;
  const waiting = await h.ok(clearingUrl, "finance");
  assert.equal(waiting.totalIssuable, 136);
  assert.equal(waiting.totalHeld, 136);
  assert.deepEqual(waiting.issuableEntries.map((e: { rentalId: string }) => e.rentalId), ["loan-2"]);
  assert.deepEqual(waiting.heldEntries.map((e: { rentalId: string }) => e.rentalId), ["loan-1"]);
  assert.equal(waiting.heldEntries[0].dispute.disputeId, "disp-1");
  assert.equal(waiting.heldEntries[0].dispute.status, "agreed");

  // 可以继续出单的只有无争议的 loan-2。
  const first = await h.ok("/v1/close-clearing", "finance", closeDay({ id: "clear-1", at: START + DAY }));
  assert.deepEqual(first.entries.map((e: { rentalId: string }) => e.rentalId), ["loan-2"]);
  assert.equal(first.total, 136);
  await h.ok("/v1/ack-clearing", "beta", { id: "clear-1", at: START + DAY + 100 * MINUTE });

  // 两方结论由财务确认，差额计入之后的账期。
  const confirmed = await h.ok("/v1/disputes/confirm", "finance", {
    id: "disp-1", correctionId: "corr-1", at: CONFIRM_AT_2, note: "未出单明细先挂起，结论后差额独立入账",
  });
  assert.equal(confirmed.correction.delta, -28);
  assert.equal(confirmed.correction.periodStart, CORR_DAY_2);

  // 挂起解除：原明细仍按原口径成为可出单金额。
  const after = await h.ok(clearingUrl, "finance");
  assert.equal(after.totalOpen, 136);
  assert.equal(after.totalIssuable, 136);
  assert.deepEqual(after.issuableEntries.map((e: { rentalId: string }) => e.rentalId), ["loan-1"]);
  assert.deepEqual(after.heldEntries, []);

  const second = await h.ok("/v1/close-clearing", "finance", closeDay({
    id: "clear-2", at: CORR_DAY_2 + 60 * MINUTE,
  }));
  assert.deepEqual(second.entries.map((e: { rentalId: string }) => e.rentalId), ["loan-1"]);
  assert.equal(second.total, 136);
  await h.ok("/v1/ack-clearing", "beta", { id: "clear-2", at: CORR_DAY_2 + 120 * MINUTE });

  const correctionReport = await h.ok(`/v1/operation-day?periodStart=${CORR_DAY_2}`, "alpha");
  assert.equal(correctionReport.returns.length, 0);
  assert.equal(correctionReport.corrections.length, 1);
  assert.equal(correctionReport.corrections[0].rentalId, "loan-1");
  assert.equal(correctionReport.corrections[0].delta, -28);

  const audit = await h.ok("/v1/audit", "finance");
  assert.equal(audit.valid, true);
});

test("意见可撤回改正、争议可撤回；同线新一轮以已议定金额为基础，在途争议互斥且重启后可追溯", async t => {
  const h = await harness();
  t.after(h.close);
  await register(h, { rate: true });
  await h.ok("/v1/borrow", "gd-main", loan());
  await h.ok("/v1/return", "hk-main", dock());

  const t0 = END + 5 * MINUTE;
  await h.ok("/v1/disputes", "alpha", { id: "disp-1", rentalId: "loan-1", at: t0, reason: "第一轮版本更正" });
  await h.ok("/v1/dispute-opinion", "beta", {
    disputeId: "disp-1", proposedFee: 110, at: t0 + MINUTE, note: "接收方核对 110",
  });
  const alphaFirst = await h.ok("/v1/dispute-opinion", "alpha", {
    disputeId: "disp-1", proposedFee: 120, at: t0 + 2 * MINUTE, note: "出借方初核 120",
  });
  assert.equal(alphaFirst.status, "open");

  const amended = await h.ok("/v1/dispute-opinion", "alpha", {
    disputeId: "disp-1", proposedFee: 115, at: t0 + 3 * MINUTE, note: "改正为 115",
  });
  const amendedOpinion = amended.opinions.find((o: { party: string }) => o.party === "origin");
  assert.equal(amendedOpinion.proposedFee, 115);
  assert.equal(amendedOpinion.updatedAt, t0 + 3 * MINUTE);

  const withdrawn = await h.ok("/v1/dispute-opinion-withdraw", "alpha", {
    disputeId: "disp-1", at: t0 + 4 * MINUTE, note: "重新核对前撤回本方意见",
  });
  const withdrawnOpinion = withdrawn.opinions.find((o: { party: string }) => o.party === "origin");
  assert.equal(withdrawnOpinion.active, false);
  assert.equal(withdrawnOpinion.withdrawnAt, t0 + 4 * MINUTE);
  await h.reject("/v1/dispute-opinion-withdraw", "alpha", {
    disputeId: "disp-1", at: t0 + 4 * MINUTE + 1,
  }, 409, "opinion_not_active");

  // 撤回后重新提交，两方一致。
  const agreed = await h.ok("/v1/dispute-opinion", "alpha", {
    disputeId: "disp-1", proposedFee: 110, at: t0 + 5 * MINUTE, note: "复核后认同 110",
  });
  assert.equal(agreed.status, "agreed");
  assert.equal(agreed.agreedAmount, 110);
  const confirmed = await h.ok("/v1/disputes/confirm", "finance", {
    id: "disp-1", correctionId: "corr-1", at: t0 + 10 * MINUTE,
  });
  assert.equal(confirmed.baseFee, 136);
  assert.equal(confirmed.correction.delta, -26);

  // 对同一行再次更正：轮次递增，基础金额是上一轮已议定的 110，而不是原 136。
  const round2 = await h.ok("/v1/disputes", "beta", {
    id: "disp-2", rentalId: "loan-1", at: t0 + 20 * MINUTE, reason: "再次提出更正",
  });
  assert.equal(round2.round, 2);
  assert.equal(round2.originalFee, 136);
  assert.equal(round2.baseFee, 110);

  // 同一行同时只能有一张未处理争议，防止两个意见重复冲减同一段费用。
  await h.reject("/v1/disputes", "alpha", {
    id: "disp-3", rentalId: "loan-1", at: t0 + 21 * MINUTE, reason: "重复发起",
  }, 409, "dispute_already_open");

  // 唯一明细挂起时，该结算日不能出单。
  await h.reject("/v1/close-clearing", "finance", closeDay({ at: START + DAY }), 409, "nothing_to_clear");
  const held = await h.ok(
    `/v1/clearing?originId=alpha&hostId=beta&periodStart=${DAY_START}`, "finance",
  );
  assert.deepEqual(held.heldEntries.map((e: { rentalId: string }) => e.rentalId), ["loan-1"]);

  // 撤回第二轮争议后挂起解除；已撤回争议不能确认。
  const cancelled = await h.ok("/v1/disputes/cancel", "alpha", {
    id: "disp-2", at: t0 + 22 * MINUTE, note: "第二轮暂停核对",
  });
  assert.equal(cancelled.status, "withdrawn");
  await h.reject("/v1/disputes/confirm", "finance", { id: "disp-2", at: t0 + 30 * MINUTE }, 409, "dispute_withdrawn");
  const released = await h.ok(
    `/v1/clearing?originId=alpha&hostId=beta&periodStart=${DAY_START}`, "finance",
  );
  assert.deepEqual(released.heldEntries, []);

  // 第三轮允许发起；轮次继续递增，基础仍是已议定金额。
  const round3 = await h.ok("/v1/open-dispute", "alpha", {
    id: "disp-3", rentalId: "loan-1", at: t0 + 30 * MINUTE, reason: "第三轮更正",
  });
  assert.equal(round3.round, 3);
  assert.equal(round3.baseFee, 110);

  await h.ok("/v1/dispute-opinion", "alpha", {
    disputeId: "disp-3", proposedFee: 110, at: t0 + 31 * MINUTE, note: "维持已议定金额",
  });
  const agree3 = await h.ok("/v1/dispute-opinion", "beta", {
    disputeId: "disp-3", proposedFee: 110, at: t0 + 32 * MINUTE, note: "一致",
  });
  assert.equal(agree3.status, "agreed");
  const zero = await h.ok("/v1/issue-correction", "finance", {
    id: "disp-3", correctionId: "corr-3", at: t0 + 40 * MINUTE,
  });
  assert.equal(zero.correction.delta, 0);
  assert.equal(zero.correction.direction, "none");

  // 重启沿用同一数据库，结论、修正行与两方意见仍可追溯。
  await h.restart();
  const restored = await h.ok("/v1/dispute?id=disp-1", "finance");
  assert.equal(restored.status, "confirmed");
  assert.equal(restored.correction.id, "corr-1");
  const detail = await h.ok("/v1/correction?id=corr-3", "beta");
  assert.equal(detail.dispute.id, "disp-3");
  assert.equal(detail.delta, 0);
  assert.equal(detail.original.returnId, "proof-1");

  const audit = await h.ok("/v1/audit", "finance");
  assert.equal(audit.valid, true);
  assert.equal(audit.corrections, 2);
});

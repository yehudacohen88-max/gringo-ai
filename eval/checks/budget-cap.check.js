'use strict';

// Cap-enforcement checks (eval-only, offline: no network, no API key).
// Run: node --require ./scripts/configure-test-env.cjs --test eval/checks/budget-cap.check.js
delete process.env.OPENAI_API_KEY_EVAL;
delete process.env.OPENAI_API_KEY;
delete process.env.AI_API_KEY;

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createBudgetGuard, EvalBudgetCapError, EvalQuotaStopError } = require('../lib/budget-guard');

const body = (text) => ({ model: 'gpt-4.1-mini', max_output_tokens: 350, input: [{ role: 'user', content: text }] });
const big = 'word '.repeat(2000);

test('stage cap $0.06: pre-flight refuses a call whose worst case would cross it; spend never exceeds the cap', () => {
  const g = createBudgetGuard({ maxCalls: 1000, maxBudgetUsd: 1.35, stageBudgetUsd: 0.06 });
  let refused = null;
  for (let i = 0; i < 1000 && !refused; i += 1) {
    try {
      const pre = g.preflightOrThrow(body(big), { itemId: `X-${i}` });
      // worst-case usage: full estimated input + full 350 output
      g.recordResponse(pre, { status: 200, usage: { input_tokens: pre.estimate.rawInputTokens, output_tokens: 350 } });
    } catch (err) { refused = err; }
  }
  assert.ok(refused instanceof EvalBudgetCapError);
  assert.equal(refused.reason, 'stage_budget_cap_reached');
  assert.ok(g.stageActualCostUsd <= 0.06, `stage spend ${g.stageActualCostUsd} must be <= 0.06`);
  assert.ok(g.cumulativeActualCostUsd <= 1.35);
});

test('an unrecorded (thrown/in-flight) call keeps its worst case reserved, so the next pre-flight cannot under-count', () => {
  const g = createBudgetGuard({ maxCalls: 100, maxBudgetUsd: 1.35, stageBudgetUsd: 0.02 });
  const first = g.preflightOrThrow(body(big), { itemId: 'A' });
  assert.ok(g.outstandingReservedUsd > 0);
  const worst = first.estimate.worstCaseCostUsd;
  // never record `first`. Keep asking until the reservation alone exhausts the stage cap.
  let refused = null;
  let admitted = 1;
  for (let i = 0; i < 50 && !refused; i += 1) {
    try { g.preflightOrThrow(body(big), { itemId: `B-${i}` }); admitted += 1; } catch (err) { refused = err; }
  }
  assert.ok(refused instanceof EvalBudgetCapError && refused.reason === 'stage_budget_cap_reached');
  assert.ok(admitted * worst <= 0.02 + 1e-9, `admitted ${admitted} unrecorded calls x $${worst} must fit within the $0.02 stage cap`);
});

test('recording the response releases the reservation', () => {
  const g = createBudgetGuard({ maxCalls: 10, maxBudgetUsd: 1.35, stageBudgetUsd: 0.06 });
  const pre = g.preflightOrThrow(body('hello'), { itemId: 'R' });
  assert.ok(g.outstandingReservedUsd > 0);
  g.recordResponse(pre, { status: 200, usage: { input_tokens: 100, output_tokens: 20 } });
  assert.equal(g.outstandingReservedUsd, 0);
});

test('cumulative cap $1.35 counts prior ledger spend: Stage 1 spent $0.0083, a near-cap ledger leaves no room', () => {
  const ledger = path.join(os.tmpdir(), `gringo-cap-check-${process.pid}.jsonl`);
  fs.writeFileSync(ledger, '', 'utf8');
  const g1 = createBudgetGuard({ maxCalls: 10, maxBudgetUsd: 1.35, ledgerPath: ledger });
  const pre = g1.preflightOrThrow(body('x'), { itemId: 'L' });
  // 3.3M input tokens at $0.40/M = $1.3488 recorded as prior spend
  g1.recordResponse(pre, { status: 200, usage: { input_tokens: 3372000, output_tokens: 0 } });
  const g2 = createBudgetGuard({ maxCalls: 10, maxBudgetUsd: 1.35, ledgerPath: ledger, resumeLedger: true });
  assert.ok(g2.priorCostUsd > 1.34);
  let refused = null;
  for (let i = 0; i < 20 && !refused; i += 1) {
    try { const p = g2.preflightOrThrow(body(big), {}); g2.recordResponse(p, { status: 200, usage: { input_tokens: p.estimate.rawInputTokens, output_tokens: 350 } }); } catch (err) { refused = err; }
  }
  assert.ok(refused instanceof EvalBudgetCapError);
  assert.equal(refused.reason, 'budget_cap_reached');
  assert.ok(g2.cumulativeActualCostUsd <= 1.35);
  fs.unlinkSync(ledger);
});

test('a missing max_output_tokens is refused before any estimate (no unbounded output)', () => {
  const g = createBudgetGuard({ maxCalls: 10, maxBudgetUsd: 1.35, stageBudgetUsd: 0.06 });
  assert.throws(() => g.preflightOrThrow({ model: 'gpt-4.1-mini', input: [] }, {}));
});

test('HTTP 429 / insufficient_quota stops the run immediately', () => {
  const g = createBudgetGuard({ maxCalls: 10, maxBudgetUsd: 1.35, stageBudgetUsd: 0.06 });
  const pre = g.preflightOrThrow(body('x'), {});
  assert.throws(() => g.recordResponse(pre, { status: 429, usage: null, errorCode: 'insufficient_quota' }), EvalQuotaStopError);
  assert.throws(() => g.preflightOrThrow(body('x'), {}), (err) => err instanceof EvalBudgetCapError || err instanceof EvalQuotaStopError);
});

test('actual cost above the worst-case estimate halts further calls', () => {
  const g = createBudgetGuard({ maxCalls: 10, maxBudgetUsd: 1.35, stageBudgetUsd: 0.06 });
  const pre = g.preflightOrThrow(body('x'), {});
  g.recordResponse(pre, { status: 200, usage: { input_tokens: 400000, output_tokens: 350 } });
  assert.throws(() => g.preflightOrThrow(body('x'), {}), EvalBudgetCapError);
});

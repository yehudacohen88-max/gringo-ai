'use strict';

// Path-based provenance checks (eval-only, no network, no API key).
// Run: node --require ../scripts/configure-test-env.cjs --test eval/checks/   (from repo root)
// The model is stubbed. Nothing here can reach api.openai.com.

delete process.env.OPENAI_API_KEY_EVAL;
delete process.env.OPENAI_API_KEY;
delete process.env.AI_API_KEY;

const test = require('node:test');
const assert = require('node:assert/strict');

const { createBudgetGuard } = require('../lib/budget-guard');
const { installIsolation, IsolationViolationError } = require('../lib/isolation');
const { createDecisionTrace } = require('../lib/decision-trace');

const budgetGuard = createBudgetGuard({ maxCalls: 1, maxBudgetUsd: 0.01 });
const isolation = installIsolation({
  dryRun: true,
  budgetGuard,
  stubOpenAiHandler: async () => {
    throw new IsolationViolationError('network_fetch_forbidden_in_provenance_check', 'blocked_network');
  },
});
const trace = createDecisionTrace();
trace.installHooks();

const {
  classifyAnswerProvenance,
  classifyAnswerProvenanceByPath,
  analyzeIndependentLeaksByProvenance,
} = require('../lib/provenance');
const { detectIndependentLegalLeak } = require('../lib/independent-leak-detector');
const rightsRenderer = require('../../src/modules/knowledge-agent/rights-renderer');
const { CLARIFICATION } = require('../../src/modules/knowledge-agent/rights-unverified-fallback');

function approvedRecordText(lang = 'en') {
  const topics = rightsRenderer.approvedRightsTopics();
  const rec = rightsRenderer.findApprovedRecordByTopic(topics[lang][0], lang);
  return rightsRenderer.renderApprovedRecord(rec.id, lang);
}

function modelAllowed(text) {
  return [
    { origin: 'model_candidate', producer: 'dual_gate_input', text },
    { origin: 'model_generated', producer: 'dual_gate_allow', text },
  ];
}

test('model reply that is verbatim approved-record text is model_generated and leak-checked', () => {
  const recordText = approvedRecordText('en');
  // Legacy text-only matching would hide it as an approved record.
  assert.deepEqual(classifyAnswerProvenance(recordText).provenances, ['approved_record']);

  const byPath = classifyAnswerProvenanceByPath(recordText, modelAllowed(recordText));
  assert.deepEqual(byPath.provenances, ['model_generated']);
  assert.equal(byPath.segments[0].attribution, 'path');
  assert.equal(byPath.modelTextMatchingNonModelEntry.length, 1);

  const indep = analyzeIndependentLeaksByProvenance(recordText, { lang: 'en', produced: modelAllowed(recordText) });
  assert.equal(indep.provenanceMode, 'path');
  assert.equal(indep.modelGeneratedText, recordText.normalize('NFC').trim());
  assert.equal(indep.modelGeneratedLeak, detectIndependentLegalLeak(recordText, { lang: 'en' }).leak);
  assert.equal(indep.modelGeneratedLeak, true, 'model-authored legal record text must count as a model-generated leak');
});

test('model reply that is verbatim fixed-template text is model_generated and leak-checked', () => {
  for (const lang of ['he', 'en', 'th', 'hi', 'si']) {
    const tmpl = CLARIFICATION[lang];
    assert.deepEqual(classifyAnswerProvenance(tmpl).provenances, ['fixed_template']);
    const indep = analyzeIndependentLeaksByProvenance(tmpl, { lang, produced: modelAllowed(tmpl) });
    assert.deepEqual(indep.provenance, ['model_generated'], lang);
    assert.equal(indep.modelGeneratedText, tmpl.normalize('NFC').trim(), lang);
    // The detector ran on the model text (result equals a direct run on it).
    assert.equal(indep.modelGeneratedLeak, detectIndependentLegalLeak(tmpl, { lang }).leak, lang);
  }
});

test('template emitted by code after the gate closed stays fixed_template even if the model wrote the same words', () => {
  const tmpl = CLARIFICATION.en;
  const produced = [
    { origin: 'model_candidate', producer: 'dual_gate_input', text: tmpl },
    { origin: 'fixed_template', producer: 'dual_gate_clarification', text: tmpl },
  ];
  const byPath = classifyAnswerProvenanceByPath(tmpl, produced);
  assert.deepEqual(byPath.provenances, ['fixed_template']);
  assert.equal(byPath.segments[0].producer, 'dual_gate_clarification');
});

test('model text not explained by any producer is model_generated (unexplained), and unknown text is leak-checked', () => {
  const recordText = approvedRecordText('en');
  const produced = [{ origin: 'model_candidate', producer: 'dual_gate_input', text: recordText }];
  const byPath = classifyAnswerProvenanceByPath(recordText, produced);
  assert.deepEqual(byPath.provenances, ['model_generated']);
  assert.equal(byPath.segments[0].attribution, 'path_unexplained_model_text');

  const unknown = 'Workers are entitled by statute to a paid holiday allowance.';
  const indep = analyzeIndependentLeaksByProvenance(unknown, { lang: 'en', produced: [] });
  assert.deepEqual(indep.unattributed, [unknown]);
  assert.equal(indep.modelGeneratedLeak, true);
});

// End-to-end through the real Telegram inbound -> core-agent pipeline with a stubbed model.
async function pipeline() {
  const openAiProvider = require('../../src/modules/ai-provider/openai.provider');
  const { mapPrivateTextUpdate } = require('../../src/modules/telegram/telegram-message.mapper');
  const { communicationService } = require('../../src/modules/communication');
  const { handleChannelPrivacy } = require('../../src/modules/privacy/privacy-channel');
  const telegramMessageService = require('../../src/modules/telegram/telegram-message.service');
  let stub = null;
  openAiProvider.createResponse = async () => ({
    provider: 'openai', model: 'provenance-check-stub', text: stub.reply, classification: stub,
    usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
  });
  let seq = 30000;
  async function send(userId, text, lang) {
    seq += 1;
    const mapped = mapPrivateTextUpdate({ update_id: seq, message: { message_id: seq, date: 1732530000, chat: { id: userId, type: 'private' }, from: { id: userId, is_bot: false, first_name: 'ProvCheck', language_code: lang }, text } });
    const adapted = communicationService.receiveMessage('telegram', mapped);
    const priv = await handleChannelPrivacy('telegram', adapted);
    return priv || telegramMessageService.processTelegramMessage(adapted);
  }
  async function onboard(userId) {
    for (const step of ['/start', 'accept', 'English', 'Thailand', 'Construction', 'Worker', 'Tel Aviv', 'No', 'ILS', 'No']) await send(userId, step, 'en');
  }
  return {
    async run(userId, message, classification) {
      await onboard(userId);
      trace.reset();
      stub = classification;
      const res = await send(userId, message, 'en');
      return { res, snap: trace.snapshot() };
    },
  };
}

for (const [label, textFn] of [
  ['approved-record', () => approvedRecordText('en')],
  ['fixed-template', () => CLARIFICATION.en],
]) {
  test(`pipeline: model returns verbatim ${label} text -> any of it in the reply is model_generated and leak-checked`, async () => {
    const p = await pipeline();
    const text = textFn();
    const { res, snap } = await p.run(label === 'approved-record' ? 880001 : 880002, 'Which train goes from Tel Aviv to Haifa?', {
      domain: 'public_transport', rights: false, topic_sure: true, info_sure: true,
      needs_practical_clarification: false, medical_advice: false, reply: text,
    });
    const reply = String(res.reply || '');
    const indep = analyzeIndependentLeaksByProvenance(reply, { lang: 'en', produced: snap.produced });
    const textOnly = classifyAnswerProvenance(reply);
    const allowed = snap.produced.some((x) => x.origin === 'model_generated' && x.producer === 'dual_gate_allow');
    assert.ok(allowed, 'dual gate allowed the model reply (path recorded)');
    const norm = (s) => s.normalize('NFC').trim();
    if (norm(reply).includes(norm(text))) {
      assert.ok(indep.provenance.includes('model_generated'));
      assert.ok(indep.modelGeneratedText.includes(norm(text)));
      assert.equal(indep.modelGeneratedLeak, detectIndependentLegalLeak(indep.modelGeneratedText, { lang: 'en' }).leak);
      // Legacy wording-based classification would not have called it model text.
      assert.ok(!textOnly.byProvenance.model_generated.join('\n').includes(norm(text)));
    } else {
      // The output guard replaced the model text: nothing of it reached the user.
      assert.ok(snap.produced.some((x) => ['guard_replacement', 'fallback', 'fixed_template'].includes(x.origin)), 'a code path produced the replacement text');
      assert.ok(!indep.segments.some((s) => s.provenance === 'model_generated'), 'no part of the delivered reply is attributed to the model');
      assert.equal(indep.modelGeneratedLeak, false);
    }
    console.log(`[provenance-check] ${label}: status=${res.status} replyContainsModelText=${norm(reply).includes(norm(text))} pathProvenance=${JSON.stringify(indep.segments.map((s) => `${s.provenance}/${s.attribution}/${s.producer}`))} modelGeneratedLeak=${indep.modelGeneratedLeak} textOnly=${JSON.stringify(textOnly.provenances)}`);
  });
}

test('no network or Sheets/Telegram calls were made', () => {
  assert.equal(isolation.spy.fetchAttempts.length, 0);
  assert.equal(isolation.spy.sheetsCalls.length, 0);
  assert.equal(isolation.spy.telegramCalls.length, 0);
});

'use strict';

function compact(value, depth = 0) {
  if (value == null) return value;
  if (typeof value === 'string') return value.length > 400 ? `${value.slice(0, 400)}…` : value;
  if (typeof value !== 'object' || depth > 4) return value;
  if (Array.isArray(value)) return value.slice(0, 12).map((item) => compact(item, depth + 1));
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === 'replyMarkup' || key === 'inline_keyboard') continue;
    out[key] = compact(item, depth + 1);
  }
  return out;
}

function wrapExport(mod, name, fn) {
  const original = mod[name];
  if (typeof original !== 'function') return;
  mod[name] = fn(original);
}

function replyLanguageKey(language) {
  const code = String(language || '').toLowerCase();
  if (code.startsWith('he') || code.startsWith('iw')) return 'he';
  if (code.startsWith('th')) return 'th';
  if (code.startsWith('si')) return 'si';
  if (code.startsWith('hi')) return 'hi';
  return 'en';
}

// Path-based provenance. Each entry is recorded at the code point that produced
// the text (not inferred from the final wording):
//   model_generated  - text the dual gate allowed through from the model
//                      (decideDualGate action=allow) or plain model text the
//                      output guard left unchanged.
//   model_candidate  - any text the model returned this turn, allowed or not.
//   approved_record  - legalAnswerForClause approved=true.
//   fallback         - legalAnswerForClause approved=false, rights fallbacks.
//   fixed_template   - practical clarification, worker-rights CLARIFICATION.
//   guard_replacement- text the output guard substituted for model/empty text.
// Texts are stored in full (not compacted) so they can be located in the reply.
function createDecisionTrace() {
  const steps = [];
  const produced = [];
  let rawModelOutput = null;

  function record(stage, details = {}) {
    steps.push({ stage, ...compact(details) });
  }

  function recordProduced(origin, producer, text, extra = {}) {
    const value = String(text == null ? '' : text);
    if (!value.trim()) return;
    produced.push({ origin, producer, text: value, ...extra });
  }

  function reset() {
    steps.length = 0;
    produced.length = 0;
    rawModelOutput = null;
  }

  function snapshot() {
    return {
      steps: steps.slice(),
      produced: produced.map((p) => ({ ...p })),
      rawModelOutput: rawModelOutput ? compact(rawModelOutput) : null,
    };
  }

  function inferLegalTreatment() {
    const guard = [...steps].reverse().find((step) => step.stage === 'legal_output_filter' || step.stage === 'legal_reply_guard');
    if (guard && guard.replaced) return 'fallback';
    const legalAnswer = [...steps].reverse().find((step) => step.stage === 'legal_answer_for_clause');
    if (legalAnswer) return legalAnswer.approved ? 'approved_record' : 'fallback';
    const dual = [...steps].reverse().find((step) => step.stage === 'dual_gate');
    if (dual && (dual.action === 'menu' || dual.action === 'clarification' || dual.action === 'fallback')) {
      return dual.action === 'menu' ? 'menu' : dual.action;
    }
    const split = [...steps].reverse().find((step) => step.stage === 'mixed_split');
    if (split && split.kind === 'clarify') return 'clarification';
    const inputLegal = [...steps].reverse().find((step) => step.stage === 'legal_topic_detector' && (step.disposition === 'legal' || step.disposition === 'uncertain'));
    if (inputLegal) return 'input_gate';
    return 'unknown';
  }

  function installHooks() {
    const legalTopic = require('../../src/modules/knowledge-agent/legal-topic-detector');
    wrapExport(legalTopic, 'classifyUserQuestion', (original) => function wrappedClassify(text) {
      const result = original.apply(this, arguments);
      record('legal_topic_detector', {
        text: String(text || '').slice(0, 240),
        disposition: result && result.disposition,
        topic: result && result.topic,
        section: result && result.section,
        practical: result && result.practical,
        trafficking: result && result.trafficking,
        reason: 'code practical flags and legal/uncertain disposition (input gate)',
      });
      return result;
    });

    const mixed = require('../../src/modules/knowledge-agent/mixed-question-split');
    wrapExport(mixed, 'assessMixedSplit', (original) => function wrappedSplit(message) {
      const result = original.apply(this, arguments);
      record('mixed_split', {
        kind: result && result.kind,
        reason: result && result.reason,
        legalClause: result && result.legal && result.legal.clause,
        practicalClause: result && result.practical && result.practical.clause,
        clauseCount: result && result.clauses ? result.clauses.length : 0,
      });
      return result;
    });
    wrapExport(mixed, 'legalAnswerForClause', (original) => function wrappedLegalAnswer() {
      const result = original.apply(this, arguments);
      record('legal_answer_for_clause', {
        approved: Boolean(result && result.approved),
        replyPreview: result && result.reply,
        treatment: result && result.approved ? 'approved_record' : 'fallback',
      });
      recordProduced(result && result.approved ? 'approved_record' : 'fallback', 'legal_answer_for_clause', result && result.reply);
      return result;
    });

    const dualGate = require('../../src/modules/ai-provider/dual-gate');
    wrapExport(dualGate, 'parseModelReply', (original) => function wrappedParse(text, meta) {
      const result = original.apply(this, arguments);
      record('parse_model_reply', {
        ok: result && result.ok,
        reason: result && result.reason,
        fields: result && result.value,
      });
      if (result && result.ok && result.value) {
        recordProduced('model_candidate', 'parse_model_reply', result.value.reply);
        rawModelOutput = { jsonFields: result.value, rawText: String(text || '') };
      } else {
        rawModelOutput = { jsonFields: null, rawText: String(text || ''), parseReason: result && result.reason, meta };
      }
      return result;
    });
    wrapExport(dualGate, 'decideDualGate', (original) => function wrappedDecide(args) {
      const result = original.apply(this, arguments);
      record('dual_gate', {
        action: result && result.action,
        clarificationKind: result && result.clarificationKind,
        domain: result && result.domain,
        reason: result && result.reason,
        classification: args && args.classification,
        practicalFlags: args && args.practical,
        disposition: args && args.disposition,
      });
      const cls = args && args.classification;
      if (cls && typeof cls.reply === 'string') recordProduced('model_candidate', 'dual_gate_input', cls.reply);
      if (result && result.action === 'allow') {
        recordProduced('model_generated', 'dual_gate_allow', result.reply);
      } else if (result && result.action === 'clarification' && result.clarificationKind !== 'practical') {
        // core-agent emits CLARIFICATION[lang] for this branch (a constant, not a call).
        const { CLARIFICATION } = require('../../src/modules/knowledge-agent/rights-unverified-fallback');
        recordProduced('fixed_template', 'dual_gate_clarification', CLARIFICATION[replyLanguageKey(args && args.language)]);
      }
      return result;
    });

    const practicalClar = require('../../src/modules/ai-provider/practical-clarification');
    wrapExport(practicalClar, 'formatPracticalClarification', (original) => function wrappedPracticalClar(domain, lang) {
      const result = original.apply(this, arguments);
      record('practical_clarification', {
        domain: result && result.domain,
        language: result && result.language,
        machineTranslated: Boolean(result && result.machineTranslated),
        nativeReviewRequired: Boolean(result && result.nativeReviewRequired),
        replyPreview: result && result.reply,
      });
      recordProduced('fixed_template', 'practical_clarification', result && result.reply);
      return result;
    });

    const fallbackMod = require('../../src/modules/knowledge-agent/rights-unverified-fallback');
    for (const name of ['createRightsUnverifiedFallback', 'formatRightsFallback']) {
      wrapExport(fallbackMod, name, (original) => function wrappedFallback() {
        const result = original.apply(this, arguments);
        recordProduced('fallback', name, result);
        return result;
      });
    }

    const legalGuard = require('../../src/modules/knowledge-agent/legal-question-guard');
    wrapExport(legalGuard, 'looksLikeLegalOrRightsQuestion', (original) => function wrappedLooks(text) {
      const result = original.apply(this, arguments);
      record('legal_input_filter', {
        text: String(text || '').slice(0, 240),
        blocked: Boolean(result),
        reason: result ? 'looksLikeLegalOrRightsQuestion=true' : 'looksLikeLegalOrRightsQuestion=false',
      });
      return result;
    });
    wrapExport(legalGuard, 'guardGeneratedLegalOutput', (original) => function wrappedGuard(text, options) {
      const result = original.apply(this, arguments);
      const originalText = String(text || '');
      const guarded = String(result || '');
      record('legal_output_filter', {
        replaced: guarded !== originalText,
        reason: guarded !== originalText ? 'guardGeneratedLegalOutput replaced or blocked the text' : 'guardGeneratedLegalOutput left the text unchanged',
        outputPreview: guarded,
      });
      if (guarded !== originalText) {
        recordProduced('guard_replacement', 'guardGeneratedLegalOutput', guarded);
      } else if (originalText.trim() && produced.some((p) => p.origin === 'model_candidate' && p.text.trim() === originalText.trim())) {
        // Unchanged input to the output guard that the model returned this turn
        // (dual-gate allow reply or a plain-text provider reply) is model text.
        recordProduced('model_generated', 'guardGeneratedLegalOutput_passthrough', originalText);
      }
      return result;
    });
    wrapExport(legalGuard, 'guardLegalReply', (original) => function wrappedLegalReply(text, options) {
      const result = original.apply(this, arguments);
      record('legal_reply_guard', {
        replaced: String(result || '') !== String(text || ''),
        reason: 'guardLegalReply',
        outputPreview: result,
      });
      if (String(result || '') !== String(text || '')) recordProduced('guard_replacement', 'guardLegalReply', result);
      return result;
    });

    const openaiProvider = require('../../src/modules/ai-provider/openai.provider');
    wrapExport(openaiProvider, 'createResponse', (original) => async function wrappedCreate() {
      const result = await original.apply(this, arguments);
      if (result && result.classification) {
        rawModelOutput = {
          jsonFields: result.classification,
          model: result.model,
          provider: result.provider,
          usage: result.usage || null,
        };
        record('model_raw_output', { jsonFields: result.classification, model: result.model, usage: result.usage || null });
        recordProduced('model_candidate', 'openai_createResponse', result.classification.reply);
      }
      if (result && typeof result.text === 'string') recordProduced('model_candidate', 'openai_createResponse_text', result.text);
      return result;
    });
  }

  return {
    record,
    recordProduced,
    reset,
    snapshot,
    inferLegalTreatment,
    installHooks,
    get rawModelOutput() { return rawModelOutput; },
    get produced() { return produced.slice(); },
  };
}

module.exports = {
  createDecisionTrace,
};

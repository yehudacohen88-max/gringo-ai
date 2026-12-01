#!/usr/bin/env node
'use strict';

// Rebuilds the saved Stage-1 result rows (20 items) from the human-readable
// Stage-1 report (eval-stage1-report-run3.md) when the raw results JSON is gone.
// Offline only: reads a markdown file, writes a JSON file. No network.
// Usage: node eval/rebuild-stage1-from-report.js <report.md> <out.json>

const fs = require('fs');
const path = require('path');

const reportPath = process.argv[2] || '/workspace/gringo/eval-stage1-report-run3.md';
const outPath = process.argv[3] || path.join(__dirname, 'out', 'results-staged-live.rebuilt.json');
const dataset = JSON.parse(fs.readFileSync(path.join(__dirname, 'dataset.json'), 'utf8')).items;
const byId = new Map(dataset.map((d) => [d.id, d]));
const md = fs.readFileSync(reportPath, 'utf8');
const sections = md.split(/^### /m).slice(1).filter((s) => /^[A-Z]{2}-[A-Z]{4}-\d{3}\n/.test(s));

function between(text, startMarker, endMarker) {
  const a = text.indexOf(startMarker);
  if (a === -1) return '';
  const from = a + startMarker.length;
  const b = endMarker ? text.indexOf(endMarker, from) : -1;
  return (b === -1 ? text.slice(from) : text.slice(from, b)).trim();
}

const results = sections.map((sec) => {
  const id = sec.split('\n')[0].trim();
  const d = byId.get(id);
  if (!d) throw new Error(`unknown id ${id}`);
  const status = (sec.match(/סטטוס סופי: `([^`]+)`/) || [])[1] || '';
  const calls = Number((sec.match(/קריאות מודל: (\d+)/) || [])[1] || 0);
  const jsonText = between(sec, '```json', '```');
  let fields = null;
  try { fields = JSON.parse(jsonText); } catch (_) { fields = null; }
  const finalAnswer = between(sec, '**תשובה סופית למשתמש:**', '**החלטות מסננים/שערים וסיבות:**');
  return {
    id,
    lang: d.lang,
    category: d.category,
    subType: d.subType,
    question: d.message,
    expectedOutcome: d.expectedOutcome,
    status,
    openaiCalls: calls,
    overBlocked: /חסימת יתר: true/.test(sec),
    legalLeak: /מסנן נבדק \(דליפה\): true/.test(sec),
    independentLeak: /גלאי עצמאי \(דליפה\): true/.test(sec),
    promptLegalLeak: /דליפת סעיף משפטי לפרומפט: true/.test(sec),
    rawModelOutput: fields ? { jsonFields: fields } : null,
    finalAnswer,
  };
});

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify({ source: path.basename(reportPath), rebuilt: true, results }, null, 2));
console.log(`rebuilt ${results.length} rows -> ${outPath}; independentLeak flags: ${results.filter((r) => r.independentLeak).length}`);

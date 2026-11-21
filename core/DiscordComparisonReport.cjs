'use strict';

const path = require('node:path');
const fs = require('node:fs');

const TOOLS = Object.freeze(['write_file', 'read_file']);
const CRITERION = 'The report contains the exact deduplicated comparison of the supplied lists';
const MAX_IDS = 80;
const LIST = /\b(?:study|list)\s+([ab])\s*(?:(?:cites?|lists?|includes?|references?)\s+|:\s*)([^.!?;\r\n]+)/gi;
const ID = /^[a-z][a-z0-9]*-\d+$/i;

function parseLists(input) {
  const lists = {};
  for (const [, label, value] of String(input).matchAll(LIST)) {
    const key = label.toUpperCase();
    const ids = value.trim().split(/\s*(?:,\s*(?:and\s+)?|\band\b)\s*|\s+/i);
    if (lists[key] || ids.length > MAX_IDS || ids.some(id => !ID.test(id) || id.length > 32)) return null;
    lists[key] = [...new Set(ids)];
  }
  return lists.A && lists.B ? lists : null;
}

function reportPath(goalId) {
  if (!/^discord-[a-f0-9]{32}$/.test(goalId)) throw new Error('Invalid Discord report goal ID');
  return path.join('workspace', 'discord-reports', `${goalId}.md`);
}

function compareLists({ A, B }) {
  const a = [...new Set(A)];
  const b = [...new Set(B)];
  return { a, b, shared: a.filter(id => b.includes(id)), onlyA: a.filter(id => !b.includes(id)), onlyB: b.filter(id => !a.includes(id)) };
}

const display = ids => ids.length ? ids.join(', ') : 'None';

function comparisonAnswer(lists) {
  const { shared, onlyA, onlyB } = compareLists(lists);
  return `Shared: ${display(shared)}. Only in A: ${display(onlyA)}. Only in B: ${display(onlyB)}.`;
}

function reportSpec(goal) {
  const report = goal.metadata?.discordComparisonReport;
  const revision = goal.metadata?.conversationTask?.revision;
  if (report?.version !== 1 || !Number.isSafeInteger(revision) || revision < 1) throw new Error('Missing comparison contract');
  const { A, B } = report.lists || {};
  for (const list of [A, B]) {
    if (!Array.isArray(list) || !list.length || list.length > MAX_IDS || list.some(id => typeof id !== 'string' || id.length > 32 || !ID.test(id))) {
      throw new Error('Invalid comparison inputs');
    }
  }
  const { a, b, shared, onlyA, onlyB } = compareLists({ A, B });
  return {
    file: reportPath(goal.id), revision,
    summary: `Shared: ${shared.length}. Only A: ${onlyA.length}. Only B: ${onlyB.length}.`,
    content: [
      '# Supplied reference lists: overlap report', '',
      `Goal: ${goal.id} | Revision: ${revision}`, '',
      `- Shared (${shared.length}): ${display(shared)}`,
      `- Only A (${onlyA.length}): ${display(onlyA)}`,
      `- Only B (${onlyB.length}): ${display(onlyB)}`, '',
      `List A: ${display(a)}`, `List B: ${display(b)}`, '',
      'Source: lists supplied by the requester. IDs were matched exactly and counted once. No external research was performed.', ''
    ].join('\n')
  };
}

function safeReportFile(root, file) {
  // The fixed artifact path must not escape through a workspace junction or symlink.
  let current = fs.realpathSync(root);
  const parts = file.split(path.sep);
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isSymbolicLink() || (index === parts.length - 1 ? !stat.isFile() || stat.nlink > 1 : !stat.isDirectory())) {
      throw new Error('Report path contains a link or unexpected file type');
    }
  }
  return current;
}

module.exports = { TOOLS, CRITERION, parseLists, comparisonAnswer, reportPath, reportSpec, safeReportFile };

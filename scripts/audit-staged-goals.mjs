// Read-only, aggregate-only audit. No planner import, network, or goal execution.
import fs from 'node:fs';
import path from 'node:path';

const data = path.resolve(process.argv[2] || 'data');
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const plans = path.join(data, 'self-improvement');
const folders = fs.readdirSync(plans, { withFileTypes: true })
  .filter(entry => entry.isDirectory()).map(entry => entry.name);
const present = (id, file) => fs.existsSync(path.join(plans, id, file));
const ids = new Set(folders.filter(id => present(id, 'baseline.json')));
const tally = values => {
  const totals = Object.create(null);
  for (const key of values) totals[key] = (totals[key] || 0) + 1;
  return totals;
};
const stages = ['baseline.json', 'ranked-upgrades.json', 'implementation.json', 'verdict.json'];
const byStage = Object.fromEntries(stages.map(file => [file, [...ids].filter(id => present(id, file)).length]));
const formats = tally([...ids].map(id => {
  const file = path.join(plans, id, 'baseline.json');
  if (!fs.lstatSync(file).isFile()) return 'not_regular_file';
  const text = fs.readFileSync(file, 'utf8');
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object') return 'scalar';
    return Object.keys(value).length ? 'nonempty' : 'empty';
  } catch { return 'invalid_json'; }
}));

const linked = new Set();
const parents = new Set();
const children = new Map();
const duplicates = new Set();
let rows = 0, duplicateRows = 0, malformed = 0, conflicts = 0;
function link(child, parent) {
  if (!uuid.test(child)) return;
  if (children.has(child) && children.get(child) !== parent) conflicts++;
  else children.set(child, parent);
}
function inspect(g) {
  if (ids.has(g?.id)) {
    parents.add(g.id);
    linked.add(g.id);
    for (const child of g.metadata?.childGoalIds || []) link(child, g.id);
  }
  const parent = g?.metadata?.parentGoalId;
  if (!ids.has(parent)) return;
  rows++;
  linked.add(parent);
  link(g.id, parent);
  if (['duplicate', 'duplicate_on_restore'].includes(g.metadata?.lastTransition?.reason)) {
    duplicates.add(parent);
    duplicateRows++;
  }
}
const current = JSON.parse(fs.readFileSync(path.join(data, 'goals.json'), 'utf8'));
for (const g of [...Object.values(current.goals), ...(current.completedGoals || []), ...(current.failedGoals || [])]) inspect(g);
const archives = path.join(data, 'goal-archives');
for (const file of [path.join(data, 'goals-archive.jsonl'),
    ...fs.readdirSync(archives).filter(f => f.endsWith('.jsonl')).map(f => path.join(archives, f))]) {
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { malformed++; continue; }
    inspect(row.goal || row);
  }
}

const receipts = path.join(data, 'goal-receipts');
const matched = [];
for (const file of fs.readdirSync(receipts)) {
  const id = file.slice(0, 36);
  if (!file.endsWith('.json') || (!ids.has(id) && !children.has(id))) continue;
  let r;
  try { r = JSON.parse(fs.readFileSync(path.join(receipts, file), 'utf8')); }
  catch { malformed++; continue; }
  if (r.goalId !== id) { malformed++; continue; }
  linked.add(ids.has(id) ? id : children.get(id));
  matched.push(r);
}
const stops = new Set(['max_iterations_reached', 'max_attempts_reached', 'session_timeout',
  'unverified_or_interrupted', 'inspection_loop_interrupted', 'goal_already_leased']);
console.log(JSON.stringify({
  directories: folders.length, nonUuidBaselines: [...ids].filter(id => !uuid.test(id)).length,
  byStage, formats, parentIds: parents.size, childRows: rows,
  childIds: children.size, duplicateRows, duplicateAffectedParents: duplicates.size,
  withGoalOrReceipt: linked.size, unresolved: ids.size - linked.size,
  parentReceipts: matched.filter(r => ids.has(r.goalId)).length,
  childReceipts: matched.filter(r => !ids.has(r.goalId)).length,
  completedReceipts: matched.filter(r => r.done === true && r.lifecycleState === 'completed').length,
  stopReasons: tally(matched.map(r => stops.has(r.stopReason) ? r.stopReason : 'other')),
  malformed, conflicts
}, null, 2));
if (malformed || conflicts) process.exitCode = 1;

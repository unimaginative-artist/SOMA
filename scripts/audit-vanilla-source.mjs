// Static audit only: parse exported source without importing or starting SOMA.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { parse } = require('@babel/parser');
const workspace = path.resolve('Z:/SOMA-Enterprise');
const root = path.join(workspace, 'source');
const originalRoot = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(fs.readFileSync(path.join(workspace, 'source-manifest.json'), 'utf8'));
if (manifest.status !== 'vanilla_source_baseline_not_qualified') throw new Error('Source export is not finalized.');
const code = manifest.files.filter(item => /\.(?:[cm]?js|jsx|tsx?)$/.test(item.sourceRelativePath));
const packages = new Set();
for (const item of manifest.files.filter(item => item.sourceRelativePath.endsWith('package.json'))) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, item.sourceRelativePath), 'utf8'));
  for (const group of ['dependencies', 'devDependencies', 'optionalDependencies']) for (const name of Object.keys(pkg[group] || {})) packages.add(name);
}
const syntaxFailures = [], missing = [], undeclared = new Map(), graph = new Map();
let dynamicImports = 0;
const normalized = file => path.relative(root, file).split(path.sep).join('/');
function resolveLocal(from, specifier) {
  const bare = specifier.split('?')[0].split('#')[0];
  const base = bare.startsWith('@/') ? path.join(root, 'frontend/apps/command-bridge', bare.slice(2)) : path.resolve(path.dirname(from), bare);
  const candidates = [base, ...['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.json'].map(ext => base + ext), ...['index.js', 'index.ts', 'index.tsx'].map(name => path.join(base, name))];
  return candidates.find(candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
}
for (const item of code) {
  const relative = item.sourceRelativePath, file = path.join(root, relative);
  const text = fs.readFileSync(file, 'utf8');
  let ast;
  try {
    ast = parse(text, { sourceType: 'unambiguous', allowReturnOutsideFunction: true, plugins: ['jsx', 'decorators-legacy', ...( /\.tsx?$/.test(file) ? ['typescript'] : [])] });
  } catch (error) {
    syntaxFailures.push({ path: relative, line: error.loc?.line, reason: error.reasonCode || 'parse_failed' });
    continue;
  }
  const specs = [];
  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration'].includes(node.type) && node.source?.value) specs.push({ value: node.source.value, line: node.loc?.start.line, kind: 'static' });
    if (node.type === 'CallExpression' && (node.callee?.type === 'Import' || node.callee?.name === 'require')) {
      if (node.arguments?.[0]?.type === 'StringLiteral') specs.push({ value: node.arguments[0].value, line: node.loc?.start.line, kind: node.callee?.type === 'Import' ? 'literal_dynamic' : 'require' });
      else dynamicImports++;
    }
    for (const [key, value] of Object.entries(node)) {
      if (['loc', 'start', 'end', 'comments', 'tokens'].includes(key)) continue;
      if (Array.isArray(value)) value.forEach(walk); else if (value && typeof value === 'object') walk(value);
    }
  }
  walk(ast.program);
  const edges = [];
  for (const spec of specs) {
    if (!spec.value) continue; // Test mocks can contain require(''); it is not a package.
    if (spec.value.startsWith('.') || spec.value.startsWith('@/')) {
      const resolved = resolveLocal(file, spec.value);
      if (resolved) edges.push(normalized(resolved));
      else {
        const specifier = spec.value.split('?')[0].split('#')[0];
        const originalBase = specifier.startsWith('@/') ? path.join(originalRoot,'frontend/apps/command-bridge',specifier.slice(2)) : path.resolve(originalRoot,path.dirname(relative),specifier);
        const availableInOriginal = [originalBase,...['.js','.mjs','.cjs','.jsx','.ts','.tsx','.json'].map(ext=>originalBase+ext),...['index.js','index.ts','index.tsx'].map(name=>path.join(originalBase,name))].some(candidate=>fs.existsSync(candidate)&&fs.statSync(candidate).isFile());
        missing.push({ path: relative, specifier: spec.value, line: spec.line, kind: spec.kind, availableInOriginal });
      }
    } else if (!spec.value.startsWith('node:') && !require('node:module').builtinModules.includes(spec.value)) {
      const name = spec.value.startsWith('@') ? spec.value.split('/').slice(0, 2).join('/') : spec.value.split('/')[0];
      if (!packages.has(name)) {
        const entries = undeclared.get(name) || []; entries.push(relative); undeclared.set(name, entries);
      }
    }
  }
  graph.set(relative, edges);
}
const visited = new Set(), queue = ['launcher_ULTRA.mjs'];
while (queue.length) {
  const next = queue.pop(); if (visited.has(next)) continue; visited.add(next);
  queue.push(...(graph.get(next) || []));
}
const report = {
  type: 'static_source_inventory_not_runtime_qualification',
  filesParsed: code.length - syntaxFailures.length, filesAttempted: code.length,
  syntaxFailures, missingLocalImports: missing,
  launcherReachableFiles: visited.size,
  launcherReachableSyntaxFailures: syntaxFailures.filter(item => visited.has(item.path)),
  launcherReachableMissingLocalImports: missing.filter(item => visited.has(item.path)),
  undeclaredPackages: [...undeclared].map(([name, files]) => ({name, files: [...new Set(files)]})),
  nonLiteralLoadSites: dynamicImports,
  limits: ['Source parsed, never imported or executed.', 'Package declarations are inventoried across manifests, not installed/resolved dependencies.', 'Literal graph includes optional imports and test references; variable loads and file reads require runtime/path review.', 'No actual model, tool, UI build, or server startup was exercised.']
};
fs.writeFileSync(path.join(workspace, '.verification/source-audit.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({filesParsed: report.filesParsed, filesAttempted: code.length, syntaxFailures: syntaxFailures.length, missingLocalImports: missing.length, launcherReachableFiles: visited.size, launcherReachableSyntaxFailures: report.launcherReachableSyntaxFailures.length, launcherReachableMissingLocalImports: report.launcherReachableMissingLocalImports.length, undeclaredPackages: undeclared.size, nonLiteralLoadSites: dynamicImports}, null, 2));

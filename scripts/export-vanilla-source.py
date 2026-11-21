"""Export the reviewed vanilla source plan, never a recursive installation copy.

Usage: python scripts/export-vanilla-source.py [--apply]
Builds its source inventory and records it under data/security-audit/vanilla-export.
Credential screening omits values; suspected files are excluded, never rewritten blindly.
"""
import argparse
import collections
import hashlib
import json
import os
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TARGET = Path('Z:/SOMA-Enterprise')
EVIDENCE = ROOT / 'data/security-audit/vanilla-export'


def inventory():
    tops = 'core arbiters server cognitive shared adapters capabilities agents tools plugins microagents workers daemons cli cluster appendages frontend electron healing transmitters expertises backend src cognitive-memory cognitive-terminal pulse-terminal tests config scripts asi'.split()
    extensions = {'.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.css', '.scss', '.html', '.svg', '.wgsl', '.glsl'}
    excluded = {'node_modules', 'data', 'logs', 'uploads', 'screenshots', 'photos', 'images', 'generated', 'training-data', 'models', 'vendor', 'research', '__pycache__', 'backups', 'backup', 'coverage', 'test-results'}
    files = []
    for top in tops:
        for current, directories, names in os.walk(ROOT / top, followlinks=False):
            def skip_directory(name):
                relative = (Path(current) / name).relative_to(ROOT).as_posix()
                # server/research is maintained application code, unlike the root research corpus.
                omitted = name in excluded and relative != 'server/research'
                return name.startswith(('.', 'dist', 'build', 'release', 'temp', 'tmp')) or omitted or relative in {'asi/provenance', 'asi/asi'} or name.endswith('_repo') or (Path(current) / name).is_symlink()
            directories[:] = sorted(name for name in directories if not skip_directory(name))
            for name in sorted(names):
                item = Path(current) / name
                relative = item.relative_to(ROOT).as_posix()
                if item.is_symlink() or name.startswith('.') or item.stat().st_size > 2 * 1024 * 1024:
                    continue
                if not (item.suffix.lower() in extensions or name in {'package.json', 'tsconfig.json', 'tsconfig.node.json', 'jsconfig.json'} or top == 'expertises' and name == 'expertise.json'):
                    continue
                if re.search(r'(?:^|/)(?:temp[-_]|test_target|existing-fixture|DREAM_JOURNAL|kevin_watcher_config)', relative, re.I) or relative in {'scripts/export-vanilla-source.py', 'scripts/audit-vanilla-source.mjs', 'tests/vanilla-source-export.test.py'}:
                    continue
                files.append({'path': relative, 'bytes': item.stat().st_size})
    # These literal dependencies sit outside the main source directories. Keep
    # their source, never the runtime journal or the separate MAX/Studio apps.
    extras = ['update-journal.mjs', 'SOMArbiterV2_TriBrain.js', 'chemistry/StoichiometryEngine.js', 'chemistry/PeriodicTable.js', 'a cognitive terminal/server/MCPToolManager.cjs', 'frontend/apps/command-bridge/data/kevinQuotes.js', 'frontend/apps/command-bridge/data/marketplaceData.js']
    for name in ['launcher_ULTRA.mjs', 'vite.config.js', 'tailwind.config.js', 'postcss.config.js', 'package.json', 'package-lock.json', 'LICENSE', *extras]:
        if (ROOT / name).is_file():
            files.append({'path': name, 'bytes': (ROOT / name).stat().st_size})
    plan = {'files': files, 'summary': {'files': len(files), 'bytes': sum(item['bytes'] for item in files)}}
    EVIDENCE.mkdir(parents=True, exist_ok=True)
    (EVIDENCE / 'copy-plan.json').write_text(json.dumps(plan, indent=2) + '\n', encoding='utf-8')
    return plan


def digest(value):
    return hashlib.sha256(value).hexdigest()


def screen(relative, text):
    patterns = {
        'provider_token': r'(?<![A-Za-z0-9])(?:sk-(?:proj-)?[A-Za-z0-9_-]{24,}|AIza[0-9A-Za-z_-]{30,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|xox[baprs]-[0-9A-Za-z-]{20,})',
        'private_key': r'-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----',
        'credential_assignment': r'''(?im)(?:api[_-]?key|api[_-]?secret|client[_-]?secret|access[_-]?token|auth[_-]?token|password|app[_-]?password)\s*[:=]\s*['"]([^'"\r\n]{16,})['"]''',
    }
    findings = []
    for kind, pattern in patterns.items():
        for match in re.finditer(pattern, text):
            if kind == 'credential_assignment':
                value = match.group(1)
                if not re.fullmatch(r'[A-Za-z0-9_+/=.!@#$%^&*():-]+', value):
                    continue
                if re.search(r'test|example|placeholder|your|mock|dummy|fake|change|password|process|secret|token|none|null|undefined|assert|encrypted|fixture|missing|key_|key-|not-|wrong|invalid|redacted', value, re.I):
                    continue
            findings.append({'path': relative, 'kind': kind, 'line': text[:match.start()].count('\n') + 1})
    return findings


def prepare():
    plan = inventory()
    prepared, findings, personal = [], [], []
    for item in plan['files']:
        relative = item['path']
        source = ROOT / relative
        if not source.is_relative_to(ROOT) or source.is_symlink():
            raise ValueError('Invalid source path')
        original = source.read_bytes()
        text = original.decode('utf-8', errors='replace')
        hits = screen(relative, text)
        findings.extend(hits)
        if hits:
            continue
        if re.search(r'C:[\\/]+Users[\\/]+owner|192\.168\.1\.|\b(?:Owner|operator)\b', text, re.I):
            personal.append(relative)
        changes = []
        if relative == 'package.json':
            package = json.loads(text)
            package['private'] = True
            # Keep dependency declarations and lock compatibility. Do not carry
            # personal launch/restart/kill scripts into the vanilla baseline.
            package['scripts'] = {'build': 'vite build'}
            text = json.dumps(package, indent=2) + '\n'
            changes.append('Remove personal launch/kill/publish scripts; mark private.')
        elif relative == 'core/BeingKernel.js':
            text = text.replace("operator: 'Owner (operator)'", "operator: process.env.SOMA_OWNER_NAME || 'User'")
            text = re.sub(r"homeBase: '[^'\r\n]+'", 'homeBase: process.cwd()', text, count=1)
            text = text.replace('Trust & Bonding with Owner', 'Trust & Bonding context')
            changes.append('Generic unprovisioned owner and installation-relative home.')
        elif relative == 'core/SomaConfig.js':
            text = re.sub(r'graphifyPath: "[^"\r\n]+"', 'graphifyPath: process.env.SOMA_GRAPHIFY_PATH || null', text, count=1)
            changes.append('Remove personal Graphify executable path.')
        elif relative == 'core/SomaBeingKernel.js':
            text = text.replace("relationshipToOwner: 'Owner is my creator and long-term partner, not a customer.'", "relationshipToOwner: 'No operator relationship has been established yet.'")
            text = text.replace("owner: { id: 'owner', displayName: 'Owner', role: 'creator_and_partner', familiarity: 1 }", "// No owner identity or familiarity is seeded in the vanilla baseline.")
            changes.append('Remove seeded personal relationship and owner identity; retain continuity engine.')
        elif relative == 'core/ConversationVoice.js':
            text = text.replace('You are talking with Owner (operator), your creator and long-term collaborator. Speak as familiar partners, not a company serving a customer.', 'You are talking with the authorized operator. Do not assume a personal relationship or shared history without retrieved context.')
            text = text.replace('do not assume they are Owner or that you have a shared private history', 'do not assume a shared private history')
            text = text.replace('If Owner says', 'If the user says')
            changes.append('Retain voice/style rules without asserting personal history.')
        elif relative == 'core/LiveConversationalAgent.js':
            text = text.replace("You are running on Owner's computer to execute real tasks directly.", 'You operate within this installation and its explicitly authorized tools and paths.')
            text = text.replace('When Owner refers to "MAX" or "max folder", use list_files with directory "MAX" or read_file with path "MAX/...".', 'Resolve project names using configured authorized workspace paths; do not assume a personal MAX installation exists.')
            changes.append('Remove personal machine and MAX-directory prompt assumptions.')
        elif relative == 'core/ConstitutionalCore.js':
            text = text.replace('Serve Owner/Max-owned SOMA goals without bypassing human override.', 'Serve explicitly authorized SOMA goals without bypassing human override.')
            changes.append('Generalize owner directive while retaining human override and safety checks.')
        elif relative == 'arbiters/SOMArbiterV2_QuadBrain.js':
            text = text.replace('unless Owner explicitly asks', 'unless the user explicitly asks')
            changes.append('Keep lobe personas and reasoning style; generalize named-user instruction.')
        elif relative == 'server/axis/AxisProfileStore.js':
            text = text.replace("profile.name || 'Owner'", "profile.name || 'User'")
            changes.append('Generic unconfigured profile display name.')
        elif relative == 'frontend/apps/command-bridge/panels/Studio/constants.ts':
            text = text.replace("name: 'Owner'", "name: 'User'")
            text = text.replace("bio: 'Building SOMA as an AI-first command bridge, trading lab, creative engine, and personal operating layer.'", "bio: ''")
            text = text.replace("manifesto: 'Build useful systems. Help people. Make the work real.'", "manifesto: ''")
            text = text.replace("timezone: 'America/New_York'", "timezone: 'UTC'")
            text = re.sub(r"coverImage: '[^']+'", "coverImage: ''", text, count=1)
            text = re.sub(r'export const MOCK_PORTFOLIO: PortfolioItem\[\] = \[[\s\S]*?\n\];', 'export const MOCK_PORTFOLIO: PortfolioItem[] = [];', text, count=1)
            changes.append('Remove personal default profile and fabricated portfolio seed.')
        elif relative == 'frontend/apps/command-bridge/data/marketplaceData.js':
            text = 'export const MARKETPLACE_DATA = [];\n'
            changes.append('Empty unverified installed-component catalog; no installation claims seeded.')
        elif relative == 'launcher_ULTRA.mjs':
            text = re.sub(r"const studioMobilePath = '[^'\r\n]+';", 'const studioMobilePath = process.env.SOMA_STUDIO_MOBILE_PATH || null;', text, count=1)
            text = text.replace('if (fs.existsSync(studioMobilePath))', 'if (studioMobilePath && fs.existsSync(studioMobilePath))')
            changes.append('Remove personal external Studio directory mount.')
        elif relative == 'frontend/package.json':
            package = json.loads(text)
            package['private'] = True
            package['scripts'] = {'build': 'vite build'}
            text = json.dumps(package, indent=2) + '\n'
            changes.append('Build-only frontend scripts; no accidental proxy to personal backend.')
        exported = text.encode('utf-8') if changes else original
        prepared.append((relative, exported, {'sourceRelativePath': relative, 'destination': 'source/' + relative,
            'sourceSha256': digest(original), 'sha256': digest(exported), 'bytes': len(exported), 'transformations': changes}))
    return plan, prepared, findings, personal


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--apply', action='store_true')
    parser.add_argument('--supplement', action='store_true', help='Add omitted source to the verified baseline without overwriting its edits.')
    args = parser.parse_args()
    plan, prepared, findings, personal = prepare()
    screening = {'candidateFindings': findings, 'personalReferenceFiles': personal,
        'notes': 'Candidate files excluded. Values omitted. Heuristics are not proof of absence; path/identity references still need review.'}
    (EVIDENCE / 'screening.json').write_text(json.dumps(screening, indent=2) + '\n', encoding='utf-8')
    summary = {'mode': 'apply' if args.apply else 'preview', 'plannedFiles': len(plan['files']),
        'selectedFiles': len(prepared), 'bytes': sum(len(data) for _, data, _ in prepared),
        'excludedCandidateFiles': sorted({hit['path'] for hit in findings}),
        'personalReferenceFilesNeedingReview': len(personal),
        'byArea': dict(collections.Counter(name.split('/')[0] for name, _, _ in prepared))}
    if args.apply:
        old = json.loads((TARGET / 'source-manifest.json').read_text(encoding='utf-8'))
        if old['status'] != 'development_foundation_only' and not (args.supplement and old['status'] == 'vanilla_source_baseline_not_qualified'):
            raise ValueError('Destination has advanced beyond the initial foundation; refusing overwrite.')
        existing_allowed = {'source/package.json'} | {entry['destination'] for entry in old['files']}
        prior_entries = {entry['destination']: entry for entry in old['files']}
        selected_destinations = {'source/' + name for name, _, _ in prepared}
        if args.supplement and any(not entry.get('generated') and entry['destination'] not in selected_destinations for entry in old['files']):
            raise ValueError('Supplement would drop an already promoted source file; refusing manifest change.')
        for entry in old['files']:
            if digest((TARGET / entry['destination']).read_bytes()) != entry['sha256']:
                raise ValueError('Foundation source was edited; refusing overwrite.')
        # Preflight the entire set before writing anything. Never overwrite later work.
        for name, data, _ in prepared:
            destination = TARGET / 'source' / name
            exact_existing = args.supplement and destination.is_file() and digest(destination.read_bytes()) == digest(data)
            if destination.is_symlink() or destination.exists() and 'source/' + name not in existing_allowed and not exact_existing:
                raise ValueError('Destination already exists: ' + name)
            if args.supplement and destination.exists() and not exact_existing:
                raise ValueError('Source/destination changed since export; refusing overwrite: ' + name)
        if not args.supplement:
            (TARGET / '.verification' / 'initial-source-manifest.json').write_text(json.dumps(old, indent=2) + '\n', encoding='utf-8')
        for name, data, _ in prepared:
            destination = TARGET / 'source' / name
            if args.supplement and destination.exists():
                continue
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_bytes(data)
            if digest(destination.read_bytes()) != digest(data):
                raise ValueError('Readback mismatch: ' + name)
        manifest = {**old, 'formatVersion': 2, 'status': 'vanilla_source_baseline_not_qualified',
            'files': [entry for _, _, entry in prepared] + [entry for entry in old['files'] if entry.get('generated')], 'excludedCredentialCandidates': sorted({hit['path'] for hit in findings}),
            'personalReferencesRequireReview': personal,
            'runtimeStarted': False, 'dependenciesInstalled': False,
            'notes': 'Source snapshot, not a clean release, runnable qualification, or proof that every module is portable.'}
        (TARGET / 'source-manifest.json').write_text(json.dumps(manifest, indent=2) + '\n', encoding='utf-8')
        (TARGET / '.verification' / 'source-screening.json').write_text(json.dumps(screening, indent=2) + '\n', encoding='utf-8')
        (TARGET / '.verification' / 'source-export.json').write_text(json.dumps(summary, indent=2) + '\n', encoding='utf-8')
    print(json.dumps(summary, indent=2))


if __name__ == '__main__':
    main()

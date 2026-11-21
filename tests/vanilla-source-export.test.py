"""Fixture-only checks for preventing personal-state export or edited-source overwrite."""
import contextlib
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('vanilla_export', Path(__file__).resolve().parents[1] / 'scripts/export-vanilla-source.py')
exporter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(exporter)


class ExportBoundaryTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='soma-export-boundary-')
        self.base = Path(self.temporary.name).resolve()
        self.source = self.base / 'personal'
        self.target = self.base / 'enterprise'
        self.evidence = self.base / 'evidence'
        self.source.mkdir()
        (self.target / 'source').mkdir(parents=True)
        (self.target / '.verification').mkdir()
        (self.target / 'source/package.json').write_text('{"type":"module"}')
        (self.target / 'source-manifest.json').write_text(json.dumps({'status':'development_foundation_only','files':[]}))
        self.scope = patch.multiple(exporter, ROOT=self.source, TARGET=self.target, EVIDENCE=self.evidence)
        self.scope.start()

    def tearDown(self):
        self.scope.stop()
        # TemporaryDirectory owns the explicitly created absolute fixture directory.
        self.temporary.cleanup()

    def put(self, name, content='export const fixture = true;'):
        file = self.source / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(content, encoding='utf-8')

    def invoke(self, *args):
        with patch('sys.argv', ['export-vanilla-source.py', *args]), contextlib.redirect_stdout(io.StringIO()):
            exporter.main()

    def test_real_source_survives_while_state_builds_and_private_files_are_excluded(self):
        included=['core/Engine.js','server/research/ReferenceLibrary.js','appendages/provenance/observer.py','asi/core/Brain.cjs']
        excluded=['.soma/vault.js','SOMA/memory.js','config/api-keys.env','config/owner.json','server/data/state.js','frontend/dist-candidate/assets/chunk.js','asi/provenance/event.js','asi/asi/core/Clone.cjs','server/some_repo/index.js','core/private.sqlite','scripts/export-vanilla-source.py','scripts/audit-vanilla-source.mjs','tests/vanilla-source-export.test.py']
        for name in included + excluded:
            self.put(name)
        names={item['path'] for item in exporter.inventory()['files']}
        self.assertTrue(set(included).issubset(names))
        self.assertTrue(set(excluded).isdisjoint(names))

    def test_candidate_value_never_reaches_destination_or_screening_report(self):
        synthetic='sk-'+('a7B9'*12)
        self.put('core/Unsafe.js', 'const key = "'+synthetic+'";')
        self.put('core/Safe.js')
        self.invoke('--apply')
        self.assertFalse((self.target/'source/core/Unsafe.js').exists())
        report=(self.target/'.verification/source-screening.json').read_text()
        self.assertNotIn(synthetic,report)
        self.assertIn('core/Unsafe.js',report)
        manifest=json.loads((self.target/'source-manifest.json').read_text())
        record=next(item for item in manifest['files'] if item['sourceRelativePath']=='core/Safe.js')
        persisted=(self.target/record['destination']).read_bytes()
        self.assertEqual(record['sha256'],hashlib.sha256(persisted).hexdigest())

    def test_supplement_refuses_to_overwrite_edited_destination(self):
        self.put('core/Engine.js')
        self.invoke('--apply')
        destination=self.target/'source/core/Engine.js'
        destination.write_text('export const enterpriseEdit = true;')
        original_manifest=(self.target/'source-manifest.json').read_bytes()
        self.put('core/New.js')
        with self.assertRaises(ValueError):
            self.invoke('--apply','--supplement')
        self.assertEqual(destination.read_text(),'export const enterpriseEdit = true;')
        self.assertFalse((self.target/'source/core/New.js').exists())
        self.assertEqual((self.target/'source-manifest.json').read_bytes(),original_manifest)

    def test_supplement_cannot_silently_drop_previously_promoted_files(self):
        self.put('core/Engine.js')
        self.invoke('--apply')
        (self.source/'core/Engine.js').unlink()
        original_manifest=(self.target/'source-manifest.json').read_bytes()
        with self.assertRaises(ValueError):
            self.invoke('--apply','--supplement')
        self.assertEqual((self.target/'source-manifest.json').read_bytes(),original_manifest)
        self.assertTrue((self.target/'source/core/Engine.js').is_file())


if __name__ == '__main__':
    unittest.main()

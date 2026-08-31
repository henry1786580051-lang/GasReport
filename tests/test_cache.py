import unittest
import json
import tempfile
import multiprocessing
from copy import deepcopy
from pathlib import Path
from unittest.mock import patch

from scripts.serve_gasreport import GasReportHandler
from scripts.generate_data import load_saved_overrides
from scripts.data_contract import validate_data
from scripts.local_store import LocalStore, RevisionConflict

FIXTURES = Path(__file__).parent / 'fixtures'


def snapshot():
    return json.loads((FIXTURES / 'snapshot.json').read_text())


def concurrent_save(path, ready, queue):
    ready.wait()
    try:
        LocalStore(Path(path)).save(snapshot(), 0)
        queue.put('saved')
    except RevisionConflict:
        queue.put('conflict')


class CacheValidationTests(unittest.TestCase):
    def test_old_tab_cannot_overwrite_new_algorithm_cache(self):
        with self.assertRaisesRegex(ValueError, '算法版本'):
            GasReportHandler.validate_data({'algorithmVersion': 4})

    def test_cache_requires_recalculation_inputs(self):
        data = snapshot()
        del data['calculationInputs']
        with self.assertRaises(ValueError):
            GasReportHandler.validate_data(data)
        data['calculationInputs'] = [{}]
        with self.assertRaises(ValueError):
            GasReportHandler.validate_data(data)

    def test_shared_contract_cases(self):
        valid = snapshot()
        validate_data(valid)
        for case in json.loads((FIXTURES / 'invalid-snapshots.json').read_text()):
            with self.subTest(case=case['name']):
                data = deepcopy(valid)
                parent = data
                for key in case['path'][:-1]:
                    parent = parent[key]
                parent[case['path'][-1]] = case['value']
                with self.assertRaises(ValueError):
                    validate_data(data)

    def test_stale_tab_cannot_overwrite_new_revision(self):
        with tempfile.TemporaryDirectory() as directory:
            store = LocalStore(Path(directory) / 'state.json')
            self.assertEqual(store.load()['revision'], 0)
            self.assertEqual(store.save(snapshot(), 0)['revision'], 1)
            newer = snapshot()
            newer['sourceWorkbook'] = 'synthetic-newer.xlsx'
            store.save(newer, 1)
            with self.assertRaises(RevisionConflict):
                store.save(snapshot(), 1)
            self.assertEqual(store.load()['data']['sourceWorkbook'], 'synthetic-newer.xlsx')

    def test_cross_process_saves_preserve_winner(self):
        context = multiprocessing.get_context('spawn')
        with tempfile.TemporaryDirectory() as directory:
            ready, queue = context.Barrier(2), context.Queue()
            path = str(Path(directory) / 'state.json')
            processes = [context.Process(target=concurrent_save, args=(path, ready, queue)) for _ in range(2)]
            for process in processes:
                process.start()
            for process in processes:
                process.join(15)
                self.assertEqual(process.exitcode, 0)
            self.assertEqual(sorted([queue.get(timeout=2), queue.get(timeout=2)]), ['conflict', 'saved'])
            self.assertEqual(LocalStore(Path(path)).load()['revision'], 1)
            queue.close()

    def test_failed_atomic_replace_keeps_original(self):
        with tempfile.TemporaryDirectory() as directory:
            store = LocalStore(Path(directory) / 'state.json')
            store.save(snapshot(), 0)
            before = store.path.read_bytes()
            with patch('scripts.local_store.os.replace', side_effect=OSError('injected write failure')):
                with self.assertRaises(OSError):
                    store.save(snapshot(), 1)
            self.assertEqual(store.path.read_bytes(), before)
            self.assertFalse(list(store.path.parent.glob('.gasreport-*')))

    def test_bad_current_cache_recovers_backup_with_new_revision(self):
        with tempfile.TemporaryDirectory() as directory:
            store = LocalStore(Path(directory) / 'state.json')
            store.save(snapshot(), 0)
            store.save(snapshot(), 1)
            store.path.write_text('{broken')
            restored = store.load()
            self.assertGreater(restored['revision'], 2)
            self.assertEqual(restored['data'], snapshot())
            self.assertTrue(restored['warning'])
            self.assertTrue(list(store.path.parent.glob('*.corrupt-*')))
            with self.assertRaises(RevisionConflict):
                store.save(snapshot(), 2)
            self.assertTrue(store.save(snapshot(), restored['revision'])['ok'])

    def test_bad_cache_without_backup_allows_reimport(self):
        with tempfile.TemporaryDirectory() as directory:
            store = LocalStore(Path(directory) / 'state.json')
            store.path.write_text(json.dumps({'storageVersion': 1, 'revision': 1, 'data': {'units': None}}))
            restored = store.load()
            self.assertIsNone(restored['data'])
            self.assertTrue(store.save(snapshot(), restored['revision'])['ok'])

    def test_legacy_corrections_are_preserved_in_private_store(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            legacy, data = root / 'data.js', snapshot()
            data['algorithmVersion'] = 5
            legacy.write_text('window.GAS_REPORT_DATA = ' + json.dumps(data) + ';')
            correction = dict(id='TEST-01', date='2026-01-02', unit='kg', recorded=49, corrected=39)
            (root / 'reading-corrections.json').write_text(json.dumps([correction]))
            result = LocalStore(root / 'state.json', legacy).load()
            self.assertEqual(result['data']['dataCorrections'], [correction])
            self.assertEqual(result['data']['algorithmVersion'], 5)
            self.assertEqual(legacy.read_text(), 'window.GAS_REPORT_DATA = ' + json.dumps(data) + ';')

    def test_offline_regeneration_preserves_decisions_without_evaluating_javascript(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'data.js'
            decisions = {'TEST|2026-01-02': {'action': 'baseline-reset', 'rawReading': 40}}
            path.write_text('window.GAS_REPORT_DATA = ' + json.dumps({'calculationOverrides': decisions}) + ';\n')
            self.assertEqual(load_saved_overrides(path), decisions)
            path.write_text('window.GAS_REPORT_DATA = null;\n')
            self.assertEqual(load_saved_overrides(path), {})
            path.write_text('unexpected script')
            with self.assertRaises(ValueError):
                load_saved_overrides(path)

    def test_bad_legacy_cache_does_not_block_reimport(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            legacy = root / 'data.js'
            original = 'window.GAS_REPORT_DATA = ' + '{broken;'
            legacy.write_text(original)
            store = LocalStore(root / 'state.json', legacy)
            restored = store.load()
            self.assertIsNone(restored['data'])
            self.assertTrue(restored['warning'])
            self.assertEqual(legacy.read_text(), original)
            self.assertTrue(store.save(snapshot(), restored['revision'])['ok'])

    def test_bad_private_corrections_do_not_block_valid_legacy_cache(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            data = snapshot()
            data['algorithmVersion'] = 5
            legacy = root / 'data.js'
            legacy.write_text('window.GAS_REPORT_DATA = ' + json.dumps(data) + ';')
            (root / 'reading-corrections.json').write_text('[null]')
            restored = LocalStore(root / 'state.json', legacy).load()
            self.assertEqual(restored['data'], data)
            self.assertTrue(restored['warning'])

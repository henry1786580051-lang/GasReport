import unittest
import json
import tempfile
import multiprocessing
from copy import deepcopy
from pathlib import Path
from unittest.mock import patch

from scripts.serve_gasreport import GasReportHandler
from scripts.generate_data import check_offline_update, load_saved_overrides
from scripts.data_contract import MODEL_FIELDS, validate_data
from scripts.local_store import LocalStore, RevisionConflict

FIXTURES = Path(__file__).parent / 'fixtures'


def snapshot():
    return json.loads((FIXTURES / 'snapshot.json').read_text())


def archived_inputs(year='2025'):
    archive = json.loads(json.dumps(snapshot()).replace('2026', year))
    archive['year'] = year
    del archive['daily'], archive['dataIssues']
    return archive


def with_config_history():
    data = snapshot()
    current = {key: data["gases"][0][key] for key in MODEL_FIELDS}
    versions = [dict(current, effectiveDate='2026-01-01', capacity=45), dict(current, effectiveDate='2026-01-02')]
    data['gases'][0]['configHistory'] = versions
    data['calculationInputs'][0]['gas']['configHistory'] = deepcopy(versions)
    return data


def concurrent_save(path, ready, queue):
    ready.wait()
    try:
        LocalStore(Path(path)).save(snapshot(), 0)
        queue.put('saved')
    except RevisionConflict:
        queue.put('conflict')


class CacheValidationTests(unittest.TestCase):
    def test_v5_and_v6_load_but_cannot_overwrite_v7(self):
        for version in [5, 6]:
            data = dict(snapshot(), algorithmVersion=version)
            validate_data(data, allow_legacy=True)
            with self.assertRaisesRegex(ValueError, '算法版本'):
                validate_data(data)

    def test_rollover_keeps_replay_inputs_and_confirmation(self):
        data = with_config_history()
        data['archives'] = [archived_inputs()]
        data['calculationOverrides']['TEST-01|2026-01-02'] = dict(action='reject-inference', rawReading=39)
        with tempfile.TemporaryDirectory() as directory:
            store = LocalStore(Path(directory) / 'state.json')
            store.save(data, 0)
            self.assertEqual(store.load()['data'], data)
            store.save(data, 1)
            store.path.write_text('{broken')
            self.assertEqual(store.load()['data'], data)

    def test_archive_must_be_replayable_unique_and_earlier(self):
        archive = archived_inputs()
        invalid = deepcopy(archive)
        invalid['calculationInputs'][0]['samples'] = []
        for bad in [None, [{}], [invalid], [archive, archive], [archived_inputs('2027')],
                    [dict(archive, year='2024')], [dict(archive, algorithmVersion=6)],
                    [dict(archive, daily=[])], [dict(archive, dataIssues=[])], [dict(archive, archives=[])]]:
            with self.subTest(archives=bad):
                with self.assertRaises(ValueError):
                    validate_data(dict(snapshot(), archives=bad))

    def test_configuration_history_is_consistent_and_ordered(self):
        for change in [dict(unit='psi'), dict(capacity=-1), dict(capacity=45), dict(effectiveDate='2026-01-01'),
                       dict(effectiveDate='2026-01-03'), dict(effectiveDate='invalid')]:
            data = with_config_history()
            for gas in [data['gases'][0], data['calculationInputs'][0]['gas']]:
                gas['configHistory'][1].update(change)
            with self.subTest(change=change):
                with self.assertRaises(ValueError):
                    validate_data(data)
        data = with_config_history()
        data['calculationInputs'][0]['gas']['configHistory'][0]['capacity'] = 31
        with self.assertRaises(ValueError):
            validate_data(data)

    def test_offline_update_never_discards_archive_or_rewrites_configuration(self):
        check_offline_update({}, snapshot())
        check_offline_update(snapshot(), snapshot())
        for saved in [with_config_history(), dict(snapshot(), archives=[archived_inputs()])]:
            with self.assertRaisesRegex(ValueError, '应用中导入'):
                check_offline_update(saved, snapshot())
        for change in [{'end': '2026-01-01'}, {'start': '2026-01-02'}, {'end': '2027-01-02'}]:
            incoming = snapshot()
            incoming['readingDateRange'].update(change)
            with self.assertRaisesRegex(ValueError, '应用中导入'):
                check_offline_update(snapshot(), incoming)
        incoming = snapshot()
        incoming['gases'][0]['capacity'] = 60
        with self.assertRaisesRegex(ValueError, '应用中导入'):
            check_offline_update(snapshot(), incoming)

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

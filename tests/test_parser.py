"""Cross-runtime workbook fixtures are synthetic tables, never production files."""
import json
import subprocess
import unittest
from pathlib import Path
from unittest.mock import patch

import openpyxl
from scripts import generate_data

ROOT = Path(__file__).resolve().parents[1]


def tables(identifier='TEST-01', unit='kg', capacity=50, values=None):
    return {
        'Reading Taken': [['Readings'], [None, None, None, '2026-01-01', '2026-01-02'], [1, unit, identifier, *(values or [10, 48])]],
        'Gas  Change': [['Operations'], [None, None, '2026-01-01', '2026-01-02'], [1, identifier, None, 1]],
        'S.G-FAB': [['Configuration'], [], [], [1, unit, identifier, capacity, None, None, None, None, 5]],
        'Cylinder Inventory': [['Inventory']],
    }


def parse(sheets, corrections=None):
    book = openpyxl.Workbook()
    book.remove(book.active)
    for name, rows in sheets.items():
        sheet = book.create_sheet(name)
        for row in rows:
            sheet.append(row)
    with patch.object(generate_data, 'WORKBOOK_PATH', Path('synthetic.xlsx')), patch.object(generate_data.openpyxl, 'load_workbook', return_value=book):
        try:
            python = generate_data.build_data(reading_corrections=corrections)
        except ValueError as error:
            python = {'error': str(error)}
    node = subprocess.run(['node', str(ROOT / 'tests/run_ledger.cjs')], input=json.dumps({'sheets': sheets, 'corrections': corrections or []}), capture_output=True, text=True, check=True, cwd=ROOT)
    return python, json.loads(node.stdout)


class ParserTests(unittest.TestCase):
    def consistent(self, sheets, corrections=None):
        python, javascript = parse(sheets, corrections)
        self.assertNotIn('error', python)
        self.assertNotIn('error', javascript)
        for key in ['algorithmVersion', 'gases', 'daily', 'inventory', 'dataIssues', 'sourceIssues', 'dataCorrections', 'calculationInputs', 'readingDateRange']:
            self.assertEqual(python[key], javascript[key], key)
        return python

    def test_negative_balance_alert_is_derived_not_archived_as_source_data(self):
        data = self.consistent(tables(values=[2, 55]))
        self.assertIsNone(data['daily'][0]['consumption'])
        self.assertEqual(data['daily'][0]['signedBalance'], -3)
        self.assertIn('negative-balance', [item['type'] for item in data['dataIssues']])
        self.assertNotIn('negative-balance', [item['type'] for item in data['sourceIssues']])

    def test_operation_identity_not_number_controls_quantity(self):
        sheets = tables()
        sheets['Gas  Change'][2] = [1, 'TEST-OTHER', None, 2]
        data = self.consistent(sheets)
        self.assertEqual(data['daily'][0]['consumption'], 12)
        self.assertEqual(data['daily'][0]['change'], 1)
        self.assertTrue(any(item['type'] == 'schema-mismatch' for item in data['dataIssues']))

    def test_reordered_operation_number_preserves_right_gas(self):
        sheets = tables()
        sheets['Gas  Change'][2][0] = 2
        self.assertEqual(self.consistent(sheets)['daily'][0]['consumption'], 12)

    def test_liquid_operation_annotation_does_not_hide_fill(self):
        sheets = tables('TEST-LIQUID', 't', None, [10, 12])
        sheets['Gas  Change'][2] = [1, 'TEST-LIQUID 液氮充装量', None, 3]
        data = self.consistent(sheets)
        self.assertEqual(data['daily'][0]['change'], 3)
        self.assertEqual(data['daily'][0]['consumption'], 1)

    def test_mixed_case_pressure_only_rule_is_preserved(self):
        sheets = tables('SiF4-GC-01', 'psi', 50, [110, 100])
        sheets['S.G-FAB'][3][1] = 'kg'
        sheets['Gas  Change'][2][3] = None
        data = self.consistent(sheets)
        self.assertEqual(data['gases'][0]['latestStatus']['status'], 'critical')
        self.assertEqual(data['gases'][0]['remains'], 150)
        self.assertIsNone(data['gases'][0]['latestStatus']['usablePercent'])

    def test_unresolved_units_do_not_produce_a_false_normal_status(self):
        sheets = tables('TEST-01', 'psi', 50, [110, 100])
        sheets['S.G-FAB'][3][1] = 'kg'
        sheets['Gas  Change'][2][3] = None
        data = self.consistent(sheets)
        self.assertEqual(data['gases'][0]['latestStatus']['status'], 'none')
        self.assertTrue(any(item['type'] == 'unit-mismatch' for item in data['dataIssues']))

    def test_text_numbers_units_and_dates_share_normalization(self):
        sheets = tables()
        sheets['Reading Taken'][1][3:] = ['2026/1/1', '2026/1/2']
        sheets['Reading Taken'][2] = ['1', 'KG', 'TEST-01', '10', '48']
        sheets['Gas  Change'][2] = ['1', 'test-01', None, '1']
        data = self.consistent(sheets)
        self.assertEqual(data['daily'][0]['consumption'], 12)

    def test_duplicate_ids_and_dates_are_rejected(self):
        for sheet in ['Reading Taken', 'Gas  Change', 'S.G-FAB']:
            sheets = tables()
            sheets[sheet].append(sheets[sheet][-1][:])
            for result in parse(sheets):
                self.assertIn('error', result)
        sheets = tables()
        sheets['Reading Taken'][1][4] = '2026-01-01'
        for result in parse(sheets):
            self.assertIn('error', result)

    def test_missing_gas_identity_never_falls_back_to_number(self):
        sheets = tables()
        sheets['Gas  Change'][2][1] = None
        for result in parse(sheets):
            self.assertIn('error', result)

    def test_missing_initial_baseline_remains_unknown(self):
        sheets = tables(values=[None, 39])
        sheets['Gas  Change'][2][3] = None
        data = self.consistent(sheets)
        self.assertIsNone(data['daily'][0]['consumption'])

    def test_invalid_operation_quantities_cannot_be_imported(self):
        for unit, capacity, quantity in [('kg', 50, .5), ('kg', 50, -1), ('t', None, -2)]:
            sheets = tables(unit=unit, capacity=capacity, values=[10, 5])
            sheets['Gas  Change'][2][3] = quantity
            for result in parse(sheets):
                self.assertIn('error', result)
                self.assertIn('数量', result['error'])

    def test_operation_identity_without_number_and_single_space_tab(self):
        sheets = tables()
        sheets['Gas Change'] = sheets.pop('Gas  Change')
        sheets['Gas Change'][2] = [None, 'TEST-01', None, 2]
        result = self.consistent(sheets)
        self.assertEqual(result['daily'][0]['consumption'], 62)
        self.assertEqual(result['daily'][0]['change'], 2)

    def test_text_operation_quantity_cannot_silently_become_zero(self):
        sheets = tables()
        sheets['Gas  Change'][2][3] = '???'
        for result in parse(sheets):
            self.assertIn('数量', result['error'])

    def test_partial_trailing_column_is_flagged_with_last_complete_day(self):
        sheets = tables()
        rows = sheets['Reading Taken']
        rows[1].append('2026-01-03')
        rows[2].append(47)
        rows.extend([[2, 'kg', 'TEST-B', 35, 32], [3, 'kg', 'TEST-C', 40, 39]])
        result = self.consistent(sheets)
        self.assertEqual(result['readingDateRange']['end'], '2026-01-02')
        self.assertTrue(any(x['type']=='partial-dates' and '2026-01-03' in x['message']
                            for x in result['sourceIssues']))

    def test_private_correction_is_applied_without_changing_raw_reading(self):
        sheets = tables(values=[40, 49])
        sheets['Gas  Change'][2][3] = None
        correction = dict(id='TEST-01', date='2026-01-02', unit='kg', recorded=49, corrected=39)
        data = self.consistent(sheets, [correction])
        self.assertEqual(data['daily'][0]['rawReading'], 49)
        self.assertEqual(data['daily'][0]['reading'], 39)
        self.assertEqual(data['daily'][0]['consumption'], 1)
        self.assertTrue(data['dataCorrections'][0]['applied'])

    def test_changed_unit_invalidates_private_reading_correction(self):
        sheets = tables(unit='psi', capacity=100, values=[40, 49])
        sheets['Gas  Change'][2][3] = None
        correction = dict(id='TEST-01', date='2026-01-02', unit='kg', recorded=49, corrected=39)
        data = self.consistent(sheets, [correction])
        self.assertEqual(data['daily'][0]['reading'], 49)
        self.assertTrue(any(item['type'] == 'reading-correction-stale' for item in data['dataIssues']))

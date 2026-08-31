from datetime import datetime
import unittest
from openpyxl import Workbook

from scripts.formula_quality import inspect_formula_quality


class FormulaQualityTests(unittest.TestCase):
    def setUp(self):
        self.book = Workbook()
        self.book.remove(self.book.active)
        self.dates = ['2026-01-01', '2026-01-02']
        self.gases = [dict(no=1, id='TEST-01')]
        for name in ['Reading Taken', 'Gas  Change', 'Daily Consumtion', 'S.G-FAB']:
            sheet = self.book.create_sheet(name)
            sheet['A3'] = 1
            sheet['C3'] = 'TEST-01'
            sheet['D2'], sheet['E2'] = datetime(2026, 1, 1), datetime(2026, 1, 2)
        self.sheet = self.book['Daily Consumtion']
        self.book['Gas  Change']['B3'] = 'TEST-01'
        self.sheet['E3'] = "='Reading Taken'!D3-'Reading Taken'!E3+'Gas  Change'!E3*'S.G-FAB'!$D$3"

    def test_valid_formula_has_no_warning(self):
        self.assertEqual(inspect_formula_quality(self.book, self.dates, self.gases), [])

    def test_wrong_operation_day_is_detected(self):
        self.sheet['E3'] = self.sheet['E3'].value.replace("Change'!E3", "Change'!D3")
        issue = inspect_formula_quality(self.book, self.dates, self.gases)[0]
        self.assertEqual(issue['type'], 'formula-mismatch')
        self.assertEqual(issue['cells'], ['E3'])

    def test_wrong_gas_with_same_number_is_detected(self):
        self.book['Gas  Change']['B3'] = 'TEST-02'
        self.assertEqual(inspect_formula_quality(self.book, self.dates, self.gases)[0]['type'], 'formula-mismatch')

    def test_wrong_capacity_column_is_detected(self):
        self.sheet['E3'] = self.sheet['E3'].value.replace('$D$3', '$E$3')
        self.assertEqual(inspect_formula_quality(self.book, self.dates, self.gases)[0]['type'], 'formula-mismatch')

    def test_missing_and_cached_numeric_cells_are_not_trusted(self):
        for value in [None, 42, '#REF!']:
            self.sheet['E3'] = value
            self.assertEqual(inspect_formula_quality(self.book, self.dates, self.gases)[0]['type'], 'formula-missing')

    def test_absent_formula_sheet_does_not_block_import(self):
        self.book.remove(self.sheet)
        self.assertEqual(inspect_formula_quality(self.book, self.dates, self.gases)[0]['count'], 1)

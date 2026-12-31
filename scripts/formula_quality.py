"""Validate source formula references without evaluating or trusting cached totals."""
import re
from openpyxl.utils.cell import column_index_from_string
try:
    from .workbook_model import as_date, as_number, normalized_id, normalized_change_id
except ImportError:
    from workbook_model import as_date, as_number, normalized_id, normalized_change_id


def inspect_formula_quality(workbook, dates, gases):
    sheet = workbook['Daily Consumtion'] if 'Daily Consumtion' in workbook.sheetnames else None
    iso = lambda value: as_date(value).isoformat() if as_date(value) else None
    columns = {iso(sheet.cell(2, c).value): c for c in range(1, sheet.max_column + 1)} if sheet else {}
    rows = {as_number(sheet.cell(r, 1).value): r for r in range(3, sheet.max_row + 1)} if sheet else {}
    refs = re.compile(r"'(Reading Taken|Gas {1,2}Change|S\.G-FAB)'!\$?([A-Z]+)\$?(\d+)")
    issues = []
    for index in range(1, len(dates)):
        day, previous = dates[index], dates[index - 1]
        missing, invalid, examples = 0, 0, []
        for gas in gases:
            row, col = rows.get(gas['no']), columns.get(day)
            cell = sheet.cell(row, col) if sheet and row and col else None
            formula = cell.value if cell else None
            if not isinstance(formula, str) or not formula.startswith('='):
                missing += 1
                continue
            matches = refs.findall(formula)
            bad = not matches
            for name, letters, number in matches:
                if name not in workbook.sheetnames:
                    bad = True
                    continue
                target = workbook[name]
                r, c = int(number), column_index_from_string(letters)
                if name == 'Reading Taken':
                    bad |= as_number(target.cell(r, 1).value) != gas['no'] or normalized_id(target.cell(r, 3).value) != normalized_id(gas['id']) or iso(target.cell(2, c).value) not in [previous, day]
                elif name in ('Gas  Change', 'Gas Change'):
                    bad |= as_number(target.cell(r, 1).value) != gas['no'] or normalized_change_id(target.cell(r, 2).value) != normalized_id(gas['id']) or iso(target.cell(2, c).value) != day
                else:
                    bad |= c not in [4, 9] or normalized_id(target.cell(r, 3).value) != normalized_id(gas['id'])
            if bad:
                invalid += 1
                if len(examples) < 3:
                    examples.append(cell.coordinate)
        for kind, count in [('formula-missing', missing), ('formula-mismatch', invalid)]:
            if count:
                detail = '缺少公式' if kind == 'formula-missing' else '公式引用日期、气体或容量位置不匹配'
                issues.append(dict(type=kind, severity='warning', no=0, id='Excel 公式', date=day, unit='',
                                   message=f'Daily Consumtion 有 {count} 项{detail}，应用已使用原始读数独立复算。',
                                   count=count, cells=examples if kind == 'formula-mismatch' else []))
    return issues

"""Shared cell and identifier normalization for parsing and formula audits."""
import math
import re
from datetime import date, datetime

from openpyxl.utils.datetime import from_excel


def as_date(value):
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    if isinstance(value, str):
        match = re.match(r"^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T].*)?$", value.strip())
        if match:
            try:
                return date(*map(int, match.groups()))
            except ValueError:
                return None
    if type(value) in (float, int) and math.isfinite(value):
        try:
            parsed = from_excel(value)
            return parsed.date() if isinstance(parsed, datetime) else None
        except (ValueError, OverflowError):
            return None
    return None


def as_number(value):
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float, str)):
        try:
            parsed = float(value)
            return parsed if math.isfinite(parsed) else None
        except ValueError:
            pass
    return None


def clean_text(value):
    return '' if value is None else str(value).strip()


def normalized_id(value):
    return ''.join(clean_text(value).upper().replace('％', '%').split())


def normalize_unit(value):
    unit = clean_text(value).replace('³', '3')
    return {'kg': 'kg', 'psi': 'psi', 't': 't', 'm3': 'm3', 'nm3': 'Nm3'}.get(unit.lower(), unit)


def normalized_change_id(value):
    return normalized_id(re.sub(r'\s*(液氮充装量|充装量|换瓶数量|换瓶量)\s*$', '', clean_text(value)))

from __future__ import annotations

import json
import sys
from datetime import date, datetime
from pathlib import Path
from typing import Any

import openpyxl

try:
    from .consumption_engine import reconcile_series, bind_legacy_overrides
    from .formula_quality import inspect_formula_quality
    from .data_contract import ALGORITHM_VERSION, validate_data
    from .local_store import LocalStore, matching_workbooks
    from .workbook_model import as_date, as_number, clean_text, normalized_id, normalize_unit, normalized_change_id
except ImportError:
    from consumption_engine import reconcile_series, bind_legacy_overrides
    from formula_quality import inspect_formula_quality
    from data_contract import ALGORITHM_VERSION, validate_data
    from local_store import LocalStore, matching_workbooks
    from workbook_model import as_date, as_number, clean_text, normalized_id, normalize_unit, normalized_change_id


ROOT = Path(__file__).resolve().parents[1]
WORKBOOK_PATH = Path(sys.argv[1]).expanduser() if __name__ == "__main__" and len(sys.argv) > 1 else None
OUTPUT_PATH = ROOT / "src" / "data.js"
DATA_ALGORITHM_VERSION = ALGORITHM_VERSION
GAS_MONITORING_RULES = {
    "SIF4-GC-01": {
        "mode": "pressure-meter",
        "switchThreshold": 150.0,
        "warningThreshold": 250.0,
        "capacityUnit": "kg",
        "switchUnit": "psi",
    }
}


def percentile(values: list[float], ratio: float) -> float | None:
    ordered = sorted(values)
    if not ordered:
        return None
    position = (len(ordered) - 1) * ratio
    lower = int(position)
    upper = min(lower + 1, len(ordered) - 1)
    fraction = position - lower
    return ordered[lower] + (ordered[upper] - ordered[lower]) * fraction


def measurement_mode(unit: str, gas_id: str) -> str:
    normalized_unit = unit.lower().replace("³", "3")
    if normalized_unit == "t" or "LIN" in gas_id.upper():
        return "liquid-inventory"
    if normalized_unit in {"nm3", "m3"}:
        return "cumulative-meter"
    return "depleting-inventory"


def hard_reading_issue(
    value: float | None,
    unit: str,
    capacity: float | None,
    capacity_unit: str,
    monitoring_rule: dict[str, Any] | None,
) -> str | None:
    if value is None:
        return None
    if value < 0:
        return "读数不能为负数"
    if monitoring_rule or capacity is None or capacity <= 0:
        return None
    if unit.lower() != capacity_unit.lower():
        return None
    upper_ratio = 1.3 if unit.lower() == "psi" else 1.5
    if value > capacity * upper_ratio:
        return f"读数超过满瓶值的 {upper_ratio:.1f} 倍"
    return None


def round_value(value: float | None, digits: int = 3) -> float | None:
    if value is None:
        return None
    return round(float(value), digits)


def corrected_reading(
    gas_id: str,
    day: str,
    unit: str,
    value: float | None,
    corrections: dict[tuple[str, str], dict[str, Any]],
    issues: list,
    no: int,
) -> float | None:
    correction = corrections.get((normalized_id(gas_id), day))
    if correction is None:
        return value
    if unit != normalize_unit(correction['unit']) or value not in [correction['recorded'], correction['corrected']]:
        issues.append(dict(type='reading-correction-stale', severity='warning', no=no, id=gas_id, date=day, unit=unit,
                           message='源表读数或单位已变化，原本地修正未应用，请重新核对。'))
        return value
    correction['applied'] = value == correction['recorded']
    return correction["corrected"]


def inferred_cylinder_change(
    previous_value: float | None,
    current_value: float | None,
    capacity: float | None,
    remains: float | None,
    monitoring_rule: dict[str, Any] | None = None,
) -> bool:
    if monitoring_rule and monitoring_rule.get("mode") == "pressure-meter":
        return False
    if previous_value is None or current_value is None or capacity is None or capacity <= 0:
        return False

    # Most switches happen near the configured change value, but manual early
    # replacement can happen before it is reached. Every path requires a large
    # upward reset, avoiding classification of ordinary meter drift as a change.
    switch_value = remains if remains is not None else 0
    usable_span = max(capacity - switch_value, 1)
    low_to_full_reset = (
        current_value >= capacity * 0.7
        and current_value <= capacity * 1.05
        and previous_value <= switch_value + usable_span * 0.25
        and current_value > previous_value
        and current_value - previous_value >= capacity * 0.25
    )
    full_recovery_reset = (
        current_value >= capacity * 0.85
        and current_value <= capacity * 1.05
        and previous_value <= capacity * 0.6
        and current_value > previous_value
        and current_value - previous_value >= capacity * 0.35
    )
    early_replacement_reset = (
        current_value >= capacity * 0.6
        and current_value <= capacity * 1.05
        and previous_value <= switch_value + usable_span * 0.25
        and current_value > previous_value
        and current_value - previous_value >= capacity * 0.35
    )
    return low_to_full_reset or full_recovery_reset or early_replacement_reset


def recorded_cylinder_change(
    previous_value: float | None,
    current_value: float | None,
    capacity: float | None,
    remains: float | None,
    monitoring_rule: dict[str, Any] | None = None,
) -> bool:
    if inferred_cylinder_change(previous_value, current_value, capacity, remains, monitoring_rule):
        return True
    if monitoring_rule and monitoring_rule.get("mode") == "pressure-meter":
        return False
    if previous_value is None or current_value is None or capacity is None or capacity <= 0:
        return False
    # A recorded operation is useful corroborating evidence. Accept an earlier
    # replacement only when the new reading is near full and the upward reset is
    # still materially larger than normal gauge movement.
    return (
        current_value > previous_value
        and current_value >= capacity * 0.75
        and current_value <= capacity * 1.15
        and current_value - previous_value >= capacity * 0.2
    )


def reconciled_daily_consumption(
    previous_value: float | None,
    current_value: float | None,
    baseline_value: float | None,
    change_value: float,
    capacity: float | None,
    is_liquid_inventory: bool,
    monitoring_rule: dict[str, Any] | None = None,
) -> float | None:
    if previous_value is None or current_value is None:
        return None
    if is_liquid_inventory:
        return previous_value + change_value - current_value

    effective_baseline = baseline_value if baseline_value is not None else previous_value
    if not change_value or capacity is None or (monitoring_rule and monitoring_rule.get("mode") == "pressure-meter"):
        return max(effective_baseline - current_value, 0)
    # Inventory balance supports one or more full cylinders added during the day.
    return max(effective_baseline + change_value * capacity - current_value, 0)


def reading_tolerance(unit: str, capacity: float | None, baseline: float | None) -> float:
    normalized_unit = unit.lower()
    if normalized_unit == "kg":
        return max(0.5 if capacity is not None and capacity >= 100 else 0.1, (capacity or 0) * 0.002)
    if normalized_unit == "t":
        return 0.05
    if normalized_unit == "psi":
        return max(5, abs(baseline or 0) * 0.005)
    return 0


def adaptive_reading_tolerance(
    unit: str,
    capacity: float | None,
    baseline: float | None,
    ordered_readings: list[tuple[str, float | None]],
    change_days: set[str] | None = None,
) -> float:
    """Estimate a per-instrument noise band from credible upward movement.

    Inventory cannot increase without a refill or cylinder change, so small
    unrecorded rises are useful observations of gauge, load-cell and temperature
    noise. The estimate is capped to avoid hiding real depletion.
    """
    positive_values = [value for _, value in ordered_readings if value is not None and value > 0]
    reference = percentile(positive_values, 0.5) or abs(baseline or 0)
    base_tolerance = reading_tolerance(unit, capacity, reference)
    excluded_days = change_days or set()
    rises: list[float] = []

    for index in range(1, len(ordered_readings)):
        day, current = ordered_readings[index]
        previous = ordered_readings[index - 1][1]
        if day in excluded_days or previous is None or current is None or previous <= 0:
            continue
        rise = current - previous
        scale = capacity if capacity is not None and capacity > 0 else max(previous, reference, 1)
        if 0 < rise < scale * 0.15:
            rises.append(rise)

    if len(rises) < 10:
        return base_tolerance
    observed_p90 = percentile(rises, 0.9)
    if observed_p90 is None:
        return base_tolerance
    scale = capacity if capacity is not None and capacity > 0 else max(reference, 1)
    adaptive_cap = max(base_tolerance, scale * 0.03)
    return max(base_tolerance, min(observed_p90, adaptive_cap))


def inventory_depletion_step(
    baseline: float | None,
    current: float,
    tolerance: float,
) -> tuple[float, float, str, str, float]:
    """Advance a depletion baseline without turning reversible rises into use."""
    if baseline is None:
        return 0.0, current, "baseline-initialized", "none", 0.0

    depletion = round(baseline - current, 6)
    tolerance = round(tolerance, 6)
    if depletion > tolerance:
        return depletion, current, "conservation-baseline-rule", "none", 0.0
    if depletion > 0:
        return 0.0, baseline, "depletion-within-tolerance", "depletion-held", depletion
    if depletion < 0:
        rise = -depletion
        source = "rebound-held-rule" if rise > tolerance else "within-tolerance-rule"
        status = "rebound-held" if rise > tolerance else "within-tolerance"
        return 0.0, baseline, source, status, 0.0
    return 0.0, baseline, "reading-delta-rule", "none", 0.0


def status_for_reading(
    latest: float | None,
    capacity: float | None,
    remains: float | None,
    monitoring_rule: dict[str, Any] | None = None,
    dimensions: dict[str, Any] | None = None,
) -> dict[str, Any]:
    unknown = {"status": "none", "distance": None, "usablePercent": None, "threshold": None}
    if dimensions and normalize_unit(dimensions['unit']) != normalize_unit(dimensions['switchUnit']):
        return unknown
    if monitoring_rule and monitoring_rule.get("mode") == "pressure-meter":
        if latest is None or latest <= 0:
            return {"status": "none", "distance": None, "usablePercent": None, "threshold": None}
        threshold = float(monitoring_rule["switchThreshold"])
        warning_threshold = float(monitoring_rule.get("warningThreshold", threshold))
        return {
            "status": "critical" if latest <= threshold else "warning" if latest <= warning_threshold else "normal",
            "distance": round_value(latest - threshold),
            "usablePercent": None,
            "threshold": round_value(threshold),
        }
    if (dimensions and normalize_unit(dimensions['unit']) != normalize_unit(dimensions['capacityUnit'])) or latest is None or capacity is None or remains is None or latest <= 0 or capacity <= remains:
        return {
            "status": "none",
            "distance": None,
            "usablePercent": None,
            "threshold": None,
        }

    span = max(capacity - remains, 1)
    distance = latest - remains
    usable_percent = max(min(distance / span, 1), -1)
    near_threshold = remains + span * 0.12

    if latest <= remains:
        status = "critical"
    elif latest <= near_threshold:
        status = "warning"
    else:
        status = "normal"

    return {
        "status": status,
        "distance": round_value(distance),
        "usablePercent": round_value(usable_percent, 4),
        "threshold": round_value(near_threshold),
    }


def sum_consumption(records: list[dict[str, Any]]) -> float:
    return sum((row.get("consumption") or 0) for row in records)


def build_data(calculation_overrides=None, reading_corrections=None) -> dict[str, Any]:
    workbook_path = WORKBOOK_PATH or next(iter(matching_workbooks(ROOT)), None)
    if not workbook_path:
        raise FileNotFoundError("未找到特气每日用量记录表，请指定 Excel 文件路径")
    wb = openpyxl.load_workbook(workbook_path, data_only=True)
    reading = wb["Reading Taken"]
    gas_change = wb["Gas  Change" if "Gas  Change" in wb.sheetnames else "Gas Change"]
    fab = wb["S.G-FAB"]
    inventory = wb["Cylinder Inventory"]
    data_issues: list[dict[str, Any]] = []

    reading_row_numbers = [
        row
        for row in range(3, reading.max_row + 1)
        if as_number(reading.cell(row, 1).value) is not None and clean_text(reading.cell(row, 3).value)
    ]
    reading_date_candidates: list[tuple[str, int, int]] = []
    for col in range(4, reading.max_column + 1):
        current_date = as_date(reading.cell(2, col).value)
        if current_date:
            populated = sum(as_number(reading.cell(row, col).value) is not None for row in reading_row_numbers)
            reading_date_candidates.append((current_date.isoformat(), col, populated))

    minimum_latest_population = max(1, (len(reading_row_numbers) + 1) // 2)
    latest_candidate_index = next(
        (
            index
            for index in range(len(reading_date_candidates) - 1, -1, -1)
            if reading_date_candidates[index][2] >= minimum_latest_population
        ),
        None,
    )
    if latest_candidate_index is None:
        raise ValueError("Reading Taken 没有达到最低完整度的有效日期列")
    reading_dates = [
        (day, col)
        for day, col, _ in reading_date_candidates[: latest_candidate_index + 1]
    ]
    if len(reading_dates) < 2:
        raise ValueError('Reading Taken 至少需要两个有效日期列')
    if any(a[0] >= b[0] for a, b in zip(reading_dates, reading_dates[1:])):
        raise ValueError('Reading Taken 日期必须按时间递增且不能重复')
    latest_population = reading_date_candidates[latest_candidate_index][2]
    trailing_blank_date_columns = len(reading_date_candidates) - latest_candidate_index - 1

    incomplete = [day for day, _, count in reading_date_candidates[latest_candidate_index + 1:] if count]
    if incomplete:
        data_issues.append(dict(type="partial-dates", severity="warning", no=0, id="Reading Taken",
                                date=reading_dates[-1][0], unit="", count=len(incomplete),
                                message="未纳入读数不足半数的末尾日期：" + "、".join(incomplete)))

    change_date_cols: dict[str, int] = {}
    for col in range(3, gas_change.max_column + 1):
        current_date = as_date(gas_change.cell(2, col).value)
        if current_date:
            if current_date.isoformat() in change_date_cols:
                raise ValueError(f'Gas Change 存在重复日期：{current_date.isoformat()}')
            change_date_cols[current_date.isoformat()] = col

    fab_by_no: dict[int, dict[str, Any]] = {}
    fab_by_id: dict[str, dict[str, Any]] = {}
    for row in range(1, fab.max_row + 1):
        no = as_number(fab.cell(row, 1).value)
        gas_id = clean_text(fab.cell(row, 3).value)
        if no is None or not gas_id:
            continue
        item = {
            "no": int(no),
            "unit": normalize_unit(fab.cell(row, 2).value),
            "gasCabinet": gas_id,
            "capacity": as_number(fab.cell(row, 4).value),
            "remains": as_number(fab.cell(row, 9).value),
        }
        if normalized_id(gas_id) in fab_by_id:
            raise ValueError(f'S.G-FAB 存在重复气柜标识：{gas_id}')
        fab_by_no[int(no)] = item
        fab_by_id[normalized_id(gas_id)] = item

    change_by_no, change_by_id = {}, {}
    for row in range(3, gas_change.max_row + 1):
        no = as_number(gas_change.cell(row, 1).value)
        gas_id = clean_text(gas_change.cell(row, 2).value)
        if no is None and not gas_id:
            continue
        no_int = int(no) if no is not None else None
        changes = {}
        for day, col in change_date_cols.items():
            raw_quantity = gas_change.cell(row, col).value
            value = as_number(raw_quantity)
            if value is None and clean_text(raw_quantity):
                raise ValueError(f'Gas Change {gas_id or no_int} {day} 数量无效')
            if value:
                changes[day] = value
        if not gas_id:
            if changes:
                raise ValueError(f'Gas Change 编号 {no_int} 有操作记录但缺少气柜标识')
            continue
        if normalized_change_id(gas_id) in change_by_id:
            raise ValueError(f'Gas Change 存在重复气柜标识：{gas_id}')
        item = dict(no=no_int, id=gas_id, changes=changes)
        change_by_id[normalized_change_id(gas_id)] = item
        change_by_no[no_int] = item

    calculation_inputs = []
    calculation_overrides = calculation_overrides or {}
    gases: list[dict[str, Any]] = []
    daily: list[dict[str, Any]] = []
    corrections = {(normalized_id(item['id']), item['date']): dict(item, applied=False) for item in (reading_corrections or [])}
    seen_numbers, seen_ids = set(), set()
    latest_reading_date = reading_dates[-1][0] if reading_dates else None

    for row in range(3, reading.max_row + 1):
        no = as_number(reading.cell(row, 1).value)
        unit = normalize_unit(reading.cell(row, 2).value)
        gas_id = clean_text(reading.cell(row, 3).value)
        if no is None or not gas_id:
            continue

        no_int = int(no)
        if not unit:
            raise ValueError(f'{gas_id} 缺少 Reading Taken 计量单位')
        if no != no_int or no < 0 or no_int in seen_numbers:
            raise ValueError(f'Reading Taken 编号无效或重复：{no_int}')
        if normalized_id(gas_id) in seen_ids:
            raise ValueError(f'Reading Taken 存在重复气柜标识：{gas_id}')
        seen_numbers.add(no_int)
        seen_ids.add(normalized_id(gas_id))
        fab_for_no = fab_by_no.get(no_int)
        fab_for_id = fab_by_id.get(normalized_id(gas_id))
        fab_row = fab_for_id or {}
        metadata_matched = fab_for_id is not None
        if fab_for_no and normalized_id(fab_for_no.get("gasCabinet")) != normalized_id(gas_id):
            data_issues.append(
                {
                    "type": "schema-mismatch",
                    "severity": "warning",
                    "no": no_int,
                    "id": gas_id,
                    "date": None,
                    "unit": unit,
                    "message": f"编号 {no_int} 在 Reading Taken 与 S.G-FAB 中对应不同系统，未套用不匹配的容量配置。",
                }
            )
        elif fab_for_id and fab_for_id.get("no") != no_int:
            data_issues.append(
                {
                    "type": "schema-mismatch",
                    "severity": "warning",
                    "no": no_int,
                    "id": gas_id,
                    "date": None,
                    "unit": unit,
                    "message": "气体名称已匹配，但两个工作表中的编号不一致。",
                }
            )
        capacity = fab_row.get("capacity")
        remains = fab_row.get("remains")
        monitoring_rule = GAS_MONITORING_RULES.get(normalized_id(gas_id))
        switch_value = monitoring_rule.get("switchThreshold") if monitoring_rule else remains
        mode = measurement_mode(unit, gas_id)
        capacity_unit = monitoring_rule.get("capacityUnit") if monitoring_rule else fab_row.get("unit") or unit
        switch_unit = monitoring_rule.get('switchUnit') if monitoring_rule else fab_row.get('unit') or unit
        if (not monitoring_rule and normalize_unit(capacity_unit) != unit) or normalize_unit(switch_unit) != unit:
            data_issues.append(dict(type='unit-mismatch', severity='warning', no=no_int, id=gas_id, date=None, unit=unit,
                                    message='读数与容量或切换值的单位不一致，未计算跨单位余量或推断换瓶。'))
        raw_readings: dict[str, float | None] = {}
        readings: dict[str, float | None] = {}
        for day, col in reading_dates:
            original = as_number(reading.cell(row, col).value)
            raw_value = corrected_reading(gas_id, day, unit, original, corrections, data_issues, no_int)
            raw_readings[day] = original
            issue = hard_reading_issue(raw_value, unit, capacity, capacity_unit, monitoring_rule)
            if issue:
                readings[day] = None
                data_issues.append(
                    {
                        "type": "invalid-reading",
                        "severity": "critical",
                        "no": no_int,
                        "id": gas_id,
                        "date": day,
                        "unit": unit,
                        "reading": round_value(raw_value),
                        "message": f"{issue}，该值已从用量计算中隔离。",
                    }
                )
            else:
                readings[day] = raw_value

        valid_positive = [value for value in readings.values() if value is not None and value > 0]
        observed_full = capacity if normalize_unit(capacity_unit) == unit else None
        if (
            mode == "depleting-inventory"
            and monitoring_rule is None
            and normalize_unit(capacity_unit) == unit
            and capacity is not None
            and capacity > 0
        ):
            high_values = [value for value in valid_positive if value > capacity * 1.05]
            observed_p95 = percentile(valid_positive, 0.95)
            if len(high_values) >= 10 and observed_p95 is not None and capacity < observed_p95 <= capacity * 1.25:
                observed_full = observed_p95
                data_issues.append(
                    {
                        "type": "capacity-drift",
                        "severity": "warning",
                        "no": no_int,
                        "id": gas_id,
                        "date": None,
                        "unit": unit,
                        "reading": round_value(observed_p95),
                        "message": f"历史高位读数长期高于满瓶设定 {capacity:g} {capacity_unit}，换瓶识别暂按历史高位校准。",
                    }
                )

        latest_value = readings.get(latest_reading_date) if latest_reading_date else None
        if latest_reading_date and raw_readings.get(latest_reading_date) is None:
            data_issues.append(
                {
                    "type": "missing-latest-reading",
                    "severity": "warning",
                    "no": no_int,
                    "id": gas_id,
                    "date": latest_reading_date,
                    "unit": unit,
                    "message": "最新日期缺少抄表读数，当日总量为不完整数据。",
                }
            )
        status = status_for_reading(latest_value, capacity, remains, monitoring_rule,
                                    dict(unit=unit, capacityUnit=capacity_unit, switchUnit=switch_unit))

        gases.append(
            {
                "no": no_int,
                "id": gas_id,
                "unit": unit,
                "capacity": round_value(capacity),
                "capacityUnit": capacity_unit,
                "remains": round_value(switch_value),
                "switchUnit": switch_unit,
                "monitoringMode": monitoring_rule.get("mode") if monitoring_rule else "standard",
                "measurementMode": mode,
                "observedFullLevel": round_value(observed_full),
                "metadataMatched": metadata_matched,
                "latestReading": round_value(latest_value),
                "latestStatus": status,
            }
        )

        samples = [{"date": day, "value": readings.get(day), "rawValue": raw_readings.get(day)}
                   for day, _ in reading_dates]
        operation, operation_by_no = change_by_id.get(normalized_id(gas_id)), change_by_no.get(no_int)
        if (operation and operation['no'] != no_int) or (operation_by_no and normalized_change_id(operation_by_no['id']) != normalized_id(gas_id)):
            data_issues.append(dict(type='schema-mismatch', severity='warning', no=no_int, id=gas_id, date=None, unit=unit,
                                    message='Gas Change 编号与气柜标识不一致，操作仅按气柜标识关联，未使用其他气体的记录。'))
        raw_changes = operation['changes'] if operation else {}
        for change_day, quantity in raw_changes.items():
            if quantity < 0 or (mode != 'liquid-inventory' and (quantity > 9_007_199_254_740_991 or int(quantity) != quantity)):
                raise ValueError(f'Gas Change {gas_id} {change_day} 数量无效：充装量不能为负数，换瓶数量须为非负整数')
        calculation_inputs.append({"gas": dict(gases[-1]), "samples": samples, "changes": raw_changes})
        ledger, ledger_issues, noise = reconcile_series(
            gases[-1], samples, raw_changes,
            (inferred_cylinder_change, recorded_cylinder_change, adaptive_reading_tolerance),
            calculation_overrides,
        )
        gases[-1]["noiseTolerance"] = noise
        daily.extend(ledger)
        data_issues.extend(ledger_issues)

    if not gases or not daily:
        raise ValueError('Reading Taken 未生成有效的气体或日用量数据')
    for item in change_by_id.values():
        if item['changes'] and normalized_change_id(item['id']) not in seen_ids:
            data_issues.append(dict(type='schema-mismatch', severity='warning', no=0, id=item['id'], date=None, unit='',
                                    message='Gas Change 中的操作未找到对应气柜，未套用到同编号的其他气体。'))
    formula_wb = openpyxl.load_workbook(workbook_path, data_only=False)
    data_issues.extend(inspect_formula_quality(formula_wb, [day for day, _ in reading_dates], gases))
    formula_wb.close()
    report_date = date.today()
    inventory_rows: list[dict[str, Any]] = []
    for row in range(2, inventory.max_row + 1):
        no = as_number(inventory.cell(row, 1).value)
        gas_id = clean_text(inventory.cell(row, 3).value)
        if no is None or not gas_id:
            continue
        expiry = as_date(inventory.cell(row, 4).value)
        total = as_number(inventory.cell(row, 5).value)
        days_left = (expiry - report_date).days if expiry else None
        if days_left is None:
            expiry_status = "none"
        elif days_left < 0:
            expiry_status = "expired"
        elif days_left <= 30:
            expiry_status = "critical"
        else:
            expiry_status = "normal"
        inventory_rows.append(
            {
                "no": int(no),
                "volume": clean_text(inventory.cell(row, 2).value),
                "id": gas_id,
                "expiry": expiry.isoformat() if expiry else None,
                "daysLeft": days_left,
                "total": round_value(total, 0),
                "status": expiry_status,
            }
        )

    dates = [day for day, _ in reading_dates[1:]]
    units = sorted({item["unit"] for item in gases if item["unit"]})
    months = sorted({day[:7] for day in dates})
    years = sorted({day[:4] for day in dates})

    latest_day_records = [row for row in daily if row["date"] == latest_reading_date]
    latest_totals_by_unit = {
        unit: round_value(sum_consumption([row for row in latest_day_records if row["unit"] == unit]))
        if any(row['unit'] == unit and row['consumption'] is not None for row in latest_day_records) else None
        for unit in units
    }
    active_gas_count = sum(1 for item in gases if item["latestReading"] not in (None, 0))
    switch_watch = [
        item
        for item in gases
        if item["latestStatus"]["status"] in {"critical", "warning"}
    ]
    expiry_watch = [
        item
        for item in inventory_rows
        if item["expiry"] and item["status"] in {"expired", "critical", "warning"} and (item["total"] or 0) > 0
    ]

    consumption_values = [row["consumption"] for row in daily if isinstance(row["consumption"], (int, float))]
    data_quality = {
        "dailyRows": len(daily),
        "gasRows": len(gases),
        "negativeConsumptionRows": sum(1 for value in consumption_values if value < 0),
        "missingConsumptionRows": sum(1 for row in daily if row["consumption"] is None),
        "missingStatusRows": sum(1 for row in gases if row["latestStatus"]["status"] == "none"),
        "reboundAdjustedRows": sum(1 for row in daily if (row.get("reboundAdjustment") or 0) > 0),
        "significantReboundRows": sum(
            1
            for row in daily
            if (row.get("reboundAdjustment") or 0)
            >= (row.get("noiseTolerance") or reading_tolerance(row["unit"], row.get("capacity"), row.get("calculationBaseline")))
        ),
        "fluctuationHeldRows": sum(
            1 for row in daily if row.get("riseStatus") in {"rebound-held", "depletion-held"}
        ),
        "provisionalRows": sum(1 for row in daily if row.get("stability") == "provisional"),
        "latestExpectedReadings": len(reading_row_numbers),
        "latestPopulatedReadings": latest_population,
        "latestMissingReadings": max(len(reading_row_numbers) - latest_population, 0),
        "trailingBlankDateColumns": trailing_blank_date_columns,
        "hardInvalidReadings": sum(1 for item in data_issues if item["type"] == "invalid-reading"),
        "schemaMismatchRows": sum(1 for item in data_issues if item["type"] == "schema-mismatch"),
        "unmatchedChangeRecords": sum(
            1 for item in data_issues if item["type"] in {"unmatched-change-record", "duplicate-change-record"}
        ),
    }

    result = {
        "algorithmVersion": DATA_ALGORITHM_VERSION,
        "sourceWorkbook": workbook_path.name,
        "generatedAt": datetime.now().isoformat(timespec="seconds"),
        "reportDate": report_date.isoformat(),
        "readingDateRange": {
            "start": reading_dates[0][0] if reading_dates else None,
            "end": latest_reading_date,
            "dailyStart": dates[0] if dates else None,
            "dailyEnd": dates[-1] if dates else None,
        },
        "units": units,
        "months": months,
        "years": years,
        "gases": gases,
        "daily": daily,
        "inventory": inventory_rows,
        "dataCorrections": list(corrections.values()),
        "dataIssues": data_issues,
        "calculationInputs": calculation_inputs,
        "calculationOverrides": calculation_overrides,
        "sourceIssues": [item for item in data_issues if item['type'] not in {
            'zero-review', 'reading-spike', 'baseline-review', 'fill-review', 'meter-reset',
            'stale-confirmation', 'unmatched-change-record', 'negative-balance'}],
        "overview": {
            "latestReadingDate": latest_reading_date,
            "latestDailyDate": latest_reading_date,
            "activeGasCount": active_gas_count,
            "switchWatchCount": len(switch_watch),
            "expiryWatchCount": len(expiry_watch),
            "latestTotalsByUnit": latest_totals_by_unit,
        },
        "dataQuality": data_quality,
    }
    wb.close()
    validate_data(result)
    return result


def load_saved_overrides(path: Path) -> dict[str, Any]:
    """Preserve operator decisions when regenerating the local cache offline."""
    if not path.exists():
        return {}
    text = path.read_text(encoding='utf-8').strip()
    prefix = 'window.GAS_REPORT_DATA = '
    if not text.startswith(prefix):
        raise ValueError('本地数据格式异常，停止更新以保护已有核对记录')
    saved = json.loads(text[len(prefix):].removesuffix(';'))
    overrides = saved.get('calculationOverrides', {}) if isinstance(saved, dict) else {}
    if not isinstance(overrides, dict):
        raise ValueError('本地核对记录格式异常，停止更新')
    return overrides


def check_offline_update(saved: dict[str, Any], incoming: dict[str, Any]) -> None:
    """Only the interactive importer can replay archives and date configuration changes."""
    if not saved:
        return
    if saved.get("archives") or any(gas.get("configHistory") for gas in saved["gases"]):
        raise ValueError("已有年度归档或历史配置，请在应用中导入 Excel，原数据未覆盖")
    old, new = saved["readingDateRange"], incoming["readingDateRange"]
    if old["end"][:4] != new["end"][:4] or new["start"] > old["start"] or new["end"] < old["end"]:
        raise ValueError("工作簿跨年或日期范围缩短，请在应用中导入 Excel，原数据未覆盖")
    by_id = {normalized_id(gas["id"]): gas for gas in incoming["gases"]}
    fields = ("unit", "capacity", "remains", "capacityUnit", "switchUnit", "measurementMode", "monitoringMode")
    for gas in saved["gases"]:
        current = by_id.get(normalized_id(gas["id"]))
        if not current or any(current.get(key) != gas.get(key) for key in fields):
            raise ValueError("气柜缺失或配置发生变化，请在应用中导入 Excel，原数据未覆盖")


def main() -> None:
    store = LocalStore(ROOT / '.gasreport' / 'state.json', OUTPUT_PATH)
    snapshot = store.load()
    saved = snapshot['data'] or {}
    data = build_data(bind_legacy_overrides(saved), saved.get('dataCorrections', []))
    check_offline_update(saved, data)
    result = store.save(data, snapshot['revision'])
    print(f"Saved private data revision {result['revision']}")
    print(json.dumps(data["dataQuality"], ensure_ascii=False))


if __name__ == "__main__":
    main()

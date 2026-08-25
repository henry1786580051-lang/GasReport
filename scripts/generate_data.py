from __future__ import annotations

import json
import sys
from datetime import date, datetime
from pathlib import Path
from typing import Any

import openpyxl


ROOT = Path(__file__).resolve().parents[1]
WORKBOOK_PATH = Path(sys.argv[1]).expanduser() if len(sys.argv) > 1 else ROOT / "特气每日用量记录表2026年最新版.xlsx"
OUTPUT_PATH = ROOT / "src" / "data.js"
DATA_ALGORITHM_VERSION = 4
GAS_MONITORING_RULES = {
    "SIF4-GC-01": {
        "mode": "pressure-meter",
        "switchThreshold": 150.0,
        "warningThreshold": 250.0,
        "capacityUnit": "kg",
        "switchUnit": "psi",
    }
}
CONFIRMED_READING_CORRECTIONS = {
    ("200PPMSIH4/H2-GC-01", "2026-06-18"): {
        "recorded": 5548.0,
        "corrected": 2248.0,
        "reason": "已确认的抄表错误",
    },
}


def as_date(value: Any) -> date | None:
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    return None


def as_number(value: Any) -> float | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value)
    return None


def clean_text(value: Any) -> str:
    if value is None:
        return ""
    return str(value).strip()


def normalized_id(value: Any) -> str:
    return "".join(clean_text(value).upper().replace("％", "%").split())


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
    value: float | None,
    corrections: dict[tuple[str, str], dict[str, Any]],
) -> float | None:
    correction = CONFIRMED_READING_CORRECTIONS.get((gas_id.upper(), day))
    if correction is None or value != correction["recorded"]:
        return value
    corrections[(gas_id, day)] = {
        "id": gas_id,
        "date": day,
        "unit": "psi",
        "recorded": correction["recorded"],
        "corrected": correction["corrected"],
        "reason": correction["reason"],
    }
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

    depletion = baseline - current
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
) -> dict[str, Any]:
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
    if latest is None or capacity is None or remains is None or latest <= 0:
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


def build_data() -> dict[str, Any]:
    wb = openpyxl.load_workbook(WORKBOOK_PATH, data_only=True)
    reading = wb["Reading Taken"]
    gas_change = wb["Gas  Change"]
    fab = wb["S.G-FAB"]
    inventory = wb["Cylinder Inventory"]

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
    latest_population = reading_date_candidates[latest_candidate_index][2]
    trailing_blank_date_columns = len(reading_date_candidates) - latest_candidate_index - 1

    change_date_cols: dict[str, int] = {}
    for col in range(3, gas_change.max_column + 1):
        current_date = as_date(gas_change.cell(2, col).value)
        if current_date:
            change_date_cols[current_date.isoformat()] = col

    fab_by_no: dict[int, dict[str, Any]] = {}
    fab_by_id: dict[str, dict[str, Any]] = {}
    for row in range(4, fab.max_row + 1):
        no = as_number(fab.cell(row, 1).value)
        gas_id = clean_text(fab.cell(row, 3).value)
        if no is None or not gas_id:
            continue
        item = {
            "no": int(no),
            "unit": clean_text(fab.cell(row, 2).value),
            "gasCabinet": gas_id,
            "capacity": as_number(fab.cell(row, 4).value),
            "remains": as_number(fab.cell(row, 9).value),
        }
        fab_by_no[int(no)] = item
        fab_by_id[normalized_id(gas_id)] = item

    change_by_no: dict[int, dict[str, float]] = {}
    for row in range(3, gas_change.max_row + 1):
        no = as_number(gas_change.cell(row, 1).value)
        if no is None:
            continue
        no_int = int(no)
        change_by_no[no_int] = {}
        for day, col in change_date_cols.items():
            value = as_number(gas_change.cell(row, col).value)
            if value:
                change_by_no[no_int][day] = value

    gases: list[dict[str, Any]] = []
    daily: list[dict[str, Any]] = []
    corrections: dict[tuple[str, str], dict[str, Any]] = {}
    data_issues: list[dict[str, Any]] = []
    latest_reading_date = reading_dates[-1][0] if reading_dates else None

    for row in range(3, reading.max_row + 1):
        no = as_number(reading.cell(row, 1).value)
        unit = clean_text(reading.cell(row, 2).value)
        gas_id = clean_text(reading.cell(row, 3).value)
        if no is None or not gas_id:
            continue

        no_int = int(no)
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
        monitoring_rule = GAS_MONITORING_RULES.get(gas_id)
        switch_value = monitoring_rule.get("switchThreshold") if monitoring_rule else remains
        mode = measurement_mode(unit, gas_id)
        capacity_unit = monitoring_rule.get("capacityUnit") if monitoring_rule else fab_row.get("unit") or unit
        raw_readings: dict[str, float | None] = {}
        readings: dict[str, float | None] = {}
        for day, col in reading_dates:
            raw_value = corrected_reading(gas_id, day, as_number(reading.cell(row, col).value), corrections)
            raw_readings[day] = raw_value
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
        observed_full = capacity
        if (
            mode == "depleting-inventory"
            and monitoring_rule is None
            and capacity is not None
            and capacity > 0
        ):
            high_values = [value for value in valid_positive if value > capacity * 1.05]
            observed_p95 = percentile(valid_positive, 0.95)
            if len(high_values) >= 10 and observed_p95 is not None and observed_p95 <= capacity * 1.25:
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
                        "message": f"历史高位读数长期高于满瓶设定 {round_value(capacity)} {capacity_unit}，换瓶识别暂按历史高位校准。",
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
        status = status_for_reading(latest_value, capacity, remains, monitoring_rule)

        gases.append(
            {
                "no": no_int,
                "id": gas_id,
                "unit": unit,
                "capacity": round_value(capacity),
                "capacityUnit": capacity_unit,
                "remains": round_value(switch_value),
                "switchUnit": monitoring_rule.get("switchUnit") if monitoring_rule else unit,
                "monitoringMode": monitoring_rule.get("mode") if monitoring_rule else "standard",
                "measurementMode": mode,
                "observedFullLevel": round_value(observed_full),
                "metadataMatched": metadata_matched,
                "latestReading": round_value(latest_value),
                "latestStatus": status,
            }
        )

        is_liquid_inventory = mode == "liquid-inventory"
        is_cumulative_meter = mode == "cumulative-meter"
        accepted_baseline = readings.get(reading_dates[0][0]) if reading_dates else None
        day_index = {day: index for index, (day, _) in enumerate(reading_dates)}
        raw_changes = change_by_no.get(no_int, {})
        adjusted_changes: dict[str, dict[str, Any]] = {}
        if is_liquid_inventory:
            adjusted_changes = {
                day: {"value": value, "sourceDate": day, "offset": 0}
                for day, value in raw_changes.items()
                if day in day_index
            }
        elif not is_cumulative_meter:
            pending_change_records: list[tuple[str, float, int | None]] = []
            for recorded_day, value in raw_changes.items():
                index = day_index.get(recorded_day)
                if index is not None and index > 0:
                    previous_day = reading_dates[index - 1][0]
                    if recorded_cylinder_change(
                        readings.get(previous_day),
                        readings.get(recorded_day),
                        observed_full,
                        remains,
                        monitoring_rule,
                    ):
                        adjusted_changes[recorded_day] = {
                            "value": value,
                            "sourceDate": recorded_day,
                            "offset": 0,
                        }
                        continue
                pending_change_records.append((recorded_day, value, index))

            for recorded_day, value, index in pending_change_records:
                target_day: str | None = None
                if index is not None:
                    for candidate_index in (index - 1, index + 1):
                        if candidate_index <= 0 or candidate_index >= len(reading_dates):
                            continue
                        candidate_day = reading_dates[candidate_index][0]
                        candidate_previous = reading_dates[candidate_index - 1][0]
                        if inferred_cylinder_change(
                            readings.get(candidate_previous),
                            readings.get(candidate_day),
                            observed_full,
                            remains,
                            monitoring_rule,
                        ):
                            target_day = candidate_day
                            break
                if target_day is None:
                    data_issues.append(
                        {
                            "type": "unmatched-change-record",
                            "severity": "warning",
                            "no": no_int,
                            "id": gas_id,
                            "date": recorded_day,
                            "unit": unit,
                            "message": "操作记录与当日及相邻日期的读数变化不一致，未计入用量。",
                        }
                    )
                    continue
                if target_day in adjusted_changes:
                    data_issues.append(
                        {
                            "type": "duplicate-change-record",
                            "severity": "warning",
                            "no": no_int,
                            "id": gas_id,
                            "date": recorded_day,
                            "unit": unit,
                            "message": "相邻日期已有同一次换瓶记录，本条未重复计数。",
                        }
                    )
                    continue
                adjusted_changes[target_day] = {
                    "value": value,
                    "sourceDate": recorded_day,
                    "offset": day_index[target_day] - index if index is not None else 0,
                }
        tolerance_capacity = capacity if unit.lower() == clean_text(capacity_unit).lower() else None
        noise_tolerance = adaptive_reading_tolerance(
            unit,
            tolerance_capacity,
            accepted_baseline,
            [(day, readings.get(day)) for day, _ in reading_dates],
            set(adjusted_changes),
        )
        gases[-1]["noiseTolerance"] = round_value(noise_tolerance)
        for index in range(1, len(reading_dates)):
            day, current_col = reading_dates[index]
            previous_day, previous_col = reading_dates[index - 1]
            direct_previous_value = readings[previous_day]
            previous_value = direct_previous_value if direct_previous_value is not None else accepted_baseline
            current_value = readings[day]
            change_record = adjusted_changes.get(day, {})
            recorded_change = float(change_record.get("value", 0.0))
            reading_indicates_change = (
                not is_liquid_inventory
                and not is_cumulative_meter
                and inferred_cylinder_change(previous_value, current_value, observed_full, remains, monitoring_rule)
            )
            # Gas Change can be entered a day late or copied independently of the
            # readings. For cylinders, accept it only when the reading reset agrees.
            accepted_recorded_change = recorded_change if not is_liquid_inventory else 0.0
            inferred_change = not is_liquid_inventory and not is_cumulative_meter and not recorded_change and reading_indicates_change
            change_value = recorded_change if is_liquid_inventory else accepted_recorded_change or (1.0 if inferred_change else 0.0)
            if (
                mode == "depleting-inventory"
                and not change_value
                and current_value == 0
                and previous_value is not None
                and capacity is not None
                and previous_value >= capacity * 0.25
            ):
                data_issues.append(
                    {
                        "type": "sudden-zero",
                        "severity": "warning",
                        "no": no_int,
                        "id": gas_id,
                        "date": day,
                        "unit": unit,
                        "reading": 0.0,
                        "message": "读数从较高余量直接降为 0，用量暂保留但建议核对停用、空瓶或抄表状态。",
                    }
                )
            calculation_baseline = accepted_baseline if accepted_baseline is not None else previous_value
            raw_delta_consumption = (
                max(current_value - previous_value, 0)
                if is_cumulative_meter and previous_value is not None and current_value is not None
                else max(previous_value - current_value, 0)
                if previous_value is not None and current_value is not None
                else None
            )

            consumption: float | None = None
            calc_mode = "normal"
            calculation_source = "inferred-cylinder-balance" if inferred_change else "reading-delta-rule"
            pending_rise = 0.0
            pending_depletion = 0.0
            rise_status = "none"
            if current_value is None:
                consumption = None
                calculation_source = "missing-or-invalid-reading"
            elif is_cumulative_meter:
                if previous_value is None:
                    consumption = None
                    calculation_source = "missing-meter-baseline"
                elif current_value >= previous_value:
                    consumption = current_value - previous_value
                    accepted_baseline = current_value
                    calculation_source = "cumulative-meter-delta"
                else:
                    consumption = None
                    accepted_baseline = current_value
                    calculation_source = "cumulative-meter-reset"
                    data_issues.append(
                        {
                            "type": "meter-reset",
                            "severity": "warning",
                            "no": no_int,
                            "id": gas_id,
                            "date": day,
                            "unit": unit,
                            "message": "累计流量计读数回退，需确认清零或回卷值后再计算。",
                        }
                    )
            elif is_liquid_inventory:
                consumption = reconciled_daily_consumption(
                    previous_value,
                    current_value,
                    calculation_baseline,
                    change_value,
                    capacity,
                    True,
                    monitoring_rule,
                )
                calc_mode = "liquid-fill"
                calculation_source = "liquid-inventory-balance"
            elif change_value and capacity is not None:
                # Settle any sub-tolerance depletion carried from preceding days
                # before resetting the baseline to the replacement cylinder.
                calculation_baseline = accepted_baseline if accepted_baseline is not None else previous_value
                consumption = reconciled_daily_consumption(
                    previous_value,
                    current_value,
                    calculation_baseline,
                    change_value,
                    observed_full,
                    False,
                    monitoring_rule,
                )
                calc_mode = (
                    "pressure-meter-change"
                    if monitoring_rule and monitoring_rule.get("mode") == "pressure-meter"
                    else "inferred-cylinder-change" if inferred_change else "cylinder-change"
                )
                if not inferred_change:
                    calculation_source = "confirmed-cylinder-balance"
                accepted_baseline = current_value
            elif previous_value is None:
                consumption = None
            elif calculation_baseline is None or (calculation_baseline <= 0 < current_value):
                consumption = 0
                accepted_baseline = current_value
                calculation_source = "activation-baseline"
            else:
                consumption, accepted_baseline, calculation_source, rise_status, pending_depletion = (
                    inventory_depletion_step(calculation_baseline, current_value, noise_tolerance)
                )
                pending_rise = max(current_value - calculation_baseline, 0)
                if direct_previous_value is None and consumption:
                    calculation_source = "gap-reconciled-rule"

            rebound_adjustment = (
                max(raw_delta_consumption - consumption, 0)
                if not is_liquid_inventory
                and not change_value
                and raw_delta_consumption is not None
                and consumption is not None
                else 0
            )
            daily.append(
                {
                    "date": day,
                    "previousDate": previous_day,
                    "no": no_int,
                    "id": gas_id,
                    "unit": unit,
                    "previousReading": round_value(previous_value),
                    "reading": round_value(current_value),
                    "rawReading": round_value(raw_readings.get(day)),
                    "calculationBaseline": round_value(calculation_baseline),
                    "rawDeltaConsumption": round_value(raw_delta_consumption),
                    "consumption": round_value(consumption),
                    "reboundAdjustment": round_value(rebound_adjustment),
                    "pendingRise": round_value(pending_rise),
                    "pendingDepletion": round_value(pending_depletion),
                    "noiseTolerance": round_value(noise_tolerance),
                    "riseStatus": rise_status,
                    "change": round_value(change_value),
                    "changeRecordedDate": change_record.get("sourceDate"),
                    "changeRecordOffset": change_record.get("offset"),
                    "capacity": round_value(capacity),
                    "remains": round_value(remains),
                    "calcMode": calc_mode,
                    "calculationSource": calculation_source,
                    "stability": "provisional" if day == latest_reading_date else "stable",
                }
            )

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

    return {
        "algorithmVersion": DATA_ALGORITHM_VERSION,
        "sourceWorkbook": WORKBOOK_PATH.name,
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


def main() -> None:
    data = build_data()
    OUTPUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(data, ensure_ascii=False, indent=2)
    OUTPUT_PATH.write_text(f"window.GAS_REPORT_DATA = {payload};\n", encoding="utf-8")
    print(f"Wrote {OUTPUT_PATH}")
    print(json.dumps(data["dataQuality"], ensure_ascii=False))


if __name__ == "__main__":
    main()

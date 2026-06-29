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
DATA_ALGORITHM_VERSION = 2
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

    reading_dates: list[tuple[str, int]] = []
    for col in range(4, reading.max_column + 1):
        current_date = as_date(reading.cell(2, col).value)
        if current_date:
            reading_dates.append((current_date.isoformat(), col))

    change_date_cols: dict[str, int] = {}
    for col in range(3, gas_change.max_column + 1):
        current_date = as_date(gas_change.cell(2, col).value)
        if current_date:
            change_date_cols[current_date.isoformat()] = col

    fab_by_no: dict[int, dict[str, Any]] = {}
    for row in range(4, fab.max_row + 1):
        no = as_number(fab.cell(row, 1).value)
        gas_id = clean_text(fab.cell(row, 3).value)
        if no is None or not gas_id:
            continue
        fab_by_no[int(no)] = {
            "unit": clean_text(fab.cell(row, 2).value),
            "gasCabinet": gas_id,
            "capacity": as_number(fab.cell(row, 4).value),
            "remains": as_number(fab.cell(row, 9).value),
        }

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
    latest_reading_date = reading_dates[-1][0] if reading_dates else None

    for row in range(3, reading.max_row + 1):
        no = as_number(reading.cell(row, 1).value)
        unit = clean_text(reading.cell(row, 2).value)
        gas_id = clean_text(reading.cell(row, 3).value)
        if no is None or not gas_id:
            continue

        no_int = int(no)
        fab_row = fab_by_no.get(no_int, {})
        capacity = fab_row.get("capacity")
        remains = fab_row.get("remains")
        monitoring_rule = GAS_MONITORING_RULES.get(gas_id)
        switch_value = monitoring_rule.get("switchThreshold") if monitoring_rule else remains
        readings: dict[str, float | None] = {}
        for day, col in reading_dates:
            readings[day] = corrected_reading(gas_id, day, as_number(reading.cell(row, col).value), corrections)

        latest_value = readings.get(latest_reading_date) if latest_reading_date else None
        status = status_for_reading(latest_value, capacity, remains, monitoring_rule)

        gases.append(
            {
                "no": no_int,
                "id": gas_id,
                "unit": unit,
                "capacity": round_value(capacity),
                "capacityUnit": monitoring_rule.get("capacityUnit") if monitoring_rule else fab_row.get("unit") or unit,
                "remains": round_value(switch_value),
                "switchUnit": monitoring_rule.get("switchUnit") if monitoring_rule else unit,
                "monitoringMode": monitoring_rule.get("mode") if monitoring_rule else "standard",
                "latestReading": round_value(latest_value),
                "latestStatus": status,
            }
        )

        is_liquid_inventory = unit.lower() == "t" or "LIN" in gas_id.upper()
        accepted_baseline = readings.get(reading_dates[0][0]) if reading_dates else None
        pending_baseline: float | None = None
        for index in range(1, len(reading_dates)):
            day, current_col = reading_dates[index]
            previous_day, previous_col = reading_dates[index - 1]
            previous_value = readings[previous_day]
            current_value = readings[day]
            recorded_change = change_by_no.get(no_int, {}).get(day, 0.0)
            reading_indicates_change = (
                not is_liquid_inventory
                and inferred_cylinder_change(previous_value, current_value, capacity, remains, monitoring_rule)
            )
            # Gas Change can be entered a day late or copied independently of the
            # readings. For cylinders, accept it only when the reading reset agrees.
            accepted_recorded_change = recorded_change if not is_liquid_inventory and reading_indicates_change else 0.0
            inferred_change = not is_liquid_inventory and not recorded_change and reading_indicates_change
            change_value = recorded_change if is_liquid_inventory else accepted_recorded_change or (1.0 if inferred_change else 0.0)
            calculation_baseline = accepted_baseline if accepted_baseline is not None else previous_value
            raw_delta_consumption = (
                max(previous_value - current_value, 0)
                if previous_value is not None and current_value is not None
                else None
            )

            consumption: float | None = None
            calc_mode = "normal"
            calculation_source = "inferred-cylinder-balance" if inferred_change else "reading-delta-rule"
            pending_rise = 0.0
            rise_status = "none"
            if is_liquid_inventory:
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
                calculation_baseline = previous_value if previous_value is not None else calculation_baseline
                consumption = reconciled_daily_consumption(
                    previous_value,
                    current_value,
                    calculation_baseline,
                    change_value,
                    capacity,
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
                pending_baseline = None
            elif previous_value is None or current_value is None:
                consumption = None
            elif pending_baseline is not None and accepted_baseline is not None:
                tolerance = reading_tolerance(unit, capacity, accepted_baseline)
                if current_value <= accepted_baseline + tolerance:
                    calculation_baseline = accepted_baseline
                    consumption = max(accepted_baseline - current_value, 0)
                    if current_value < accepted_baseline:
                        accepted_baseline = current_value
                    calculation_source = "reconciled-baseline-rule"
                    rise_status = "rebound-resolved"
                else:
                    calculation_baseline = pending_baseline
                    consumption = max(pending_baseline - current_value, 0)
                    accepted_baseline = current_value if current_value < pending_baseline else pending_baseline
                    calculation_source = "confirmed-rise-baseline"
                    rise_status = "rise-confirmed"
                pending_baseline = None
            elif calculation_baseline is None:
                consumption = 0
                accepted_baseline = current_value
            elif current_value > calculation_baseline:
                rise = current_value - calculation_baseline
                consumption = 0
                if rise > reading_tolerance(unit, capacity, calculation_baseline):
                    pending_baseline = current_value
                    pending_rise = rise
                    calculation_source = "pending-rise-rule"
                    rise_status = "pending-rise"
                else:
                    calculation_source = "within-tolerance-rule"
                    rise_status = "within-tolerance"
                    accepted_baseline = current_value
            else:
                consumption = calculation_baseline - current_value
                accepted_baseline = current_value
                if calculation_baseline != previous_value:
                    calculation_source = "reconciled-baseline-rule"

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
                    "calculationBaseline": round_value(calculation_baseline),
                    "rawDeltaConsumption": round_value(raw_delta_consumption),
                    "consumption": round_value(consumption),
                    "reboundAdjustment": round_value(rebound_adjustment),
                    "pendingRise": round_value(pending_rise),
                    "riseStatus": rise_status,
                    "change": round_value(change_value),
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
            >= reading_tolerance(row["unit"], row.get("capacity"), row.get("calculationBaseline"))
        ),
        "provisionalRows": sum(1 for row in daily if row.get("stability") == "provisional"),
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

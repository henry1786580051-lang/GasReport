"""Persisted data contract. Validate before replacing either disk or UI state."""

from datetime import date
from math import isfinite
from typing import Any

ALGORITHM_VERSION = 7
MAX_DATA_BYTES = 64 * 1024 * 1024
MODEL_FIELDS = ("capacity", "remains", "capacityUnit", "switchUnit", "unit", "measurementMode", "monitoringMode")


def normalized_id(value: str) -> str:
    return "".join(value.upper().replace("％", "%").split())


def validate_data(data: Any, *, allow_legacy: bool = False) -> None:
    _validate_year(data, allow_legacy=allow_legacy, archived=False)
    if "archives" not in data:
        return
    if not isinstance(data["archives"], list) or data["algorithmVersion"] != ALGORITHM_VERSION:
        raise ValueError("本地数据字段无效：archives")
    current_year = data["readingDateRange"]["end"][:4]
    years = set()
    for archive in data["archives"]:
        _validate_year(archive, allow_legacy=False, archived=True)
        year = archive["readingDateRange"]["end"][:4]
        if archive.get("year") != year or year >= current_year or year in years:
            raise ValueError("本地数据字段无效：archives.year")
        years.add(year)


def _validate_year(data: Any, *, allow_legacy: bool, archived: bool) -> None:
    def require(condition, field):
        if not condition:
            raise ValueError(f"本地数据字段无效：{field}")

    def obj(value, field):
        require(isinstance(value, dict), field)
        return value

    def string(value):
        return isinstance(value, str) and bool(value.strip())

    def number(value, nullable=True):
        return (nullable and value is None) or (type(value) in (int, float) and isfinite(value))

    def day(value):
        try:
            return isinstance(value, str) and len(value) == 10 and date.fromisoformat(value).isoformat() == value
        except ValueError:
            return False

    obj(data, "data")
    versions = {5, 6, ALGORITHM_VERSION} if allow_legacy else {ALGORITHM_VERSION}
    if type(data.get("algorithmVersion")) is not int or data["algorithmVersion"] not in versions:
        raise ValueError("数据算法版本不受支持，请刷新页面后重新导入")
    require(string(data.get("sourceWorkbook")), "sourceWorkbook")
    if archived:
        require(not any(key in data for key in ("daily", "dataIssues", "archives")), "archives.inputs")
        require(("reportDate" not in data or day(data["reportDate"]))
                and ("generatedAt" not in data or string(data["generatedAt"])), "archives.metadata")
    else:
        require(isinstance(data.get("daily"), list) and data["daily"], "daily")
        require(isinstance(data.get("dataIssues"), list), "dataIssues")
    for key in ("gases", "inventory", "units", "months", "years", "calculationInputs", "dataCorrections", "sourceIssues"):
        require(isinstance(data.get(key), list), key)
    for key in ("gases", "units", "months", "years", "calculationInputs"):
        require(bool(data[key]), key)
    for key in ("overview", "readingDateRange", "dataQuality", "calculationOverrides"):
        obj(data.get(key), key)
    span = data["readingDateRange"]
    require(all(day(span.get(key)) for key in ("start", "end", "dailyStart", "dailyEnd")), "readingDateRange")
    require(span["start"] < span["dailyStart"] <= span["dailyEnd"] == span["end"], "readingDateRange.order")
    for key in ("latestReadingDate", "latestDailyDate"):
        require(data["overview"].get(key) == span["end"], f"overview.{key}")
    totals = obj(data["overview"].get("latestTotalsByUnit"), "overview.latestTotalsByUnit")
    require(all(number(value) and (value is None or value >= 0) for value in totals.values()), "overview.totals")
    for key in ("units", "months", "years"):
        values = data[key]
        require(all(string(value) for value in values) and len(set(values)) == len(values), key)
    require(all(day(value + "-01") for value in data["months"]), "months")
    require(all(day(value + "-01-01") for value in data["years"]), "years")

    gases, identifiers = {}, set()
    for gas in data["gases"]:
        obj(gas, "gases.item")
        no, identifier, unit = gas.get("no"), gas.get("id"), gas.get("unit")
        require(type(no) in (int, float) and number(no, False) and 0 <= no <= 9_007_199_254_740_991 and int(no) == no and no not in gases, "gas.no")
        require(string(identifier) and "|" not in identifier and normalized_id(identifier) not in identifiers, "gas.id")
        require(string(unit) and unit in data["units"], "gas.unit")
        for key in ("capacity", "remains", "latestReading"):
            require(key in gas and number(gas[key]) and (gas[key] is None or gas[key] >= 0), f"gas.{key}")
        for key in ("capacityUnit", "switchUnit"):
            require(string(gas.get(key)), f"gas.{key}")
        require(gas.get("measurementMode") in ("depleting-inventory", "liquid-inventory", "cumulative-meter"), "gas.measurementMode")
        if "configHistory" in gas:
            history = gas["configHistory"]
            require(isinstance(history, list) and history, "gas.configHistory")
            previous = ""
            for model in history:
                obj(model, "gas.configHistory.item")
                require(day(model.get("effectiveDate")) and previous < model["effectiveDate"] <= span["end"], "gas.configHistory.effectiveDate")
                previous = model["effectiveDate"]
                for key in ("capacity", "remains"):
                    require(key in model and number(model[key]) and (model[key] is None or model[key] >= 0), f"gas.configHistory.{key}")
                require(all(string(model.get(key)) for key in ("unit", "capacityUnit", "switchUnit", "monitoringMode")), "gas.configHistory.units")
                require(model["unit"] == unit and model.get("measurementMode") == gas["measurementMode"], "gas.configHistory.model")
            require(all(history[-1][key] == gas.get(key) for key in MODEL_FIELDS), "gas.configHistory.current")
        status = obj(gas.get("latestStatus"), "gas.latestStatus")
        require(status.get("status") in ("normal", "none", "warning", "critical"), "gas.latestStatus.status")
        require(all(number(status.get(key)) for key in ("distance", "usablePercent", "threshold")), "gas.latestStatus.values")
        gases[no] = gas
        identifiers.add(normalized_id(identifier))
    require(set(data["units"]) == {gas["unit"] for gas in gases.values()}, "units.gases")

    def related(item, field):
        obj(item, field)
        require(number(item.get("no"), False), field + ".no")
        gas = gases.get(item["no"])
        require(gas is not None and item.get("id") == gas["id"] and item.get("unit") == gas["unit"], field + ".gas")
        return gas

    inputs, expected = set(), set()
    all_dates = None
    for item in data["calculationInputs"]:
        obj(item, "calculationInputs.item")
        gas = related(item.get("gas"), "calculationInputs.gas")
        require(gas["no"] not in inputs, "calculationInputs.duplicate")
        inputs.add(gas["no"])
        require(all(item["gas"].get(key) == gas.get(key) for key in MODEL_FIELDS), "calculationInputs.model")
        require(("configHistory" in item["gas"]) == ("configHistory" in gas)
                and item["gas"].get("configHistory") == gas.get("configHistory"), "calculationInputs.configHistory")
        samples = item.get("samples")
        require(isinstance(samples, list) and len(samples) >= 2, "calculationInputs.samples")
        dates = []
        for sample in samples:
            obj(sample, "sample")
            require(day(sample.get("date")) and number(sample.get("value")) and "value" in sample and number(sample.get("rawValue")), "sample.values")
            require(sample["value"] is None or sample["value"] >= 0, "sample.value")
            dates.append(sample["date"])
        require(all(a < b for a, b in zip(dates, dates[1:])), "sample.date.order")
        require(dates[0] == span["start"] and dates[-1] == span["end"] and dates[1] == span["dailyStart"], "sample.date.range")
        require(all_dates is None or all_dates == dates, "sample.date.alignment")
        all_dates = dates
        if not archived:
            expected.update((gas["no"], value) for value in dates[1:])
        changes = obj(item.get("changes"), "calculationInputs.changes")
        require(all(day(key) and number(value, False) and value >= 0 and
                    (gas['measurementMode'] == 'liquid-inventory' or value <= 9_007_199_254_740_991 and int(value) == value)
                    for key, value in changes.items()), "calculationInputs.changes.values")
    require(inputs == set(gases), "calculationInputs.gases")

    actual = set()
    for row in data.get("daily", []):
        gas = related(row, "daily.item")
        key = (gas["no"], row.get("date"))
        require(day(row.get("date")) and key in expected and key not in actual, "daily.date")
        actual.add(key)
        for field in ("consumption", "reading", "previousReading", "rawReading"):
            require(field in row and number(row[field]), f"daily.{field}")
        require(row["consumption"] is None or row["consumption"] >= 0, "daily.consumption")
        require(row.get("quality") in ("confirmed", "missing", "review"), "daily.quality")
        if data["algorithmVersion"] >= 6:
            require((row["consumption"] is not None) == (row["quality"] == "confirmed"), "daily.confirmed")
        for field in ("processConsumption", "removedResidual", "change", "signedBalance"):
            require(number(row.get(field)), f"daily.{field}")
        require(row.get("relatedFillDate") is None or day(row["relatedFillDate"]), "daily.relatedFillDate")
        require(day(row.get("previousDate")), "daily.previousDate")
    require(actual == expected, "daily.complete")
    require(set(data["months"]) == {value[:7] for value in all_dates[1:]}, "months.daily")
    require(set(data["years"]) == {value[:4] for value in all_dates[1:]}, "years.daily")

    for row in data["inventory"]:
        obj(row, "inventory.item")
        require(string(row.get("id")) and number(row.get("no"), False), "inventory.id")
        require(row.get("expiry") is None or day(row["expiry"]), "inventory.expiry")
        require(number(row.get("total")) and number(row.get("daysLeft")), "inventory.values")
    for row in data["dataCorrections"]:
        obj(row, "dataCorrections.item")
        require(string(row.get("id")) and string(row.get("unit")) and day(row.get("date")), "dataCorrections.identity")
        require(number(row.get("recorded"), False) and number(row.get("corrected"), False) and row["corrected"] >= 0, "dataCorrections.values")
    for key in ("dataIssues", "sourceIssues"):
        for row in data.get(key, []):
            obj(row, key + ".item")
            require(string(row.get("type")) and string(row.get("message")) and string(row.get("id")), key + ".values")
            require(row.get("date") is None or day(row["date"]), key + ".date")
    decision_keys = set()
    for key, value in data["calculationOverrides"].items():
        obj(value, "calculationOverrides.item")
        parts = key.split("|")
        require(len(parts) == 2 and string(parts[0]) and day(parts[1]), "calculationOverrides.key")
        identity = (normalized_id(parts[0]), parts[1])
        require(identity not in decision_keys, "calculationOverrides.duplicate")
        decision_keys.add(identity)
        require(value.get("action") in ("accept-reading", "baseline-reset", "residual", "confirm-change", "reject-change")
                or (data["algorithmVersion"] == ALGORITHM_VERSION and value.get("action") == "reject-inference"), "calculationOverrides.action")
        require(number(value.get("rawReading")), "calculationOverrides.rawReading")
        require(number(value.get("removedResidual")) and (value.get("removedResidual") is None or value["removedResidual"] >= 0), "calculationOverrides.removedResidual")
        require(value.get("eventDate") is None or day(value["eventDate"]), "calculationOverrides.eventDate")
        quantity = value.get("quantity")
        require(quantity is None or (number(quantity, False) and 0 < quantity <= 9_007_199_254_740_991 and int(quantity) == quantity), "calculationOverrides.quantity")
        require(value.get("context") is None or isinstance(value["context"], dict), "calculationOverrides.context")

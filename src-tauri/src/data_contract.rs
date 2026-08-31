use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

pub const ALGORITHM_VERSION: u64 = 6;
pub const MAX_DATA_BYTES: usize = 32 * 1024 * 1024;

fn require(condition: bool, field: &str) -> Result<(), String> {
    if condition {
        Ok(())
    } else {
        Err(format!("本地数据字段无效：{field}"))
    }
}
fn text(value: &Value) -> bool {
    value.as_str().is_some_and(|s| !s.trim().is_empty())
}
fn number(value: &Value) -> bool {
    value.is_null() || value.as_f64().is_some_and(f64::is_finite)
}
fn normalized_id(value: &str) -> String {
    value
        .to_uppercase()
        .replace('％', "%")
        .split_whitespace()
        .collect()
}
fn date(value: &Value) -> bool {
    let Some(s) = value.as_str() else {
        return false;
    };
    let bytes = s.as_bytes();
    if bytes.len() != 10
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || bytes
            .iter()
            .enumerate()
            .any(|(i, b)| i != 4 && i != 7 && !b.is_ascii_digit())
    {
        return false;
    }
    let year: u32 = s[..4].parse().unwrap_or(0);
    let month: usize = s[5..7].parse().unwrap_or(0);
    let day: u32 = s[8..].parse().unwrap_or(0);
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let lengths = [
        0,
        31,
        if leap { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    year > 0 && (1..=12).contains(&month) && day > 0 && day <= lengths[month]
}
fn array<'a>(data: &'a Value, key: &str) -> Result<&'a Vec<Value>, String> {
    data[key]
        .as_array()
        .ok_or_else(|| format!("本地数据字段无效：{key}"))
}
fn string_set(values: &[Value], field: &str) -> Result<BTreeSet<String>, String> {
    require(values.iter().all(text), field)?;
    let set: BTreeSet<_> = values
        .iter()
        .map(|v| v.as_str().unwrap().to_owned())
        .collect();
    require(set.len() == values.len(), field)?;
    Ok(set)
}

pub fn validate_data(data: &Value, allow_legacy: bool) -> Result<(), String> {
    require(data.is_object(), "data")?;
    let version = data["algorithmVersion"].as_u64();
    if version != Some(ALGORITHM_VERSION) && !(allow_legacy && version == Some(5)) {
        return Err("数据算法版本不受支持，请刷新页面后重新导入".into());
    }
    require(text(&data["sourceWorkbook"]), "sourceWorkbook")?;
    for key in [
        "gases",
        "daily",
        "inventory",
        "units",
        "months",
        "years",
        "calculationInputs",
        "dataCorrections",
        "dataIssues",
        "sourceIssues",
    ] {
        array(data, key)?;
    }
    for key in [
        "gases",
        "daily",
        "units",
        "months",
        "years",
        "calculationInputs",
    ] {
        require(!array(data, key)?.is_empty(), key)?;
    }
    for key in [
        "overview",
        "readingDateRange",
        "dataQuality",
        "calculationOverrides",
    ] {
        require(data[key].is_object(), key)?;
    }
    let span = &data["readingDateRange"];
    require(
        ["start", "end", "dailyStart", "dailyEnd"]
            .iter()
            .all(|key| date(&span[key])),
        "readingDateRange",
    )?;
    let start = span["start"].as_str().unwrap();
    let end = span["end"].as_str().unwrap();
    let daily_start = span["dailyStart"].as_str().unwrap();
    require(
        start < daily_start && daily_start <= end && span["dailyEnd"] == span["end"],
        "readingDateRange.order",
    )?;
    for key in ["latestReadingDate", "latestDailyDate"] {
        require(data["overview"][key] == span["end"], key)?;
    }
    let totals = data["overview"]["latestTotalsByUnit"]
        .as_object()
        .ok_or("本地数据字段无效：overview.latestTotalsByUnit")?;
    require(
        totals
            .values()
            .all(|v| number(v) && (v.is_null() || v.as_f64().unwrap_or(-1.) >= 0.)),
        "overview.totals",
    )?;
    let units = string_set(array(data, "units")?, "units")?;
    let months = string_set(array(data, "months")?, "months")?;
    let years = string_set(array(data, "years")?, "years")?;
    require(
        months
            .iter()
            .all(|s| date(&Value::String(format!("{s}-01")))),
        "months",
    )?;
    require(
        years
            .iter()
            .all(|s| date(&Value::String(format!("{s}-01-01")))),
        "years",
    )?;
    let mut gases = BTreeMap::new();
    let mut identifiers = BTreeSet::new();
    let mut gas_units = BTreeSet::new();
    for gas in array(data, "gases")? {
        require(gas.is_object(), "gases.item")?;
        let no = gas["no"].as_f64().ok_or("本地数据字段无效：gas.no")?;
        require(
            no >= 0.
                && no <= 9_007_199_254_740_991.
                && no.fract() == 0.
                && !gases.contains_key(&(no as u64)),
            "gas.no",
        )?;
        require(text(&gas["id"]) && text(&gas["unit"]), "gas.id")?;
        let id = gas["id"].as_str().unwrap();
        let unit = gas["unit"].as_str().unwrap();
        require(
            !id.contains('|') && identifiers.insert(normalized_id(id)),
            "gas.id",
        )?;
        require(units.contains(unit), "gas.unit")?;
        for key in ["capacity", "remains", "latestReading"] {
            require(
                gas.get(key).is_some()
                    && number(&gas[key])
                    && (gas[key].is_null() || gas[key].as_f64().unwrap_or(-1.) >= 0.),
                key,
            )?;
        }
        require(
            text(&gas["capacityUnit"]) && text(&gas["switchUnit"]),
            "gas.units",
        )?;
        require(
            matches!(
                gas["measurementMode"].as_str(),
                Some("depleting-inventory" | "liquid-inventory" | "cumulative-meter")
            ),
            "gas.measurementMode",
        )?;
        let status = &gas["latestStatus"];
        require(
            status.is_object()
                && matches!(
                    status["status"].as_str(),
                    Some("normal" | "none" | "warning" | "critical")
                ),
            "gas.latestStatus",
        )?;
        require(
            ["distance", "usablePercent", "threshold"]
                .iter()
                .all(|key| number(&status[key])),
            "gas.latestStatus.values",
        )?;
        gases.insert(no as u64, gas);
        gas_units.insert(unit.to_owned());
    }
    require(units == gas_units, "units.gases")?;
    let related = |item: &Value| -> Result<u64, String> {
        require(item.is_object(), "related.gas")?;
        let number = item["no"].as_f64().ok_or("本地数据字段无效：related.no")?;
        require(number >= 0. && number.fract() == 0., "related.no")?;
        let no = number as u64;
        let gas = gases.get(&no).ok_or("本地数据字段无效：related.gas")?;
        require(
            item["id"] == gas["id"] && item["unit"] == gas["unit"],
            "related.gas",
        )?;
        Ok(no)
    };
    let mut inputs = BTreeSet::new();
    let mut expected = BTreeSet::new();
    let mut all_dates: Option<Vec<String>> = None;
    for item in array(data, "calculationInputs")? {
        require(item.is_object(), "calculationInputs.item")?;
        let no = related(&item["gas"])?;
        require(inputs.insert(no), "calculationInputs.duplicate")?;
        require(
            [
                "capacity",
                "remains",
                "capacityUnit",
                "switchUnit",
                "measurementMode",
                "monitoringMode",
            ]
            .iter()
            .all(|key| item["gas"][key] == gases[&no][key]),
            "calculationInputs.model",
        )?;
        let samples = array(item, "samples")?;
        require(samples.len() >= 2, "calculationInputs.samples")?;
        let mut dates = Vec::new();
        for sample in samples {
            require(
                sample.is_object()
                    && date(&sample["date"])
                    && sample.get("value").is_some()
                    && number(&sample["value"])
                    && number(&sample["rawValue"]),
                "sample.values",
            )?;
            require(
                sample["value"].is_null() || sample["value"].as_f64().unwrap_or(-1.) >= 0.,
                "sample.value",
            )?;
            dates.push(sample["date"].as_str().unwrap().to_owned());
        }
        require(
            dates.windows(2).all(|pair| pair[0] < pair[1]),
            "sample.date.order",
        )?;
        require(
            dates[0] == start && dates.last().unwrap() == end && dates[1] == daily_start,
            "sample.date.range",
        )?;
        require(
            all_dates.as_ref().is_none_or(|old| *old == dates),
            "sample.date.alignment",
        )?;
        expected.extend(dates.iter().skip(1).map(|day| (no, day.clone())));
        all_dates = Some(dates);
        let changes = item["changes"]
            .as_object()
            .ok_or("本地数据字段无效：calculationInputs.changes")?;
        require(
            changes.iter().all(|(key, value)| {
                date(&Value::String(key.clone()))
                    && value.as_f64().is_some_and(|n| {
                        n.is_finite()
                            && n >= 0.
                            && (item["gas"]["measurementMode"] == "liquid-inventory"
                                || n <= 9_007_199_254_740_991. && n.fract() == 0.)
                    })
            }),
            "calculationInputs.changes.values",
        )?;
    }
    require(
        inputs == gases.keys().copied().collect(),
        "calculationInputs.gases",
    )?;
    let mut actual = BTreeSet::new();
    for row in array(data, "daily")? {
        let no = related(row)?;
        require(date(&row["date"]), "daily.date")?;
        let key = (no, row["date"].as_str().unwrap().to_owned());
        require(expected.contains(&key) && actual.insert(key), "daily.date")?;
        for field in ["consumption", "reading", "previousReading", "rawReading"] {
            require(row.get(field).is_some() && number(&row[field]), field)?;
        }
        require(
            row["consumption"].is_null() || row["consumption"].as_f64().unwrap_or(-1.) >= 0.,
            "daily.consumption",
        )?;
        require(
            matches!(
                row["quality"].as_str(),
                Some("confirmed" | "missing" | "review")
            ),
            "daily.quality",
        )?;
        if version == Some(ALGORITHM_VERSION) {
            require(
                !row["consumption"].is_null() == (row["quality"] == "confirmed"),
                "daily.confirmed",
            )?;
        }
        require(
            ["processConsumption", "removedResidual", "change"]
                .iter()
                .all(|field| number(&row[field])),
            "daily.values",
        )?;
        require(date(&row["previousDate"]), "daily.previousDate")?;
    }
    require(actual == expected, "daily.complete")?;
    require(
        months
            == expected
                .iter()
                .map(|(_, day)| day[..7].to_owned())
                .collect(),
        "months.daily",
    )?;
    require(
        years
            == expected
                .iter()
                .map(|(_, day)| day[..4].to_owned())
                .collect(),
        "years.daily",
    )?;
    for row in array(data, "inventory")? {
        require(
            row.is_object() && text(&row["id"]) && row["no"].is_number(),
            "inventory.id",
        )?;
        require(
            row["expiry"].is_null() || date(&row["expiry"]),
            "inventory.expiry",
        )?;
        require(
            number(&row["total"]) && number(&row["daysLeft"]),
            "inventory.values",
        )?;
    }
    for row in array(data, "dataCorrections")? {
        require(
            row.is_object() && text(&row["id"]) && text(&row["unit"]) && date(&row["date"]),
            "dataCorrections.identity",
        )?;
        require(
            row["recorded"].is_number() && row["corrected"].as_f64().is_some_and(|n| n >= 0.),
            "dataCorrections.values",
        )?;
    }
    for key in ["dataIssues", "sourceIssues"] {
        for row in array(data, key)? {
            require(
                row.is_object() && text(&row["type"]) && text(&row["message"]) && text(&row["id"]),
                "issues.values",
            )?;
            require(row["date"].is_null() || date(&row["date"]), "issues.date")?;
        }
    }
    let mut decision_keys = BTreeSet::new();
    for (key, value) in data["calculationOverrides"].as_object().unwrap() {
        let parts: Vec<_> = key.split('|').collect();
        require(
            parts.len() == 2
                && !parts[0].trim().is_empty()
                && date(&Value::String(parts[1].into())),
            "calculationOverrides.key",
        )?;
        require(
            decision_keys.insert((normalized_id(parts[0]), parts[1])),
            "calculationOverrides.duplicate",
        )?;
        require(
            value.is_object()
                && matches!(
                    value["action"].as_str(),
                    Some(
                        "accept-reading"
                            | "baseline-reset"
                            | "residual"
                            | "confirm-change"
                            | "reject-change"
                    )
                ),
            "calculationOverrides.action",
        )?;
        require(
            number(&value["rawReading"]),
            "calculationOverrides.rawReading",
        )?;
        require(
            number(&value["removedResidual"])
                && (value["removedResidual"].is_null()
                    || value["removedResidual"].as_f64().is_some_and(|n| n >= 0.)),
            "calculationOverrides.removedResidual",
        )?;
        require(
            value["eventDate"].is_null() || date(&value["eventDate"]),
            "calculationOverrides.eventDate",
        )?;
        require(
            value["quantity"].is_null()
                || value["quantity"]
                    .as_f64()
                    .is_some_and(|n| n > 0. && n <= 9_007_199_254_740_991. && n.fract() == 0.),
            "calculationOverrides.quantity",
        )?;
        require(
            value["context"].is_null() || value["context"].is_object(),
            "calculationOverrides.context",
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    pub fn fixture() -> Value {
        serde_json::from_str(include_str!("../../tests/fixtures/snapshot.json")).unwrap()
    }
    #[test]
    fn shared_contract_cases() {
        validate_data(&fixture(), false).unwrap();
        let cases: Vec<Value> =
            serde_json::from_str(include_str!("../../tests/fixtures/invalid-snapshots.json"))
                .unwrap();
        for case in cases {
            let mut data = fixture();
            let mut pointer = &mut data;
            for key in case["path"].as_array().unwrap() {
                pointer = if let Some(index) = key.as_u64() {
                    &mut pointer[index as usize]
                } else {
                    &mut pointer[key.as_str().unwrap()]
                };
            }
            *pointer = case["value"].clone();
            assert!(validate_data(&data, false).is_err(), "{}", case["name"]);
        }
    }
    #[test]
    fn legacy_is_load_only() {
        let mut data = fixture();
        data["algorithmVersion"] = 5.into();
        assert!(validate_data(&data, true).is_ok());
        assert!(validate_data(&data, false).is_err());
    }
}

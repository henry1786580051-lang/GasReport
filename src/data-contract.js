(function (root) {
  "use strict";
  const VERSION = 7;
  const normalizedId = value => value.toUpperCase().replace(/％/g, "%").replace(/\s+/g, "");
  const isDate = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;

  function validate(data, {allowLegacy = false} = {}, archived = false) {
    const require = (condition, field) => { if (!condition) throw new Error(`本地数据字段无效：${field}`); };
    const object = (value, field) => { require(value !== null && typeof value === "object" && !Array.isArray(value), field); return value; };
    const string = value => typeof value === "string" && value.trim().length > 0;
    const number = (value, nullable = true) => (nullable && value === null) || (typeof value === "number" && Number.isFinite(value));
    const optionalNumber = value => value === undefined || number(value);
    const sameSet = (a, b) => a.size === b.size && [...a].every(value => b.has(value));
    object(data, "data");
    if (!(allowLegacy ? [5, 6, VERSION] : [VERSION]).includes(data.algorithmVersion)) throw new Error("数据算法版本不受支持，请刷新页面后重新导入");
    require(string(data.sourceWorkbook), "sourceWorkbook");
    for (const key of ["gases", "inventory", "units", "months", "years", "calculationInputs", "dataCorrections", "sourceIssues", ...(archived ? [] : ["daily","dataIssues"])]) require(Array.isArray(data[key]), key);
    for (const key of ["gases", "units", "months", "years", "calculationInputs", ...(archived ? [] : ["daily"])]) require(data[key].length > 0, key);
    for (const key of ["overview", "readingDateRange", "dataQuality", "calculationOverrides"]) object(data[key], key);
    const span = data.readingDateRange;
    require(["start", "end", "dailyStart", "dailyEnd"].every(key => isDate(span[key])), "readingDateRange");
    require(span.start < span.dailyStart && span.dailyStart <= span.dailyEnd && span.dailyEnd === span.end, "readingDateRange.order");
    for (const key of ["latestReadingDate", "latestDailyDate"]) require(data.overview[key] === span.end, `overview.${key}`);
    require(Object.values(object(data.overview.latestTotalsByUnit, "overview.latestTotalsByUnit")).every(value => number(value) && (value === null || value >= 0)), "overview.totals");
    for (const key of ["units", "months", "years"]) require(data[key].every(string) && new Set(data[key]).size === data[key].length, key);
    require(data.months.every(value => isDate(`${value}-01`)), "months");
    require(data.years.every(value => isDate(`${value}-01-01`)), "years");
    const gases = new Map(), ids = new Set();
    for (const gas of data.gases) {
      object(gas, "gases.item");
      require(Number.isSafeInteger(gas.no) && gas.no >= 0 && !gases.has(gas.no), "gas.no");
      require(string(gas.id) && !gas.id.includes("|") && !ids.has(normalizedId(gas.id)), "gas.id");
      require(string(gas.unit) && data.units.includes(gas.unit), "gas.unit");
      for (const key of ["capacity", "remains", "latestReading"]) require(number(gas[key]) && (gas[key] === null || gas[key] >= 0), `gas.${key}`);
      for (const key of ["capacityUnit", "switchUnit"]) require(string(gas[key]), `gas.${key}`);
      require(["depleting-inventory", "liquid-inventory", "cumulative-meter"].includes(gas.measurementMode), "gas.measurementMode");
      const status = object(gas.latestStatus, "gas.latestStatus");
      require(["normal", "none", "warning", "critical"].includes(status.status), "gas.latestStatus.status");
      require(["distance", "usablePercent", "threshold"].every(key => optionalNumber(status[key])), "gas.latestStatus.values");
      gases.set(gas.no, gas); ids.add(normalizedId(gas.id));
    }
    require(sameSet(new Set(data.units), new Set(data.gases.map(gas => gas.unit))), "units.gases");
    const related = (item, field) => {
      object(item, field);
      const gas = gases.get(item.no);
      require(gas && item.id === gas.id && item.unit === gas.unit, `${field}.gas`);
      return gas;
    };
    const fields = ["capacity", "remains", "capacityUnit", "switchUnit", "unit", "measurementMode", "monitoringMode"];
    const inputs = new Set(), expected = new Set();
    let allDates = null;
    for (const item of data.calculationInputs) {
      object(item, "calculationInputs.item");
      const gas = related(item.gas, "calculationInputs.gas");
      require(!inputs.has(gas.no), "calculationInputs.duplicate"); inputs.add(gas.no);
      require(["capacity", "remains", "capacityUnit", "switchUnit", "measurementMode", "monitoringMode"].every(key => item.gas[key] === gas[key]), "calculationInputs.model");
      if (gas.configHistory !== undefined || item.gas.configHistory !== undefined) {
        const history = gas.configHistory, other = item.gas.configHistory;
        require(Array.isArray(history) && history.length > 0 && Array.isArray(other) && history.length === other.length, "configHistory");
        for (const [index, config] of history.entries()) {
          object(config, "configHistory.item");
          require(isDate(config.effectiveDate) && config.effectiveDate <= span.end && (!index || config.effectiveDate > history[index-1].effectiveDate), "configHistory.date");
          require(config.unit === gas.unit && ["capacity","remains"].every(k => number(config[k]) && (config[k] === null || config[k]>=0))
            && fields.slice(2).every(k=>string(config[k])) && config.measurementMode === gas.measurementMode, "configHistory.model");
          require([...fields,"effectiveDate"].every(k=>config[k] === other[index]?.[k]), "configHistory.input");
        }
        require(fields.every(k=>history.at(-1)[k] === gas[k]), "configHistory.current");
      }
      require(Array.isArray(item.samples) && item.samples.length >= 2, "calculationInputs.samples");
      const dates = item.samples.map(sample => {
        object(sample, "sample");
        require(isDate(sample.date) && number(sample.value) && optionalNumber(sample.rawValue), "sample.values");
        require(sample.value === null || sample.value >= 0, "sample.value");
        return sample.date;
      });
      require(dates.every((day, i) => !i || dates[i - 1] < day), "sample.date.order");
      require(dates[0] === span.start && dates.at(-1) === span.end && dates[1] === span.dailyStart, "sample.date.range");
      require(allDates === null || JSON.stringify(allDates) === JSON.stringify(dates), "sample.date.alignment"); allDates = dates;
      dates.slice(1).forEach(day => expected.add(`${gas.no}|${day}`));
      require(Object.entries(object(item.changes, "calculationInputs.changes")).every(([day, value]) => isDate(day) && number(value, false) && value >= 0 && (gas.measurementMode === "liquid-inventory" || Number.isSafeInteger(value))), "calculationInputs.changes.values");
    }
    require(sameSet(inputs, new Set(gases.keys())), "calculationInputs.gases");
    const actual = new Set();
    for (const row of archived ? [] : data.daily) {
      const gas = related(row, "daily.item"), key = `${gas.no}|${row.date}`;
      require(isDate(row.date) && expected.has(key) && !actual.has(key), "daily.date"); actual.add(key);
      for (const field of ["consumption", "reading", "previousReading", "rawReading"]) require(number(row[field]), `daily.${field}`);
      require(row.consumption === null || row.consumption >= 0, "daily.consumption");
      require(["confirmed", "missing", "review"].includes(row.quality), "daily.quality");
      if (data.algorithmVersion >= 6) require((row.consumption !== null) === (row.quality === "confirmed"), "daily.confirmed");
      for (const field of ["processConsumption", "removedResidual", "change"]) require(optionalNumber(row[field]), `daily.${field}`);
      require(optionalNumber(row.signedBalance) && (row.relatedFillDate == null || isDate(row.relatedFillDate)), "daily.balance");
      require(isDate(row.previousDate), "daily.previousDate");
    }
    if (!archived) require(sameSet(actual, expected), "daily.complete");
    require(sameSet(new Set(data.months), new Set(allDates.slice(1).map(day => day.slice(0, 7)))), "months.daily");
    require(sameSet(new Set(data.years), new Set(allDates.slice(1).map(day => day.slice(0, 4)))), "years.daily");
    for (const row of data.inventory) {
      object(row, "inventory.item");
      require(string(row.id) && number(row.no, false), "inventory.id");
      require(row.expiry == null || isDate(row.expiry), "inventory.expiry");
      require(optionalNumber(row.total) && optionalNumber(row.daysLeft), "inventory.values");
    }
    for (const row of data.dataCorrections) {
      object(row, "dataCorrections.item");
      require(string(row.id) && string(row.unit) && isDate(row.date), "dataCorrections.identity");
      require(number(row.recorded, false) && number(row.corrected, false) && row.corrected >= 0, "dataCorrections.values");
    }
    for (const key of archived ? ["sourceIssues"] : ["dataIssues", "sourceIssues"]) for (const row of data[key]) {
      object(row, `${key}.item`);
      require(string(row.type) && string(row.message) && string(row.id), `${key}.values`);
      require(row.date == null || isDate(row.date), `${key}.date`);
    }
    const decisionKeys = new Set();
    for (const [key, value] of Object.entries(data.calculationOverrides)) {
      object(value, "calculationOverrides.item");
      const parts = key.split("|");
      require(parts.length === 2 && string(parts[0]) && isDate(parts[1]), "calculationOverrides.key");
      const identity = `${normalizedId(parts[0])}|${parts[1]}`;
      require(!decisionKeys.has(identity), "calculationOverrides.duplicate"); decisionKeys.add(identity);
      require(value.action !== "reject-inference" || data.algorithmVersion === VERSION, "calculationOverrides.version");
      require(["accept-reading", "baseline-reset", "residual", "confirm-change", "reject-change", "reject-inference"].includes(value.action), "calculationOverrides.action");
      require(optionalNumber(value.rawReading), "calculationOverrides.rawReading");
      require(optionalNumber(value.removedResidual) && (value.removedResidual == null || value.removedResidual >= 0), "calculationOverrides.removedResidual");
      require(value.eventDate == null || isDate(value.eventDate), "calculationOverrides.eventDate");
      require(value.quantity == null || (Number.isSafeInteger(value.quantity) && value.quantity > 0), "calculationOverrides.quantity");
      if (value.context != null) object(value.context, "calculationOverrides.context");
    }
    if (archived) {
      require((data.reportDate === undefined || isDate(data.reportDate)) && (data.generatedAt === undefined || string(data.generatedAt)), "archive.metadata");
      require(data.year === span.end.slice(0, 4) && !("archives" in data || "daily" in data || "dataIssues" in data), "archive");
    } else if (data.archives !== undefined) {
      require(data.algorithmVersion === VERSION && Array.isArray(data.archives), "archives");
      const years = new Set([span.end.slice(0,4)]);
      for (const entry of data.archives) {
        validate(entry, {}, true);
        require(entry.year < span.end.slice(0,4) && !years.has(entry.year), "archives.year");
        years.add(entry.year);
      }
    }
    return data;
  }
  root.GasDataContract = {VERSION, validate, normalizedId, isDate};
})(typeof window === "undefined" ? globalThis : window);

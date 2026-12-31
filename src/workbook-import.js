(function (window) {
  "use strict";
  const DATA_ALGORITHM_VERSION = window.GasDataContract.VERSION;
  const GAS_MONITORING_RULES = Object.create(null);
  function configureMonitoring(rules) {
    for (const [id,rule] of Object.entries(rules)) {
      GAS_MONITORING_RULES[normalizedId(id)] = Object.freeze({...rule});
    }
    Object.freeze(GAS_MONITORING_RULES);
  }

  function unique(values) {
    return Array.from(new Set(values.filter(Boolean)));
  }

  function localDateIso(date = new Date()) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  function excelDateToIso(value) {
    if (value instanceof Date && !Number.isNaN(value.getTime())) {
      const year = value.getFullYear();
      const month = String(value.getMonth() + 1).padStart(2, "0");
      const day = String(value.getDate()).padStart(2, "0");
      return `${year}-${month}-${day}`;
    }
    if (typeof value === "number" && window.XLSX?.SSF) {
      const parsed = XLSX.SSF.parse_date_code(value);
      if (parsed) {
        const month = String(parsed.m).padStart(2, "0");
        const day = String(parsed.d).padStart(2, "0");
        return `${parsed.y}-${month}-${day}`;
      }
    }
    if (typeof value === "string") {
      const text = value.trim();
      const match = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
      if (match) {
        return `${match[1]}-${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}`;
      }
    }
    return null;
  }

  function numeric(value) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() !== "") {
      const number = Number(value);
      if (Number.isFinite(number)) return number;
    }
    return null;
  }

  function text(value) {
    return value === null || value === undefined ? "" : String(value).trim();
  }

  function rounded(value, digits = 3) {
    if (value === null || value === undefined || Number.isNaN(Number(value))) return null;
    const factor = 10 ** digits;
    return Math.round(Number(value) * factor) / factor;
  }

  function correctedReading(id, day, unit, value, corrections, issues, no) {
    const correction = corrections.get(`${normalizedId(id)}|${day}`);
    if (!correction) return value;
    if (unit !== normalizeUnit(correction.unit) || ![correction.recorded, correction.corrected].includes(value)) {
      issues.push({type: "reading-correction-stale", severity: "warning", no, id, date: day, unit,
        message: "源表读数或单位已变化，原本地修正未应用，请重新核对。"});
      return value;
    }
    correction.applied = value === correction.recorded;
    return correction.corrected;
  }

  function normalizeUnit(value) {
    const unit = text(value).replace(/³/g, "3");
    return ({kg: "kg", psi: "psi", t: "t", m3: "m3", nm3: "Nm3"})[unit.toLowerCase()] || unit;
  }

  function normalizedChangeId(value) {
    return normalizedId(text(value).replace(/\s*(液氮充装量|充装量|换瓶数量|换瓶量)\s*$/, ""));
  }

  function normalizedId(value) {
    return String(value || "").trim().toUpperCase().replace(/％/g, "%").replace(/\s+/g, "");
  }

  function percentile(values, ratio) {
    if (!values.length) return null;
    const ordered = [...values].sort((a, b) => a - b);
    const position = (ordered.length - 1) * ratio;
    const lower = Math.floor(position);
    const upper = Math.min(lower + 1, ordered.length - 1);
    const fraction = position - lower;
    return ordered[lower] + (ordered[upper] - ordered[lower]) * fraction;
  }

  function measurementMode(unit, id) {
    const normalizedUnit = String(unit || "").toLowerCase().replace(/³/g, "3");
    if (normalizedUnit === "t" || String(id || "").toUpperCase().includes("LIN")) return "liquid-inventory";
    if (["nm3", "m3"].includes(normalizedUnit)) return "cumulative-meter";
    return "depleting-inventory";
  }

  function hardReadingIssue(value, unit, capacity, capacityUnit, monitoringRule) {
    if (value === null) return null;
    if (value < 0) return "读数不能为负数";
    if (monitoringRule || capacity === null || capacity <= 0) return null;
    if (String(unit || "").toLowerCase() !== String(capacityUnit || "").toLowerCase()) return null;
    const upperRatio = String(unit || "").toLowerCase() === "psi" ? 1.3 : 1.5;
    return value > capacity * upperRatio ? `读数超过满瓶值的 ${upperRatio.toFixed(1)} 倍` : null;
  }

  function inferredCylinderChange(previousValue, currentValue, capacity, remains, monitoringRule = null) {
    if (monitoringRule?.mode === "pressure-meter") return false;
    if (previousValue === null || currentValue === null || capacity === null || capacity <= 0) return false;

    // Infer a credible cylinder reset. Most switches happen near the configured
    // change value, but manual early replacement can occur while a cylinder still
    // has usable pressure. Each path requires a large upward reset, so ordinary
    // pressure fluctuation is not classified as a cylinder change.
    const switchValue = remains === null ? 0 : remains;
    const usableSpan = Math.max(capacity - switchValue, 1);
    const lowToFullReset =
      currentValue >= capacity * 0.7 &&
      currentValue <= capacity * 1.05 &&
      previousValue <= switchValue + usableSpan * 0.25 &&
      currentValue > previousValue &&
      currentValue - previousValue >= capacity * 0.25;
    const fullRecoveryReset =
      currentValue >= capacity * 0.85 &&
      currentValue <= capacity * 1.05 &&
      previousValue <= capacity * 0.6 &&
      currentValue > previousValue &&
      currentValue - previousValue >= capacity * 0.35;
    const earlyReplacementReset =
      currentValue >= capacity * 0.6 &&
      currentValue <= capacity * 1.05 &&
      previousValue <= switchValue + usableSpan * 0.25 &&
      currentValue > previousValue &&
      currentValue - previousValue >= capacity * 0.35;
    return lowToFullReset || fullRecoveryReset || earlyReplacementReset;
  }

  function recordedCylinderChange(previousValue, currentValue, capacity, remains, monitoringRule = null) {
    if (inferredCylinderChange(previousValue, currentValue, capacity, remains, monitoringRule)) return true;
    if (monitoringRule?.mode === "pressure-meter") return false;
    if (previousValue === null || currentValue === null || capacity === null || capacity <= 0) return false;
    return (
      currentValue > previousValue &&
      currentValue >= capacity * 0.75 &&
      currentValue <= capacity * 1.15 &&
      currentValue - previousValue >= capacity * 0.2
    );
  }

  function readingTolerance(unit, capacity, baseline) {
    const normalizedUnit = String(unit || "").toLowerCase();
    if (normalizedUnit === "kg") return Math.max(capacity && capacity >= 100 ? 0.5 : 0.1, (capacity || 0) * 0.002);
    if (normalizedUnit === "t") return 0.05;
    if (normalizedUnit === "psi") return Math.max(5, Math.abs(baseline || 0) * 0.005);
    return 0;
  }

  function adaptiveReadingTolerance(unit, capacity, baseline, orderedReadings, changeDays = new Set()) {
    const positiveValues = orderedReadings.map((item) => item.value).filter((value) => typeof value === "number" && value > 0);
    const reference = percentile(positiveValues, 0.5) || Math.abs(baseline || 0);
    const baseTolerance = readingTolerance(unit, capacity, reference);
    const rises = [];
    for (let index = 1; index < orderedReadings.length; index += 1) {
      const current = orderedReadings[index];
      const previous = orderedReadings[index - 1].value;
      if (changeDays.has(current.date) || previous === null || current.value === null || previous <= 0) continue;
      const rise = current.value - previous;
      const scale = capacity !== null && capacity > 0 ? capacity : Math.max(previous, reference, 1);
      if (rise > 0 && rise < scale * 0.15) rises.push(rise);
    }
    if (rises.length < 10) return baseTolerance;
    const observedP90 = percentile(rises, 0.9);
    if (observedP90 === null) return baseTolerance;
    const scale = capacity !== null && capacity > 0 ? capacity : Math.max(reference, 1);
    const adaptiveCap = Math.max(baseTolerance, scale * 0.03);
    return Math.max(baseTolerance, Math.min(observedP90, adaptiveCap));
  }

  function daysBetween(startIso, endIso) {
    const start = new Date(`${startIso}T00:00:00`);
    const end = new Date(`${endIso}T00:00:00`);
    return Math.round((start.getTime() - end.getTime()) / 86400000);
  }

  function readingStatus(latest, capacity, remains, monitoringRule = null, dimensions = null) {
    const unknown = {status: "none", distance: null, usablePercent: null, threshold: null};
    if (dimensions && normalizeUnit(dimensions.unit) !== normalizeUnit(dimensions.switchUnit)) return unknown;
    if (monitoringRule?.mode === "pressure-meter") {
      if (latest === null || latest <= 0) return { status: "none", distance: null, usablePercent: null, threshold: null };
      const threshold = monitoringRule.switchThreshold;
      const warningThreshold = monitoringRule.warningThreshold ?? threshold;
      const distance = latest - threshold;
      return {
        status: latest <= threshold ? "critical" : latest <= warningThreshold ? "warning" : "normal",
        distance: rounded(distance),
        usablePercent: null,
        threshold: rounded(threshold),
      };
    }
    if ((dimensions && normalizeUnit(dimensions.unit) !== normalizeUnit(dimensions.capacityUnit)) ||
        latest === null || capacity === null || remains === null || latest <= 0 || capacity <= remains) {
      return { status: "none", distance: null, usablePercent: null, threshold: null };
    }
    const span = Math.max(capacity - remains, 1);
    const distance = latest - remains;
    const usablePercent = Math.max(Math.min(distance / span, 1), -1);
    const threshold = remains + span * 0.12;
    let status = "normal";
    if (latest <= remains) status = "critical";
    else if (latest <= threshold) status = "warning";
    return {
      status,
      distance: rounded(distance),
      usablePercent: rounded(usablePercent, 4),
      threshold: rounded(threshold),
    };
  }

  function expiryStatus(daysLeft) {
    if (daysLeft === null || daysLeft === undefined) return "none";
    if (daysLeft < 0) return "expired";
    if (daysLeft <= 30) return "critical";
    return "normal";
  }

  function sheetRows(workbook, name) {
    const sheet = workbook.Sheets[name];
    if (!sheet) throw new Error(`缺少工作表：${name}`);
    return XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: null });
  }

  function fullLevel(gas,values,issues) {
    const {no,id,unit,capacity,capacityUnit,measurementMode} = gas;
    if (normalizeUnit(capacityUnit) !== unit) return null;
    if (measurementMode !== "depleting-inventory" || GAS_MONITORING_RULES[normalizedId(id)] || !(capacity > 0)) return capacity;
    const positives = Array.from(values).filter(v=>v>0);
    if (positives.filter(v=>v>capacity*1.05).length < 10) return capacity;
    const high = percentile(positives,.95);
    if (high<=capacity || high>capacity*1.25) return capacity;
    issues.push({type:"capacity-drift", severity:"warning", no, id, date:null, unit, reading:rounded(high),
      message:`历史高位读数长期高于满瓶设定 ${rounded(capacity)} ${capacityUnit}，换瓶识别暂按历史高位校准。`});
    return rounded(high);
  }

  function buildDataFromWorkbook(workbook, sourceWorkbook, calculationOverrides = {}, readingCorrections = [], previous = null) {
    const readingRows = sheetRows(workbook, "Reading Taken");
    const changeRows = sheetRows(workbook, workbook.Sheets["Gas  Change"] ? "Gas  Change" : "Gas Change");
    const fabRows = sheetRows(workbook, "S.G-FAB");
    const inventoryRows = sheetRows(workbook, "Cylinder Inventory");
    const dataIssues = [];

    const readingDataRows = readingRows.slice(2).filter((row) => numeric(row?.[0]) !== null && text(row?.[2]));
    const readingDateCandidates = [];
    (readingRows[1] || []).forEach((value, index) => {
      if (index >= 3) {
        const iso = excelDateToIso(value);
        if (iso) {
          const populated = readingDataRows.filter((row) => numeric(row?.[index]) !== null).length;
          readingDateCandidates.push({ date: iso, col: index, populated });
        }
      }
    });
    const minimumLatestPopulation = Math.max(1, Math.ceil(readingDataRows.length / 2));
    let latestCandidateIndex = -1;
    for (let index = readingDateCandidates.length - 1; index >= 0; index -= 1) {
      if (readingDateCandidates[index].populated >= minimumLatestPopulation) {
        latestCandidateIndex = index;
        break;
      }
    }
    if (latestCandidateIndex < 0) throw new Error("Reading Taken 没有达到最低完整度的有效日期列");
    const readingDates = readingDateCandidates.slice(0, latestCandidateIndex + 1);
    const latestPopulation = readingDateCandidates[latestCandidateIndex].populated;
    const trailingBlankDateColumns = readingDateCandidates.length - latestCandidateIndex - 1;
    const incomplete = readingDateCandidates.slice(latestCandidateIndex+1).filter(item=>item.populated);
    if (incomplete.length) dataIssues.push({type:"partial-dates",severity:"warning",no:0,id:"Reading Taken",
      date:readingDates.at(-1).date,unit:"",count:incomplete.length,
      message:"未纳入读数不足半数的末尾日期：" + incomplete.map(item=>item.date).join("、")});
    // A new year may start without the Dec 31 column. Resolve each opening by ID
    // and unit in the year ledger, never by its row number in last year's file.
    if (readingDates[0]?.date.endsWith("-01-01") && previous?.readingDateRange?.end) {
      const opening = String(Number(readingDates[0].date.slice(0,4))-1) + "-12-31";
      if (previous.readingDateRange.end === opening || previous.readingDateRange.start === opening || previous.archives?.some(a=>a.readingDateRange.end===opening)) {
        readingDates.unshift({date:opening,col:-1,populated:0});
      }
    }
    if (readingDates.length < 2) {
      throw new Error("Reading Taken 至少需要两个有效日期列");
    }
    for (let index = 1; index < readingDates.length; index += 1) {
      if (readingDates[index].date <= readingDates[index - 1].date) {
        throw new Error("Reading Taken 日期必须按时间递增且不能重复");
      }
    }

    const changeDateCols = new Map();
    (changeRows[1] || []).forEach((value, index) => {
      if (index >= 2) {
        const iso = excelDateToIso(value);
        if (iso) {
          if (changeDateCols.has(iso)) throw new Error(`Gas Change 存在重复日期：${iso}`);
          changeDateCols.set(iso, index);
        }
      }
    });

    const fabByNo = new Map();
    const fabById = new Map();
    // SheetJS can omit leading empty rows, so identify data rows by content
    // instead of relying on the workbook's visual row number.
    for (let r = 0; r < fabRows.length; r += 1) {
      const row = fabRows[r] || [];
      const no = numeric(row[0]);
      const id = text(row[2]);
      if (no === null || !id) continue;
      const item = {
        no,
        unit: normalizeUnit(row[1]),
        gasCabinet: id,
        capacity: numeric(row[3]),
        remains: numeric(row[8]),
      };
      if (fabById.has(normalizedId(id))) throw new Error(`S.G-FAB 存在重复气柜标识：${id}`);
      fabByNo.set(no, item);
      fabById.set(normalizedId(id), item);
    }

    const changeById = new Map(), changeByNo = new Map();
    for (let r = 2; r < changeRows.length; r += 1) {
      const row = changeRows[r] || [];
      const no = numeric(row[0]), id = text(row[1]);
      if (no === null && !id) continue;
      const map = new Map();
      for (const [day, col] of changeDateCols.entries()) {
        const value = numeric(row[col]);
        if (value === null && text(row[col])) throw new Error(`Gas Change ${id || no} ${day} 数量无效`);
        if (value) map.set(day, value);
      }
      if (!id) {
        if (map.size) throw new Error(`Gas Change 编号 ${no} 有操作记录但缺少气柜标识`);
        continue;
      }
      if (changeById.has(normalizedChangeId(id))) throw new Error(`Gas Change 存在重复气柜标识：${id}`);
      const item = {no, id, changes: map};
      changeById.set(normalizedChangeId(id), item);
      changeByNo.set(no, item);
    }

    const latestReadingDate = readingDates.at(-1)?.date || null;
    const calculationInputs = [];
    const gases = [];
    const daily = [];
    const corrections = new Map(readingCorrections.map(item => [`${normalizedId(item.id)}|${item.date}`, {...item, applied: false}]));
    const seenGasNumbers = new Set(), seenGasIds = new Set();

    for (let r = 2; r < readingRows.length; r += 1) {
      const row = readingRows[r] || [];
      const no = numeric(row[0]);
      const unit = normalizeUnit(row[1]);
      const id = text(row[2]);
      if (no === null || !id) continue;
      if (!unit) throw new Error(`${id} 缺少 Reading Taken 计量单位`);
      if (!Number.isSafeInteger(no) || no < 0 || seenGasNumbers.has(no)) throw new Error(`Reading Taken 编号无效或重复：${no}`);
      if (seenGasIds.has(normalizedId(id))) throw new Error(`Reading Taken 存在重复气柜标识：${id}`);
      seenGasNumbers.add(no);
      seenGasIds.add(normalizedId(id));

      const fabForNo = fabByNo.get(no);
      const fabForId = fabById.get(normalizedId(id));
      const fab = fabForId || {};
      const metadataMatched = Boolean(fabForId);
      if (fabForNo && normalizedId(fabForNo.gasCabinet) !== normalizedId(id)) {
        dataIssues.push({
          type: "schema-mismatch",
          severity: "warning",
          no,
          id,
          date: null,
          unit,
          message: `编号 ${no} 在 Reading Taken 与 S.G-FAB 中对应不同系统，未套用不匹配的容量配置。`,
        });
      } else if (fabForId && fabForId.no !== no) {
        dataIssues.push({
          type: "schema-mismatch",
          severity: "warning",
          no,
          id,
          date: null,
          unit,
          message: "气体名称已匹配，但两个工作表中的编号不一致。",
        });
      }
      const capacity = fab.capacity ?? null;
      const remains = fab.remains ?? null;
      const monitoringRule = GAS_MONITORING_RULES[normalizedId(id)] || null;
      const switchValue = monitoringRule?.switchThreshold ?? remains;
      const mode = measurementMode(unit, id);
      const capacityUnit = monitoringRule?.capacityUnit || fab.unit || unit;
      const switchUnit = monitoringRule?.switchUnit || fab.unit || unit;
      if ((!monitoringRule && normalizeUnit(capacityUnit) !== unit) || normalizeUnit(switchUnit) !== unit) {
        dataIssues.push({type: "unit-mismatch", severity: "warning", no, id, date: null, unit,
          message: "读数与容量或切换值的单位不一致，未计算跨单位余量或推断换瓶。"});
      }
      const rawReadings = new Map();
      const readings = new Map();
      const previousInput = readingDates[0].col === -1 && previous.calculationInputs.find(entry=>
        normalizedId(entry.gas.id) === normalizedId(id) && entry.gas.unit === unit && entry.gas.measurementMode === mode);
      for (const item of readingDates) {
        if (item.col === -1) {
          const opening = previousInput && previousInput.samples.find(sample=>sample.date === item.date);
          readings.set(item.date, opening ? opening.value : null);
          rawReadings.set(item.date, opening ? (opening.rawValue ?? opening.value) : null);
          continue;
        }
        const original = numeric(row[item.col]);
        const rawValue = correctedReading(id, item.date, unit, original, corrections, dataIssues, no);
        rawReadings.set(item.date, original);
        const issue = hardReadingIssue(rawValue, unit, capacity, capacityUnit, monitoringRule);
        if (issue) {
          readings.set(item.date, null);
          dataIssues.push({
            type: "invalid-reading",
            severity: "critical",
            no,
            id,
            date: item.date,
            unit,
            reading: rounded(rawValue),
            message: `${issue}，该值已从用量计算中隔离。`,
          });
        } else {
          readings.set(item.date, rawValue);
        }
      }
      const observedFull = fullLevel({no,id,unit,capacity,capacityUnit,measurementMode:mode},readings.values(),dataIssues);
      const latest = latestReadingDate ? readings.get(latestReadingDate) ?? null : null;
      if (latestReadingDate && rawReadings.get(latestReadingDate) === null) {
        dataIssues.push({
          type: "missing-latest-reading",
          severity: "warning",
          no,
          id,
          date: latestReadingDate,
          unit,
          message: "最新日期缺少抄表读数，当日总量为不完整数据。",
        });
      }
      const status = readingStatus(latest, capacity, remains, monitoringRule, {unit, capacityUnit, switchUnit});

      gases.push({
        no,
        id,
        unit,
        capacity: rounded(capacity),
        capacityUnit,
        remains: rounded(switchValue),
        switchUnit,
        monitoringMode: monitoringRule?.mode || "standard",
        measurementMode: mode,
        observedFullLevel: rounded(observedFull),
        metadataMatched,
        latestReading: rounded(latest),
        latestStatus: status,
      });

      const samples = readingDates.map(item => ({date: item.date, value: readings.get(item.date) ?? null, rawValue: rawReadings.get(item.date) ?? null}));
      const operation = changeById.get(normalizedId(id)), operationByNo = changeByNo.get(no);
      if ((operation && operation.no !== no) || (operationByNo && normalizedChangeId(operationByNo.id) !== normalizedId(id))) {
        dataIssues.push({type: "schema-mismatch", severity: "warning", no, id, date: null, unit,
          message: "Gas Change 编号与气柜标识不一致，操作仅按气柜标识关联，未使用其他气体的记录。"});
      }
      const rawChanges = Object.fromEntries(operation?.changes || []);
      const openingDate = readingDates[0].date;
      // A same-year update may omit both opening columns. An explicit blank
      // operation column still counts as a source revision and must be reviewed.
      if (previousInput && previous.readingDateRange.start === openingDate &&
          !changeDateCols.has(openingDate) && previousInput.changes[openingDate]) {
        rawChanges[openingDate] = previousInput.changes[openingDate];
      }
      for (const [changeDay, quantity] of Object.entries(rawChanges)) {
        if (quantity < 0 || (mode !== "liquid-inventory" && !Number.isSafeInteger(quantity))) {
          throw new Error(`Gas Change ${id} ${changeDay} 数量无效：充装量不能为负数，换瓶数量须为非负整数`);
        }
      }
      calculationInputs.push({gas: {...gases.at(-1)}, samples, changes: rawChanges});
      const ledger = window.GasConsumptionEngine.reconcileSeries(
        gases.at(-1), samples, rawChanges,
        [inferredCylinderChange, recordedCylinderChange, adaptiveReadingTolerance], calculationOverrides,
      );
      gases.at(-1).noiseTolerance = ledger.noiseTolerance;
      daily.push(...ledger.rows);
      dataIssues.push(...ledger.issues);
    }
    if (!gases.length || !daily.length) {
      throw new Error("Reading Taken 未生成有效的气体或日用量数据");
    }
    for (const item of changeById.values()) {
      if (item.changes.size && !seenGasIds.has(normalizedChangeId(item.id))) dataIssues.push({type: "schema-mismatch", severity: "warning", no: 0, id: item.id, date: null, unit: "",
        message: "Gas Change 中的操作未找到对应气柜，未套用到同编号的其他气体。"});
    }
    const sourceIssues = inspectFormulaQuality(workbook, readingDates.map(item => item.date), gases);
    dataIssues.push(...sourceIssues);

    const reportDate = localDateIso();
    const inventory = [];
    for (let r = 1; r < inventoryRows.length; r += 1) {
      const row = inventoryRows[r] || [];
      const no = numeric(row[0]);
      const id = text(row[2]);
      if (no === null || !id) continue;
      const expiry = excelDateToIso(row[3]);
      const total = numeric(row[4]);
      const daysLeft = expiry ? daysBetween(expiry, reportDate) : null;
      let status = "none";
      if (daysLeft !== null) {
        if (daysLeft < 0) status = "expired";
        else if (daysLeft <= 30) status = "critical";
        else status = "normal";
      }
      inventory.push({
        no,
        volume: text(row[1]),
        id,
        expiry,
        daysLeft,
        total: rounded(total, 0),
        status,
      });
    }

    const dates = readingDates.slice(1).map((item) => item.date);
    const units = unique(gases.map((item) => item.unit)).sort();
    const months = unique(dates.map((item) => item.slice(0, 7))).sort();
    const years = unique(dates.map((item) => item.slice(0, 4))).sort();
    const latestRows = daily.filter((row) => row.date === latestReadingDate);
    const latestTotalsByUnit = Object.fromEntries(
      units.map((unit) => [
        unit,
        confirmedTotal(latestRows.filter((row) => row.unit === unit)),
      ]),
    );
    const switchWatch = gases.filter((gas) => ["critical", "warning"].includes(gas.latestStatus.status));
    const expiryWatch = inventory.filter(
      (row) => row.expiry && ["expired", "critical", "warning"].includes(row.status) && (row.total || 0) > 0,
    );

    const result = {
      algorithmVersion: DATA_ALGORITHM_VERSION,
      sourceWorkbook,
      generatedAt: new Date().toISOString(),
      reportDate,
      readingDateRange: {
        start: readingDates[0]?.date || null,
        end: latestReadingDate,
        dailyStart: dates[0] || null,
        dailyEnd: dates.at(-1) || null,
      },
      units,
      months,
      years,
      gases,
      daily,
      inventory,
      dataCorrections: Array.from(corrections.values()),
      dataIssues,
      calculationInputs,
      calculationOverrides,
      sourceIssues: dataIssues.filter(item => !["negative-balance", "zero-review", "reading-spike", "baseline-review", "fill-review", "meter-reset", "stale-confirmation", "unmatched-change-record"].includes(item.type)),
      overview: {
        latestReadingDate,
        latestDailyDate: latestReadingDate,
        activeGasCount: gases.filter((item) => item.latestReading !== null && item.latestReading !== 0).length,
        switchWatchCount: switchWatch.length,
        expiryWatchCount: expiryWatch.length,
        latestTotalsByUnit,
      },
      dataQuality: {
        dailyRows: daily.length,
        gasRows: gases.length,
        negativeConsumptionRows: daily.filter((row) => typeof row.consumption === "number" && row.consumption < 0).length,
        missingConsumptionRows: daily.filter((row) => row.consumption === null).length,
        missingStatusRows: gases.filter((gas) => gas.latestStatus.status === "none").length,
        reboundAdjustedRows: daily.filter((row) => (row.reboundAdjustment || 0) > 0).length,
        significantReboundRows: daily.filter(
          (row) => (row.reboundAdjustment || 0) >= (row.noiseTolerance || readingTolerance(row.unit, row.capacity, row.calculationBaseline)),
        ).length,
        fluctuationHeldRows: daily.filter((row) => ["rebound-held", "depletion-held"].includes(row.riseStatus)).length,
        provisionalRows: daily.filter((row) => row.stability === "provisional").length,
        latestExpectedReadings: readingDataRows.length,
        latestPopulatedReadings: latestPopulation,
        latestMissingReadings: Math.max(readingDataRows.length - latestPopulation, 0),
        trailingBlankDateColumns,
        hardInvalidReadings: dataIssues.filter((item) => item.type === "invalid-reading").length,
        schemaMismatchRows: dataIssues.filter((item) => item.type === "schema-mismatch").length,
        unmatchedChangeRecords: dataIssues.filter((item) => ["unmatched-change-record", "duplicate-change-record"].includes(item.type)).length,
      },
    };
    window.GasDataContract.validate(result);
    return result;
  }

  function inspectFormulaQuality(workbook, dates, gases) {
    const sheet = workbook.Sheets["Daily Consumtion"];
    const values = sheet ? sheetRows(workbook, "Daily Consumtion") : [];
    const columns = new Map((values[1] || []).map((value, col) => [excelDateToIso(value), col]));
    const rows = new Map(values.map((row, index) => [numeric(row[0]), index]));
    const issues = [];
    for (let index = 1; index < dates.length; index += 1) {
      const day = dates[index], previous = dates[index - 1];
      let missing = 0, invalid = 0;
      const examples = [];
      for (const gas of gases) {
        const row = rows.get(gas.no), col = columns.get(day);
        const address = row !== undefined && col !== undefined ? XLSX.utils.encode_cell({r: row, c: col}) : null;
        const formula = address ? sheet?.[address]?.f : null;
        if (!formula) { missing += 1; continue; }
        const refs = [...formula.matchAll(/'(Reading Taken|Gas {1,2}Change|S\.G-FAB)'!\$?([A-Z]+)\$?(\d+)/g)];
        let bad = !refs.length;
        for (const [, name, letters, number] of refs) {
          const target = workbook.Sheets[name];
          const cell = (column) => target?.[`${column}${number}`]?.v;
          if (name === "Reading Taken") bad ||= numeric(cell("A")) !== gas.no || normalizedId(cell("C")) !== normalizedId(gas.id) || ![previous, day].includes(excelDateToIso(target?.[`${letters}2`]?.v));
          else if (name === "Gas  Change" || name === "Gas Change") bad ||= numeric(cell("A")) !== gas.no || normalizedChangeId(cell("B")) !== normalizedId(gas.id) || excelDateToIso(target?.[`${letters}2`]?.v) !== day;
          else bad ||= !["D", "I"].includes(letters) || normalizedId(cell("C")) !== normalizedId(gas.id);
        }
        if (bad) { invalid += 1; if (examples.length < 3) examples.push(address); }
      }
      for (const [type, count] of [["formula-missing", missing], ["formula-mismatch", invalid]]) {
        if (!count) continue;
        const detail = type === "formula-missing" ? "缺少公式" : "公式引用日期、气体或容量位置不匹配";
        issues.push({type, severity: "warning", no: 0, id: "Excel 公式", date: day, unit: "",
          message: `Daily Consumtion 有 ${count} 项${detail}，应用已使用原始读数独立复算。`, count,
          cells: type === "formula-mismatch" ? examples : []});
      }
    }
    return issues;
  }

  function recordConsumption(row) {
    return typeof row.consumption === "number" ? row.consumption : 0;
  }

  function confirmedTotal(rows) {
    return rows.some(row => typeof row.consumption === "number")
      ? rounded(rows.reduce((sum, row) => sum + recordConsumption(row), 0)) : null;
  }

  window.GasReportParser = {
    localDateIso, unique, text, rounded, normalizedId, daysBetween, readingStatus, expiryStatus, buildDataFromWorkbook,
    inferredCylinderChange, recordedCylinderChange, adaptiveReadingTolerance, GAS_MONITORING_RULES, configureMonitoring,
    recordConsumption, confirmedTotal, hardReadingIssue, correctedReading, fullLevel
  };
})(window);

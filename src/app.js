(function () {
  const DATA_ALGORITHM_VERSION = 4;
  let DATA = window.GAS_REPORT_DATA || createEmptyData();
  const ENCYCLOPEDIA = window.GAS_ENCYCLOPEDIA || { room: {}, profiles: [] };

  let chartQueue = [];
  let downloadDirectoryHandle = null;
  let folderSnapshotFiles = [];
  let backendSourceDirectory = "";
  let feedbackTimer = null;

  const TARGET_WORKBOOK_PATTERN = /^特气每日用量记录表2026年最新版(?:\s*\(\d+\))?\.(xlsx|xlsm|xls)$/i;
  const MAX_WORKBOOK_SIZE = 50 * 1024 * 1024;
  const GAS_MONITORING_RULES = {
    "SIF4-GC-01": {
      mode: "pressure-meter",
      switchThreshold: 150,
      warningThreshold: 250,
      capacityUnit: "kg",
      switchUnit: "psi",
    },
  };
  const CONFIRMED_READING_CORRECTIONS = {
    "200PPMSIH4/H2-GC-01|2026-06-18": {
      recorded: 5548,
      corrected: 2248,
      reason: "已确认的抄表错误",
    },
  };

  function createEmptyData() {
    const today = localDateIso();
    return {
      algorithmVersion: DATA_ALGORITHM_VERSION,
      sourceWorkbook: "未加载数据",
      generatedAt: new Date().toISOString(),
      reportDate: today,
      readingDateRange: {
        start: null,
        end: null,
        dailyStart: null,
        dailyEnd: null,
      },
      units: ["kg", "psi", "t"],
      months: [today.slice(0, 7)],
      years: [today.slice(0, 4)],
      gases: [],
      daily: [],
      inventory: [],
      dataCorrections: [],
      dataIssues: [],
      overview: {
        latestReadingDate: null,
        latestDailyDate: today,
        activeGasCount: 0,
        switchWatchCount: 0,
        expiryWatchCount: 0,
        latestTotalsByUnit: {},
      },
      dataQuality: {
        dailyRows: 0,
        gasRows: 0,
        negativeConsumptionRows: 0,
        missingConsumptionRows: 0,
        missingStatusRows: 0,
        reboundAdjustedRows: 0,
        significantReboundRows: 0,
        fluctuationHeldRows: 0,
        provisionalRows: 0,
        latestExpectedReadings: 0,
        latestPopulatedReadings: 0,
        latestMissingReadings: 0,
        trailingBlankDateColumns: 0,
        hardInvalidReadings: 0,
        schemaMismatchRows: 0,
        unmatchedChangeRecords: 0,
      },
    };
  }

  const ICONS = {
    layout:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>',
    calendar:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><rect x="3" y="4" width="18" height="17" rx="2"/><path d="M8 2v4M16 2v4M3 10h18"/></svg>',
    columns:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M4 5h16M4 12h16M4 19h16"/><path d="M9 5v14M15 5v14"/></svg>',
    chart:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M4 19V5"/><path d="M4 19h17"/><path d="m7 15 4-4 3 3 5-7"/></svg>',
    settings:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.88l.04.04a2 2 0 1 1-2.83 2.83l-.04-.04A1.7 1.7 0 0 0 15 19.4a1.7 1.7 0 0 0-1 .6 1.7 1.7 0 0 0-.39 1.08V21a2 2 0 0 1-4 0v-.06A1.7 1.7 0 0 0 8.6 19.4a1.7 1.7 0 0 0-1.88.34l-.04.04a2 2 0 1 1-2.83-2.83l.04-.04A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-.6-1A1.7 1.7 0 0 0 2.92 13H3a2 2 0 0 1 0-4h-.08A1.7 1.7 0 0 0 4.6 8.6a1.7 1.7 0 0 0-.34-1.88l-.04-.04a2 2 0 1 1 2.83-2.83l.04.04A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-.6A1.7 1.7 0 0 0 10.39 2.92V3a2 2 0 0 1 4 0v-.08A1.7 1.7 0 0 0 15.4 4.6a1.7 1.7 0 0 0 1.88-.34l.04-.04a2 2 0 1 1 2.83 2.83l-.04.04A1.7 1.7 0 0 0 19.4 9c.36.3.6.64.6 1v4c0 .36-.24.7-.6 1Z"/></svg>',
    search:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.2-3.2"/></svg>',
    refresh:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M20 6v5h-5"/><path d="M4 18v-5h5"/><path d="M18.8 10A7 7 0 0 0 6.3 7.2L4 10"/><path d="M5.2 14a7 7 0 0 0 12.5 2.8L20 14"/></svg>',
    upload:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M12 16V4"/><path d="m7 9 5-5 5 5"/><path d="M20 16v3a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-3"/></svg>',
    close:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M18 6 6 18M6 6l12 12"/></svg>',
    folder:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M3 7.5A2.5 2.5 0 0 1 5.5 5H10l2 2h6.5A2.5 2.5 0 0 1 21 9.5v7A2.5 2.5 0 0 1 18.5 19h-13A2.5 2.5 0 0 1 3 16.5v-9Z"/></svg>',
    pressure:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M4 14a8 8 0 1 1 16 0"/><path d="M12 14l4-5"/><path d="M6.5 18h11"/><path d="M8 14h.01M16 14h.01"/></svg>',
    scale:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M7 20h10"/><path d="M9 20V8h6v12"/><path d="M8 8h8l-1.2-4H9.2L8 8Z"/><path d="M10 12h4"/></svg>',
    tank:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M8 6a4 4 0 0 1 8 0v12a4 4 0 0 1-8 0V6Z"/><path d="M8 9h8M8 16h8"/><path d="M6 20h12"/></svg>',
    alert:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M10.3 4.1 2.8 18a2 2 0 0 0 1.8 3h14.8a2 2 0 0 0 1.8-3L13.7 4.1a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4M12 17h.01"/></svg>',
    cylinder:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M9 3h6v3H9z"/><path d="M8 6h8a2 2 0 0 1 2 2v10a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8a2 2 0 0 1 2-2Z"/><path d="M8 12h8"/></svg>',
    hourglass:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M6 3h12M6 21h12"/><path d="M8 3v4a5 5 0 0 0 2 4l2 1 2-1a5 5 0 0 0 2-4V3"/><path d="M8 21v-4a5 5 0 0 1 2-4l2-1 2 1a5 5 0 0 1 2 4v4"/></svg>',
    book:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v16.5a1.5 1.5 0 0 1-1.5 1.5H6.5A2.5 2.5 0 0 1 4 18.5v-13Z"/><path d="M4 18.5A2.5 2.5 0 0 1 6.5 16H20"/><path d="M8 7h8M8 10h6"/></svg>',
    arrowLeft:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="m14 6-6 6 6 6"/><path d="M8 12h12"/></svg>',
    external:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M14 4h6v6M20 4l-9 9"/><path d="M20 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h5"/></svg>',
  };

  const titles = {
    overview: ["特气运行一览", "Overview"],
    usage: ["用量分析", "Consumption analytics"],
    cylinders: ["气瓶状态", "Cylinder status"],
    inventory: ["库存保质期", "Inventory shelf life"],
    encyclopedia: ["气体百科", "Gas knowledge base"],
  };

  let dayOptions = unique(DATA.daily.map((row) => row.date)).sort();
  let gasByNo = new Map(DATA.gases.map((item) => [item.no, item]));
  const state = {
    view: "overview",
    grain: "day",
    date: DATA.overview.latestDailyDate || dayOptions[dayOptions.length - 1],
    month: DATA.months[DATA.months.length - 1],
    year: DATA.years[DATA.years.length - 1],
    unit: DATA.units.includes("psi") ? "psi" : DATA.units[0],
    overviewRankUnit: DATA.units.includes("psi") ? "psi" : DATA.units[0],
    usageGasType: "all",
    overviewDetail: null,
    encyclopediaRoom: "all",
    encyclopediaRisk: "all",
    encyclopediaProfile: null,
    query: "",
  };

  const content = document.getElementById("appContent");
  const searchInput = document.getElementById("searchInput");
  const importButton = document.getElementById("importButton");
  const excelInput = document.getElementById("excelInput");
  const folderButton = document.getElementById("folderButton");
  const folderInput = document.getElementById("folderInput");
  const refreshButton = document.getElementById("refreshButton");
  const sourceDialog = document.getElementById("sourceDialog");
  const sourceDirectoryInput = document.getElementById("sourceDirectoryInput");
  const sourceDialogCancel = document.getElementById("sourceDialogCancel");
  const sourceDialogConfirm = document.getElementById("sourceDialogConfirm");

  function unique(values) {
    return Array.from(new Set(values.filter(Boolean)));
  }

  function updateDerivedState() {
    dayOptions = unique(DATA.daily.map((row) => row.date)).sort();
    gasByNo = new Map(DATA.gases.map((item) => [item.no, item]));
    if (!dayOptions.includes(state.date)) state.date = DATA.overview.latestDailyDate || dayOptions[dayOptions.length - 1];
    if (!DATA.months.includes(state.month)) state.month = DATA.months[DATA.months.length - 1];
    if (!DATA.years.includes(state.year)) state.year = DATA.years[DATA.years.length - 1];
    if (!DATA.units.includes(state.unit) && state.unit !== "all") {
      state.unit = DATA.units.includes("psi") ? "psi" : DATA.units[0];
    }
    if (!DATA.units.includes(state.overviewRankUnit)) {
      state.overviewRankUnit = DATA.units.includes("psi") ? "psi" : DATA.units[0];
    }
    if (state.usageGasType !== "all" && !DATA.gases.some((gas) => gasTypeKey(gas.id) === state.usageGasType)) {
      state.usageGasType = "all";
    }
    const sourceMeta = document.getElementById("sourceMeta");
    const latestReadingDate = document.getElementById("latestReadingDate");
    if (sourceMeta) sourceMeta.textContent = DATA.sourceWorkbook;
    if (latestReadingDate) latestReadingDate.textContent = DATA.overview.latestReadingDate || "--";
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

  function correctedReading(id, day, value, corrections) {
    const correction = CONFIRMED_READING_CORRECTIONS[`${String(id || "").toUpperCase()}|${day}`];
    if (!correction || value !== correction.recorded) return value;
    corrections.set(`${id}|${day}`, {
      id,
      date: day,
      unit: "psi",
      recorded: correction.recorded,
      corrected: correction.corrected,
      reason: correction.reason,
    });
    return correction.corrected;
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

  function reconciledDailyConsumption(previousValue, currentValue, baselineValue, changeValue, capacity, isLiquidInventory, monitoringRule = null) {
    if (previousValue === null || currentValue === null) return null;
    if (isLiquidInventory) return previousValue + changeValue - currentValue;

    const effectiveBaseline = baselineValue ?? previousValue;
    if (!changeValue || capacity === null || monitoringRule?.mode === "pressure-meter") {
      return Math.max(effectiveBaseline - currentValue, 0);
    }
    // Inventory balance: remaining gas before the change + full cylinders added
    // - gas remaining at the reading time. This also handles change counts > 1.
    return Math.max(effectiveBaseline + changeValue * capacity - currentValue, 0);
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

  function inventoryDepletionStep(baseline, current, tolerance) {
    if (baseline === null) {
      return { consumption: 0, baseline: current, source: "baseline-initialized", status: "none", pending: 0 };
    }
    const depletion = baseline - current;
    if (depletion > tolerance) {
      return { consumption: depletion, baseline: current, source: "conservation-baseline-rule", status: "none", pending: 0 };
    }
    if (depletion > 0) {
      return { consumption: 0, baseline, source: "depletion-within-tolerance", status: "depletion-held", pending: depletion };
    }
    if (depletion < 0) {
      const rise = -depletion;
      return {
        consumption: 0,
        baseline,
        source: rise > tolerance ? "rebound-held-rule" : "within-tolerance-rule",
        status: rise > tolerance ? "rebound-held" : "within-tolerance",
        pending: 0,
      };
    }
    return { consumption: 0, baseline, source: "reading-delta-rule", status: "none", pending: 0 };
  }

  function daysBetween(startIso, endIso) {
    const start = new Date(`${startIso}T00:00:00`);
    const end = new Date(`${endIso}T00:00:00`);
    return Math.round((start.getTime() - end.getTime()) / 86400000);
  }

  function readingStatus(latest, capacity, remains, monitoringRule = null) {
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
    if (latest === null || capacity === null || remains === null || latest <= 0) {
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

  function inventoryForDate(baseDate) {
    return DATA.inventory.map((item) => {
      const daysLeft = item.expiry ? daysBetween(item.expiry, baseDate) : null;
      return {
        ...item,
        daysLeft,
        status: expiryStatus(daysLeft),
      };
    });
  }

  function sheetRows(workbook, name) {
    const sheet = workbook.Sheets[name];
    if (!sheet) throw new Error(`缺少工作表：${name}`);
    return XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: null });
  }

  function buildDataFromWorkbook(workbook, sourceWorkbook) {
    const readingRows = sheetRows(workbook, "Reading Taken");
    const changeRows = sheetRows(workbook, "Gas  Change");
    const fabRows = sheetRows(workbook, "S.G-FAB");
    const inventoryRows = sheetRows(workbook, "Cylinder Inventory");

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
        if (iso) changeDateCols.set(iso, index);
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
        unit: text(row[1]),
        gasCabinet: id,
        capacity: numeric(row[3]),
        remains: numeric(row[8]),
      };
      fabByNo.set(no, item);
      fabById.set(normalizedId(id), item);
    }

    const changeByNo = new Map();
    for (let r = 2; r < changeRows.length; r += 1) {
      const row = changeRows[r] || [];
      const no = numeric(row[0]);
      if (no === null) continue;
      const map = new Map();
      for (const [day, col] of changeDateCols.entries()) {
        const value = numeric(row[col]);
        if (value) map.set(day, value);
      }
      changeByNo.set(no, map);
    }

    const latestReadingDate = readingDates.at(-1)?.date || null;
    const gases = [];
    const daily = [];
    const corrections = new Map();
    const dataIssues = [];
    const seenGasNumbers = new Set();

    for (let r = 2; r < readingRows.length; r += 1) {
      const row = readingRows[r] || [];
      const no = numeric(row[0]);
      const unit = text(row[1]);
      const id = text(row[2]);
      if (no === null || !id) continue;
      if (!unit) throw new Error(`${id} 缺少 Reading Taken 计量单位`);
      if (seenGasNumbers.has(no)) throw new Error(`Reading Taken 存在重复编号：${no}`);
      seenGasNumbers.add(no);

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
      const monitoringRule = GAS_MONITORING_RULES[id] || null;
      const switchValue = monitoringRule?.switchThreshold ?? remains;
      const mode = measurementMode(unit, id);
      const capacityUnit = monitoringRule?.capacityUnit || fab.unit || unit;
      const rawReadings = new Map();
      const readings = new Map();
      for (const item of readingDates) {
        const rawValue = correctedReading(id, item.date, numeric(row[item.col]), corrections);
        rawReadings.set(item.date, rawValue);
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
      const validPositive = Array.from(readings.values()).filter((value) => typeof value === "number" && value > 0);
      let observedFull = capacity;
      if (mode === "depleting-inventory" && !monitoringRule && capacity !== null && capacity > 0) {
        const highValues = validPositive.filter((value) => value > capacity * 1.05);
        const observedP95 = percentile(validPositive, 0.95);
        if (highValues.length >= 10 && observedP95 !== null && observedP95 <= capacity * 1.25) {
          observedFull = observedP95;
          dataIssues.push({
            type: "capacity-drift",
            severity: "warning",
            no,
            id,
            date: null,
            unit,
            reading: rounded(observedP95),
            message: `历史高位读数长期高于满瓶设定 ${rounded(capacity)} ${capacityUnit}，换瓶识别暂按历史高位校准。`,
          });
        }
      }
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
      const status = readingStatus(latest, capacity, remains, monitoringRule);

      gases.push({
        no,
        id,
        unit,
        capacity: rounded(capacity),
        capacityUnit,
        remains: rounded(switchValue),
        switchUnit: monitoringRule?.switchUnit || unit,
        monitoringMode: monitoringRule?.mode || "standard",
        measurementMode: mode,
        observedFullLevel: rounded(observedFull),
        metadataMatched,
        latestReading: rounded(latest),
        latestStatus: status,
      });

      const isLiquidInventory = mode === "liquid-inventory";
      const isCumulativeMeter = mode === "cumulative-meter";
      let acceptedBaseline = readingDates.length ? readings.get(readingDates[0].date) ?? null : null;
      const dayIndex = new Map(readingDates.map((item, index) => [item.date, index]));
      const rawChanges = changeByNo.get(no) || new Map();
      const adjustedChanges = new Map();
      if (isLiquidInventory) {
        for (const [day, value] of rawChanges.entries()) {
          if (dayIndex.has(day)) adjustedChanges.set(day, { value, sourceDate: day, offset: 0 });
        }
      } else if (!isCumulativeMeter) {
        const pendingChangeRecords = [];
        for (const [recordedDay, value] of rawChanges.entries()) {
          const index = dayIndex.get(recordedDay);
          if (index !== undefined && index > 0) {
            const previousDay = readingDates[index - 1].date;
            if (recordedCylinderChange(readings.get(previousDay) ?? null, readings.get(recordedDay) ?? null, observedFull, remains, monitoringRule)) {
              adjustedChanges.set(recordedDay, {value, sourceDate: recordedDay, offset: 0});
              continue;
            }
          }
          pendingChangeRecords.push({recordedDay, value, index});
        }
        for (const {recordedDay, value, index} of pendingChangeRecords) {
          let targetDay = null;
          if (index !== undefined) {
            for (const candidateIndex of [index - 1, index + 1]) {
              if (candidateIndex <= 0 || candidateIndex >= readingDates.length) continue;
              const candidateDay = readingDates[candidateIndex].date;
              const candidatePrevious = readingDates[candidateIndex - 1].date;
              if (inferredCylinderChange(readings.get(candidatePrevious) ?? null, readings.get(candidateDay) ?? null, observedFull, remains, monitoringRule)) {
                targetDay = candidateDay;
                break;
              }
            }
          }
          if (!targetDay) {
            dataIssues.push({
              type: "unmatched-change-record",
              severity: "warning",
              no,
              id,
              date: recordedDay,
              unit,
              message: "操作记录与当日及相邻日期的读数变化不一致，未计入用量。",
            });
            continue;
          }
          if (adjustedChanges.has(targetDay)) {
            dataIssues.push({
              type: "duplicate-change-record",
              severity: "warning",
              no,
              id,
              date: recordedDay,
              unit,
              message: "相邻日期已有同一次换瓶记录，本条未重复计数。",
            });
            continue;
          }
          adjustedChanges.set(targetDay, { value, sourceDate: recordedDay, offset: index === undefined ? 0 : dayIndex.get(targetDay) - index });
        }
      }
      const toleranceCapacity = String(unit || "").toLowerCase() === String(capacityUnit || "").toLowerCase() ? capacity : null;
      const noiseTolerance = adaptiveReadingTolerance(
        unit,
        toleranceCapacity,
        acceptedBaseline,
        readingDates.map((item) => ({ date: item.date, value: readings.get(item.date) ?? null })),
        new Set(adjustedChanges.keys()),
      );
      gases[gases.length - 1].noiseTolerance = rounded(noiseTolerance);
      for (let i = 1; i < readingDates.length; i += 1) {
        const current = readingDates[i];
        const previous = readingDates[i - 1];
        const directPreviousValue = readings.get(previous.date) ?? null;
        const previousValue = directPreviousValue ?? acceptedBaseline;
        const currentValue = readings.get(current.date) ?? null;
        const changeRecord = adjustedChanges.get(current.date) || {};
        const recordedChange = Number(changeRecord.value || 0);
        const readingIndicatesChange =
          !isLiquidInventory && !isCumulativeMeter &&
          inferredCylinderChange(previousValue, currentValue, observedFull, remains, monitoringRule);
        const acceptedRecordedChange = !isLiquidInventory ? recordedChange : 0;
        const inferredChange = !isLiquidInventory && !isCumulativeMeter && !recordedChange && readingIndicatesChange;
        const changeValue = isLiquidInventory ? recordedChange : acceptedRecordedChange || (inferredChange ? 1 : 0);
        if (
          mode === "depleting-inventory" && !changeValue && currentValue === 0 && previousValue !== null &&
          capacity !== null && previousValue >= capacity * 0.25
        ) {
          dataIssues.push({
            type: "sudden-zero",
            severity: "warning",
            no,
            id,
            date: current.date,
            unit,
            reading: 0,
            message: "读数从较高余量直接降为 0，用量暂保留但建议核对停用、空瓶或抄表状态。",
          });
        }
        let calculationBaseline = acceptedBaseline ?? previousValue;
        const rawDeltaConsumption = previousValue === null || currentValue === null
          ? null
          : isCumulativeMeter
            ? Math.max(currentValue - previousValue, 0)
            : Math.max(previousValue - currentValue, 0);
        let consumption = null;
        let calcMode = "normal";
        let calculationSource = inferredChange ? "inferred-cylinder-balance" : "reading-delta-rule";
        let pendingRise = 0;
        let pendingDepletion = 0;
        let riseStatus = "none";

        if (currentValue === null) {
          consumption = null;
          calculationSource = "missing-or-invalid-reading";
        } else if (isCumulativeMeter) {
          if (previousValue === null) {
            consumption = null;
            calculationSource = "missing-meter-baseline";
          } else if (currentValue >= previousValue) {
            consumption = currentValue - previousValue;
            acceptedBaseline = currentValue;
            calculationSource = "cumulative-meter-delta";
          } else {
            consumption = null;
            acceptedBaseline = currentValue;
            calculationSource = "cumulative-meter-reset";
            dataIssues.push({
              type: "meter-reset",
              severity: "warning",
              no,
              id,
              date: current.date,
              unit,
              message: "累计流量计读数回退，需确认清零或回卷值后再计算。",
            });
          }
        } else if (isLiquidInventory) {
          consumption = reconciledDailyConsumption(
            previousValue,
            currentValue,
            calculationBaseline,
            changeValue,
            capacity,
            true,
            monitoringRule,
          );
          calcMode = "liquid-fill";
          calculationSource = "liquid-inventory-balance";
        } else if (changeValue && capacity !== null) {
          // Settle any sub-tolerance depletion carried from preceding days
          // before resetting the baseline to the replacement cylinder.
          calculationBaseline = acceptedBaseline ?? previousValue;
          consumption = reconciledDailyConsumption(
            previousValue,
            currentValue,
            calculationBaseline,
            changeValue,
            observedFull,
            false,
            monitoringRule,
          );
          calcMode = monitoringRule?.mode === "pressure-meter"
            ? "pressure-meter-change"
            : inferredChange
              ? "inferred-cylinder-change"
              : "cylinder-change";
          if (!inferredChange) calculationSource = "confirmed-cylinder-balance";
          acceptedBaseline = currentValue;
        } else if (previousValue === null) {
          consumption = null;
        } else if (calculationBaseline === null || (calculationBaseline <= 0 && currentValue > 0)) {
          consumption = 0;
          acceptedBaseline = currentValue;
          calculationSource = "activation-baseline";
        } else {
          const step = inventoryDepletionStep(calculationBaseline, currentValue, noiseTolerance);
          consumption = step.consumption;
          acceptedBaseline = step.baseline;
          calculationSource = step.source;
          riseStatus = step.status;
          pendingDepletion = step.pending;
          pendingRise = Math.max(currentValue - calculationBaseline, 0);
          if (directPreviousValue === null && consumption) calculationSource = "gap-reconciled-rule";
        }

        const reboundAdjustment = !isLiquidInventory && !changeValue && rawDeltaConsumption !== null && consumption !== null
          ? Math.max(rawDeltaConsumption - consumption, 0)
          : 0;

        daily.push({
          date: current.date,
          previousDate: previous.date,
          no,
          id,
          unit,
          previousReading: rounded(previousValue),
          reading: rounded(currentValue),
          rawReading: rounded(rawReadings.get(current.date)),
          calculationBaseline: rounded(calculationBaseline),
          rawDeltaConsumption: rounded(rawDeltaConsumption),
          consumption: rounded(consumption),
          reboundAdjustment: rounded(reboundAdjustment),
          pendingRise: rounded(pendingRise),
          pendingDepletion: rounded(pendingDepletion),
          noiseTolerance: rounded(noiseTolerance),
          riseStatus,
          change: rounded(changeValue),
          changeRecordedDate: changeRecord.sourceDate || null,
          changeRecordOffset: changeRecord.offset ?? null,
          capacity: rounded(capacity),
          remains: rounded(remains),
          calcMode,
          calculationSource,
          stability: current.date === latestReadingDate ? "provisional" : "stable",
        });
      }
    }
    if (!gases.length || !daily.length) {
      throw new Error("Reading Taken 未生成有效的气体或日用量数据");
    }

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
        rounded(latestRows.filter((row) => row.unit === unit).reduce((sum, row) => sum + recordConsumption(row), 0)),
      ]),
    );
    const switchWatch = gases.filter((gas) => ["critical", "warning"].includes(gas.latestStatus.status));
    const expiryWatch = inventory.filter(
      (row) => row.expiry && ["expired", "critical", "warning"].includes(row.status) && (row.total || 0) > 0,
    );

    return {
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
  }

  window.GasReportParser = {
    buildDataFromWorkbook,
  };

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  const FORMULA_LABEL_OVERRIDES = new Map([
    ["AR", "Ar"],
    ["HE", "He"],
    ["KR", "Kr"],
    ["NE", "Ne"],
    ["LIN", "LIN"],
    ["N2", "N₂"],
    ["C4F8", "C₄F₈"],
    ["N2O", "N₂O"],
    ["CHF3", "CHF₃"],
    ["CF4", "CF₄"],
    ["SF6", "SF₆"],
    ["C3F8", "C₃F₈"],
    ["C2F6", "C₂F₆"],
    ["CO2", "CO₂"],
    ["H2", "H₂"],
    ["O2", "O₂"],
    ["NF3", "NF₃"],
    ["GEH4", "GeH₄"],
    ["PH3", "PH₃"],
    ["BCL3", "BCl₃"],
    ["SIF4", "SiF₄"],
    ["CL2", "Cl₂"],
    ["F2", "F₂"],
    ["NH3", "NH₃"],
    ["CH2F2", "CH₂F₂"],
    ["CH4", "CH₄"],
    ["SIH4", "SiH₄"],
    ["C4F6", "C₄F₆"],
    ["B2H6", "B₂H₆"],
    ["SICL4", "SiCl₄"],
  ]);

  function formatFormulaToken(token) {
    const normalized = token.toUpperCase();
    if (FORMULA_LABEL_OVERRIDES.has(normalized)) return FORMULA_LABEL_OVERRIDES.get(normalized);
    return token.replace(/\d+/g, (digits) =>
      digits
        .split("")
        .map((digit) => "₀₁₂₃₄₅₆₇₈₉"[Number(digit)])
        .join(""),
    );
  }

  function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function gasLabel(value) {
    let label = String(value ?? "");
    Array.from(FORMULA_LABEL_OVERRIDES.keys())
      .sort((a, b) => b.length - a.length)
      .forEach((formula) => {
        label = label.replace(new RegExp(escapeRegExp(formula), "gi"), FORMULA_LABEL_OVERRIDES.get(formula));
      });
    return label;
  }

  function gasLabelHtml(value) {
    return escapeHtml(gasLabel(value));
  }

  function chemicalFormulaHtml(value) {
    const subscriptDigits = {
      "₀": "0",
      "₁": "1",
      "₂": "2",
      "₃": "3",
      "₄": "4",
      "₅": "5",
      "₆": "6",
      "₇": "7",
      "₈": "8",
      "₉": "9",
    };
    const formula = escapeHtml(String(value || ""));
    return `<span class="chemical-formula">${formula.replace(/[₀-₉]/g, (digit) => `<sub>${subscriptDigits[digit]}</sub>`)}</span>`;
  }

  function formatNumber(value, digits = 1) {
    if (value === null || value === undefined || Number.isNaN(Number(value))) {
      return "--";
    }
    const number = Number(value);
    const resolvedDigits = Math.abs(number) >= 100 ? 0 : digits;
    return new Intl.NumberFormat("zh-CN", {
      maximumFractionDigits: resolvedDigits,
      minimumFractionDigits: 0,
    }).format(number);
  }

  function formatValue(value, unit, digits = 1) {
    return `${formatNumber(value, unit === "t" ? 2 : digits)} ${escapeHtml(unit || "")}`.trim();
  }

  function formatPercent(value) {
    if (value === null || value === undefined || Number.isNaN(Number(value))) return "--";
    return `${Math.round(Number(value) * 100)}%`;
  }

  function formatMonth(value) {
    if (!value) return "--";
    const [year, month] = value.split("-");
    return `${year}年${Number(month)}月`;
  }

  function unitIcon(unit) {
    if (unit === "psi") return "pressure";
    if (unit === "kg") return "scale";
    return "tank";
  }

  function unitClass(unit) {
    return unit === "psi" || unit === "kg" || unit === "t" ? unit : "psi";
  }

  function hydrateIcons(root = document) {
    root.querySelectorAll("[data-icon]").forEach((element) => {
      const name = element.dataset.icon;
      if (ICONS[name]) {
        element.innerHTML = ICONS[name];
      }
    });
  }

  function renderQueuedCharts() {
    if (!window.echarts) return;
    chartQueue.forEach(({ id, series, unit }) => {
      const element = document.getElementById(id);
      if (!element) return;
      const tone = unitClass(unit);
      const lineColor = tone === "kg" ? "#15925a" : tone === "t" ? "#b96b00" : "#2563eb";
      const values = series.map((item) => item.value || 0);
      const average = values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
      const chart = echarts.init(element, null, { renderer: "canvas" });
      chart.setOption({
        animationDuration: 260,
        grid: { left: 46, right: 38, top: 28, bottom: 32 },
        tooltip: {
          trigger: "axis",
          valueFormatter: (value) => formatValue(value, unit),
        },
        xAxis: {
          type: "category",
          boundaryGap: false,
          data: series.map((item) => item.label),
          axisLine: { lineStyle: { color: "#e7e7e8" } },
          axisTick: { show: false },
          axisLabel: { color: "#7d7d84" },
        },
        yAxis: {
          type: "value",
          splitLine: { lineStyle: { color: "#eeeeef" } },
          axisLabel: { color: "#7d7d84", formatter: (value) => formatNumber(value, unit === "t" ? 2 : 1) },
        },
        series: [
          {
            type: "line",
            smooth: true,
            symbol: "circle",
            symbolSize: 6,
            data: values,
            lineStyle: { color: lineColor, width: 2.4 },
            itemStyle: { color: lineColor },
            areaStyle: { color: `${lineColor}18` },
            markLine: {
              silent: true,
              symbol: "none",
              lineStyle: { color: "#9ca3af", type: "dashed", width: 1 },
              label: {
                color: "#737373",
                formatter: "均线",
                position: "insideStartTop",
                distance: [6, 0],
              },
              data: [{ yAxis: average }],
            },
          },
        ],
      });
      window.addEventListener("resize", () => chart.resize(), { passive: true });
    });
  }

  function matchText(value) {
    if (!state.query) return true;
    return String(value || "").toLowerCase().includes(state.query);
  }

  function matchRecord(row) {
    return matchText(row.id) || matchText(row.unit) || matchText(row.no);
  }

  function matchGas(gas) {
    return matchText(gas.id) || matchText(gas.unit) || matchText(gas.no);
  }

  function recordConsumption(row) {
    return typeof row.consumption === "number" ? row.consumption : 0;
  }

  function recordsForDate(day) {
    return DATA.daily.filter((row) => row.date === day && matchRecord(row));
  }

  function filteredByUnit(records, unit = state.unit) {
    if (unit === "all") return records;
    return records.filter((row) => row.unit === unit);
  }

  function gasTypeKey(id) {
    return String(id || "")
      .replace(/％/g, "%")
      .replace(/-(?:BS)?GR-?\d+$/i, "")
      .replace(/-GC-\d+$/i, "")
      .replace(/-LDS-\d+$/i, "");
  }

  function gasTypeOptions(unit = state.unit) {
    const grouped = new Map();
    DATA.gases
      .filter((gas) => gas.unit === unit)
      .forEach((gas) => {
        const key = gasTypeKey(gas.id);
        if (!grouped.has(key)) grouped.set(key, { value: key, label: gasLabel(key), unit: gas.unit });
      });
    return Array.from(grouped.values()).sort((a, b) => a.label.localeCompare(b.label, "zh-CN"));
  }

  function filteredByUsageGasType(records) {
    if (state.usageGasType === "all") return records;
    return records.filter((row) => gasTypeKey(row.id) === state.usageGasType);
  }

  function groupSum(records, keyFn, valueFn = recordConsumption) {
    const map = new Map();
    records.forEach((row) => {
      const key = keyFn(row);
      map.set(key, (map.get(key) || 0) + valueFn(row));
    });
    return map;
  }

  function unitTotals(records) {
    return DATA.units.map((unit) => ({
      unit,
      total: groupSum(records, (row) => row.unit).get(unit) || 0,
      count: records.filter((row) => row.unit === unit).length,
    }));
  }

  function dayBefore(day) {
    const index = dayOptions.indexOf(day);
    return index > 0 ? dayOptions[index - 1] : null;
  }

  function unitTotalMap(records) {
    return new Map(unitTotals(records).map((item) => [item.unit, item.total]));
  }

  function formatDelta(current, previous, unit) {
    if (!previous) {
      if (!current) return "与昨日持平";
      return "昨日无用量";
    }
    const delta = current - previous;
    if (Math.abs(delta) < 0.0001) return "与昨日持平";
    const percent = Math.abs(delta / previous) * 100;
    return `${delta > 0 ? "较昨日 +" : "较昨日 -"}${formatNumber(percent, percent >= 10 ? 0 : 1)}%`;
  }

  function topRecords(records, limit = 8) {
    return records
      .filter((row) => typeof row.consumption === "number")
      .sort((a, b) => recordConsumption(b) - recordConsumption(a))
      .slice(0, limit);
  }

  function metricCard(label, value, foot, iconName, tone = "", action = null) {
    const tag = action ? "button" : "div";
    const actionAttrs = action
      ? ` type="button" data-overview-detail="${escapeHtml(action)}" aria-pressed="${state.overviewDetail === action ? "true" : "false"}"`
      : "";
    const classes = [
      "metric-card",
      action ? "metric-action" : "",
      action && state.overviewDetail === action ? "active" : "",
    ]
      .filter(Boolean)
      .join(" ");
    return `
      <${tag} class="${classes}"${actionAttrs}>
        <div class="metric-top">
          <span>${escapeHtml(label)}</span>
          <span class="${tone ? `badge ${tone}` : "badge"}" data-icon="${iconName}"></span>
        </div>
        <div class="metric-value">${value}</div>
        <div class="metric-foot">${escapeHtml(foot)}</div>
      </${tag}>
    `;
  }

  function renderUnitCards(records, note = "按单位分开统计", comparisonRecords = null) {
    const totals = unitTotals(records);
    const comparisonTotals = comparisonRecords ? unitTotalMap(comparisonRecords) : null;
    return `
      <div class="three-column">
        ${totals
          .map((item) => {
            const delta = comparisonTotals ? formatDelta(item.total, comparisonTotals.get(item.unit) || 0, item.unit) : note;
            return `
              <div class="unit-card">
                <div class="unit-icon ${unitClass(item.unit)}" data-icon="${unitIcon(item.unit)}"></div>
                <div>
                  <div class="unit-title">${escapeHtml(item.unit)}</div>
                  <div class="unit-value">${formatValue(item.total, item.unit)}</div>
                  <div class="unit-sub">
                    <span>${escapeHtml(note)}</span>
                    <span class="${comparisonTotals ? `unit-delta ${item.total >= (comparisonTotals.get(item.unit) || 0) ? "up" : "down"}` : ""}">${escapeHtml(delta)}</span>
                  </div>
                </div>
              </div>
            `;
          })
          .join("")}
      </div>
    `;
  }

  function renderSegmented(options, activeValue, dataName, ariaLabel) {
    return `
      <div class="segmented" role="tablist" aria-label="${escapeHtml(ariaLabel)}">
        ${options
          .map(
            (item) => `
              <button class="segment ${activeValue === item.value ? "active" : ""}" data-${dataName}="${escapeHtml(item.value)}" type="button">
                ${escapeHtml(item.label)}
              </button>
            `,
          )
          .join("")}
      </div>
    `;
  }

  function renderUnitSegmented() {
    return renderSegmented(
      DATA.units.map((unit) => ({ value: unit, label: unit })),
      state.unit,
      "unit",
      "单位筛选",
    );
  }

  function renderOverviewRankSegmented() {
    return renderSegmented(
      DATA.units.map((unit) => ({ value: unit, label: unit })),
      state.overviewRankUnit,
      "overview-unit",
      "一览排行单位筛选",
    );
  }

  function renderGrainSegmented() {
    return renderSegmented(
      [
        { value: "day", label: "日" },
        { value: "month", label: "月" },
        { value: "year", label: "年" },
      ],
      state.grain,
      "grain",
      "时间粒度",
    );
  }

  function selectField(id, iconName, options, value) {
    return `
      <label class="select-field" for="${id}">
        <span data-icon="${iconName}"></span>
        <select id="${id}">
          ${options
            .map(
              (item) => `
                <option value="${escapeHtml(item.value)}" ${item.value === value ? "selected" : ""}>
                  ${escapeHtml(item.label)}
                </option>
              `,
            )
            .join("")}
        </select>
      </label>
    `;
  }

  function statusBadge(status) {
    if (status === "critical") return '<span class="badge critical">低于切换值</span>';
    if (status === "warning") return '<span class="badge warning">接近切换值</span>';
    if (status === "expired") return '<span class="badge expired">已过期</span>';
    return '<span class="badge">正常</span>';
  }

  function expiryBadge(status) {
    if (status === "expired") return '<span class="badge expired">已过期</span>';
    if (status === "critical") return '<span class="badge critical">即将到期</span>';
    if (status === "warning") return '<span class="badge warning">保质期预警</span>';
    return '<span class="badge">正常</span>';
  }

  function modeBadge(row) {
    let primary = '<span class="badge">常规</span>';
    if (row.calcMode === "cylinder-change") primary = '<span class="badge change">换瓶</span>';
    else if (row.calcMode === "inferred-cylinder-change") primary = '<span class="badge change">换瓶</span>';
    else if (row.calcMode === "pressure-meter-change") primary = '<span class="badge change">换瓶（压力监测）</span>';
    else if (row.calcMode === "liquid-fill" && row.change) primary = '<span class="badge fill">充装</span>';
    const provisional = row.stability === "provisional" ? '<span class="badge provisional">暂估</span>' : "";
    return provisional ? `<span class="badge-group">${primary}${provisional}</span>` : primary;
  }

  function renderAlerts(items, emptyText) {
    if (!items.length) return `<div class="empty-state">${escapeHtml(emptyText)}</div>`;
    return `
      <div class="alert-list">
        ${items
          .map(
            (item) => `
              <div class="alert-item">
                <span class="alert-dot ${item.status || item.latestStatus?.status || "normal"}"></span>
                <div class="alert-main">
                  <div class="alert-title">${item.title ? escapeHtml(item.title) : gasLabelHtml(item.id)}</div>
                  <div class="alert-meta">${escapeHtml(item.meta || "")}</div>
                </div>
                ${item.badge || ""}
              </div>
            `,
          )
          .join("")}
      </div>
    `;
  }

  function renderBarList(records, limit = 10) {
    const rows = topRecords(records, limit);
    if (!rows.length) return '<div class="empty-state">暂无用量数据</div>';
    const max = Math.max(...rows.map(recordConsumption), 1);
    return `
      <div class="bar-list">
        ${rows
          .map((row) => {
            const percent = Math.max((recordConsumption(row) / max) * 100, 2);
            return `
              <div class="bar-row">
                <div class="bar-label" title="${escapeHtml(row.id)}">${gasLabelHtml(row.id)}</div>
                <div class="bar-track">
                  <div class="bar-fill ${unitClass(row.unit)}" style="width:${percent}%"></div>
                </div>
                <div class="bar-value">${formatValue(row.consumption, row.unit)}</div>
              </div>
            `;
          })
          .join("")}
      </div>
    `;
  }

  function renderChangeList(records, limit = 8) {
    const rows = records
      .slice()
      .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")) || Math.abs(b.change || 0) - Math.abs(a.change || 0))
      .slice(0, limit);
    if (!rows.length) return '<div class="empty-state">当日无换瓶或充装记录</div>';

    return `
      <div class="alert-list">
        ${rows
          .map((row) => {
            const isFill = row.calcMode === "liquid-fill";
            const action = isFill ? "充装" : "换瓶";
            const actionValue = isFill ? formatValue(row.change, row.unit, 2) : `${formatNumber(row.change, 0)} 瓶`;
            const recordedAt = row.date ? `读数时间 ${row.date} 23:00` : "读数时间未提供";
            const meta = `${recordedAt} / ${action} ${actionValue} / 用量 ${formatValue(row.consumption, row.unit)} / ${formatValue(row.previousReading, row.unit)} -> ${formatValue(row.reading, row.unit)}`;
            return `
              <div class="alert-item">
                <span class="unit-icon ${unitClass(row.unit)}" data-icon="${unitIcon(row.unit)}"></span>
                <div class="alert-main">
                  <div class="alert-title">${gasLabelHtml(row.id)}</div>
                  <div class="alert-meta">${escapeHtml(meta)}</div>
                </div>
                ${modeBadge(row)}
              </div>
            `;
          })
          .join("")}
      </div>
    `;
  }

  function renderUnitLeaders(records) {
    const rows = DATA.units
      .map((unit) => topRecords(records.filter((row) => row.unit === unit), 1)[0])
      .filter(Boolean);
    if (!rows.length) return '<div class="empty-state">暂无当日用量数据</div>';

    return `
      <div class="alert-list">
        ${rows
          .map(
            (row) => `
              <div class="alert-item usage-leader">
                <span class="unit-icon ${unitClass(row.unit)}" data-icon="${unitIcon(row.unit)}"></span>
                <div class="alert-main">
                  <div class="alert-title">${gasLabelHtml(row.id)}</div>
                  <div class="alert-meta">该单位当日最高</div>
                </div>
                <div class="leader-value">${formatValue(row.consumption, row.unit)}</div>
              </div>
            `,
          )
          .join("")}
      </div>
    `;
  }

  function renderOverviewStatus({ activeGasCount, priorityItems, switchAlerts, expiryAlerts, readingAlerts, changeRows, records }) {
    const attentionCount = priorityItems.length;
    const status = attentionCount ? "需要确认" : "运行平稳";
    const tone = switchAlerts.some((item) => item.status === "critical") || expiryAlerts.some((item) => item.status === "expired") || readingAlerts.length ? "critical" : attentionCount ? "warning" : "normal";
    return `
      <section class="overview-status ${tone}">
        <div class="status-main">
          <div class="status-kicker">今日状态</div>
          <div class="status-title">${escapeHtml(status)}</div>
          <div class="status-copy">
            ${activeGasCount} 个气体有当前读数，${records.length} 行当日用量记录，换瓶/充装 ${changeRows.length} 条。
          </div>
        </div>
        <div class="status-facts">
          <div>
            <span>待处理</span>
            <strong>${attentionCount}</strong>
          </div>
          <div>
            <span>切换风险</span>
            <strong>${switchAlerts.length}</strong>
          </div>
          <div>
            <span>保质期风险</span>
            <strong>${expiryAlerts.length}</strong>
          </div>
          <div>
            <span>抄表复核</span>
            <strong>${readingAlerts.length}</strong>
          </div>
          <div>
            <span>操作记录</span>
            <strong>${changeRows.length}</strong>
          </div>
        </div>
      </section>
    `;
  }

  function renderPriorityQueue(items) {
    if (!items.length) return "";
    return `
      <section class="panel priority-queue">
        <div class="panel-header">
          <div class="panel-title"><span data-icon="alert"></span>优先处理</div>
          <button class="text-button" type="button" data-overview-detail="all">查看全部 ${items.length} 项</button>
        </div>
        <div class="panel-body">
          <div class="priority-list">
            ${items
              .slice(0, 3)
              .map(
                (item) => `
                  <div class="priority-item">
                    <span class="alert-dot ${item.status || "warning"}"></span>
                    <div class="alert-main">
                      <div class="alert-title">${gasLabelHtml(item.id)}</div>
                      <div class="alert-meta"><span class="priority-kind">${escapeHtml(item.kind)}</span>${escapeHtml(item.meta || "")}</div>
                    </div>
                    ${item.badge || ""}
                  </div>
                `,
              )
              .join("")}
          </div>
        </div>
      </section>
    `;
  }

  function renderOverviewDetailPanel(key, switchAlerts, expiryAlerts, readingAlerts, healthAlerts) {
    if (!key) return "";
    const allItems = [...switchAlerts, ...expiryAlerts, ...readingAlerts, ...healthAlerts];
    const config = {
      all: {
        icon: "alert",
        title: "待确认事项",
        note: `${allItems.length} 项`,
        summary: "汇总气瓶切换风险与库存保质期风险，按当前日期和库存状态判断。",
      },
      switch: {
        icon: "cylinder",
        title: "接近切换值",
        note: `${switchAlerts.length} 项`,
        summary: "按照现场设定的 Remains 切换值判断，低于或接近切换值的气瓶会进入这里。",
      },
      expiry: {
        icon: "hourglass",
        title: "保质期关注",
        note: `${expiryAlerts.length} 项`,
        summary: "仅展示有库存、已过期或 30 天内到期的气体。",
      },
      reading: {
        icon: "alert",
        title: "抄表复核",
        note: `${readingAlerts.length} 项`,
        summary: "提示无操作记录下的单日突跳且次日回归的读数，建议核对现场抄表。",
      },
      health: {
        icon: "alert",
        title: "数据健康",
        note: `${healthAlerts.length} 项`,
        summary: "提示读数与设备设定不一致、或关键设备配置缺失的情况。",
      },
    }[key];
    if (!config) return "";

    const body =
      key === "all"
        ? `
          <div class="risk-detail-grid">
            <div>
              <div class="detail-subtitle">气瓶切换风险</div>
              ${renderAlerts(switchAlerts, "当前没有接近或低于切换值的气瓶")}
            </div>
            <div>
              <div class="detail-subtitle">库存保质期风险</div>
              ${renderAlerts(expiryAlerts, "当前没有临期或过期库存")}
            </div>
            <div>
              <div class="detail-subtitle">抄表复核</div>
              ${renderAlerts(readingAlerts, "当前没有需要复核的读数")}
            </div>
            <div>
              <div class="detail-subtitle">数据健康</div>
              ${renderAlerts(healthAlerts, "当前没有需要确认的设备配置")}
            </div>
          </div>
        `
        : renderAlerts(
          key === "switch" ? switchAlerts : key === "expiry" ? expiryAlerts : key === "reading" ? readingAlerts : healthAlerts,
          key === "switch" ? "当前没有接近或低于切换值的气瓶" : key === "expiry" ? "当前没有临期或过期库存" : key === "reading" ? "当前没有需要复核的读数" : "当前没有需要确认的设备配置",
        );

    return `
      <section class="panel detail-panel">
        <div class="panel-header">
          <div>
            <div class="panel-title"><span data-icon="${config.icon}"></span>${escapeHtml(config.title)}</div>
            <div class="detail-summary">${escapeHtml(config.summary)}</div>
          </div>
          <div class="detail-actions">
            <div class="panel-note">${escapeHtml(config.note)}</div>
            <button class="icon-button detail-close" data-overview-detail-close type="button" title="关闭详情">
              <span data-icon="close"></span>
            </button>
          </div>
        </div>
        <div class="panel-body">
          ${body}
        </div>
      </section>
    `;
  }

  function renderTrend(series, unit) {
    if (!series.length) return '<div class="empty-state">暂无趋势数据</div>';
    const chartId = `chart-${chartQueue.length}-${Date.now()}`;
    chartQueue.push({ id: chartId, series, unit });
    return `<div class="echart-box" id="${chartId}" role="img" aria-label="趋势图"></div>`;
  }

  function renderDailyTable(records) {
    const rows = filteredByUnit(records)
      .filter(matchRecord)
      .sort((a, b) => recordConsumption(b) - recordConsumption(a));
    if (!rows.length) return '<div class="empty-state">暂无匹配记录</div>';

    return `
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>气体 / 气柜</th>
              <th>单位</th>
              <th class="number">24h用量</th>
              <th class="number">23:00读数</th>
              <th class="number">前日读数</th>
              <th class="number">换瓶/充装</th>
              <th class="number">距切换值</th>
              <th>状态</th>
            </tr>
          </thead>
          <tbody>
            ${rows
              .map((row) => {
                const gas = gasByNo.get(row.no);
                const distance = gas?.latestStatus?.distance;
                return `
                  <tr>
                    <td>
                      <div class="gas-cell">
                        <span class="unit-icon ${unitClass(row.unit)}" data-icon="${unitIcon(row.unit)}"></span>
                        <span class="gas-name" title="${escapeHtml(row.id)}">${gasLabelHtml(row.id)}</span>
                      </div>
                    </td>
                    <td>${escapeHtml(row.unit)}</td>
                    <td class="number">${formatValue(row.consumption, row.unit)}</td>
                    <td class="number">${formatNumber(row.reading, row.unit === "t" ? 2 : 1)}</td>
                    <td class="number">${formatNumber(row.previousReading, row.unit === "t" ? 2 : 1)}</td>
                    <td class="number">${formatNumber(row.change, row.unit === "t" ? 2 : 0)}</td>
                    <td class="number">${distance === null || distance === undefined ? "--" : formatValue(distance, row.unit)}</td>
                    <td>${modeBadge(row)}</td>
                  </tr>
                `;
              })
              .join("")}
          </tbody>
        </table>
      </div>
    `;
  }

  function aggregateRecords(records) {
    const map = new Map();
    records.forEach((row) => {
      if (!matchRecord(row)) return;
      const key = row.no;
      if (!map.has(key)) {
        const gas = gasByNo.get(row.no) || {};
        map.set(key, {
          no: row.no,
          id: row.id,
          unit: row.unit,
          total: 0,
          days: 0,
          activeDays: 0,
          peak: 0,
          peakDate: "",
          changes: 0,
          fills: 0,
          latestReading: gas.latestReading,
        });
      }
      const item = map.get(key);
      const value = recordConsumption(row);
      item.total += value;
      item.days += 1;
      if (value > 0) item.activeDays += 1;
      if (value > item.peak) {
        item.peak = value;
        item.peakDate = row.date;
      }
      if (row.calcMode === "liquid-fill") {
        item.fills += row.change || 0;
      } else {
        item.changes += row.change || 0;
      }
    });
    return Array.from(map.values()).sort((a, b) => b.total - a.total);
  }

  function renderAggregateTable(records) {
    const rows = aggregateRecords(filteredByUnit(records));
    if (!rows.length) return '<div class="empty-state">暂无匹配记录</div>';

    return `
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>气体 / 气柜</th>
              <th>单位</th>
              <th class="number">总用量</th>
              <th class="number">日均</th>
              <th class="number">峰值日</th>
              <th>峰值日期</th>
              <th class="number">换瓶/充装</th>
              <th class="number">最新读数</th>
            </tr>
          </thead>
          <tbody>
            ${rows
              .map(
                (row) => `
                  <tr>
                    <td>
                      <div class="gas-cell">
                        <span class="unit-icon ${unitClass(row.unit)}" data-icon="${unitIcon(row.unit)}"></span>
                        <span class="gas-name" title="${escapeHtml(row.id)}">${gasLabelHtml(row.id)}</span>
                      </div>
                    </td>
                    <td>${escapeHtml(row.unit)}</td>
                    <td class="number">${formatValue(row.total, row.unit)}</td>
                    <td class="number">${formatValue(row.total / Math.max(row.days, 1), row.unit)}</td>
                    <td class="number">${formatValue(row.peak, row.unit)}</td>
                    <td>${escapeHtml(row.peakDate || "--")}</td>
                    <td class="number">${row.unit === "t" ? formatValue(row.fills, row.unit, 2) : formatNumber(row.changes, 0)}</td>
                    <td class="number">${formatNumber(row.latestReading, row.unit === "t" ? 2 : 1)}</td>
                  </tr>
                `,
              )
              .join("")}
          </tbody>
        </table>
      </div>
    `;
  }

  function heatOpacity(value, max) {
    if (!value || !max) return 0;
    return Math.min(0.86, 0.12 + (value / max) * 0.74);
  }

  function renderDailyActivityHeatmap(records) {
    const visible = filteredByUnit(records);
    const days = unique(visible.map((row) => row.date)).sort();
    const rows = aggregateRecords(visible).slice(0, 14);
    if (!days.length || !rows.length) return '<div class="empty-state">暂无热力图数据</div>';

    const valueByGasDay = new Map();
    visible.forEach((row) => {
      const key = `${row.no}|${row.date}`;
      valueByGasDay.set(key, (valueByGasDay.get(key) || 0) + recordConsumption(row));
    });
    const max = Math.max(...Array.from(valueByGasDay.values()), 0);

    return `
      <div class="activity-map daily-activity" style="--day-count:${days.length}">
        <div class="activity-head">
          <span></span>
          <div class="activity-days">
            ${days.map((day) => `<span>${escapeHtml(day.slice(8))}</span>`).join("")}
          </div>
        </div>
        ${rows
          .map(
            (gas) => `
              <div class="activity-row">
                <div class="activity-label" title="${escapeHtml(gas.id)}">${gasLabelHtml(gas.id)}</div>
                <div class="activity-cells">
                  ${days
                    .map((day, index) => {
                      const value = valueByGasDay.get(`${gas.no}|${day}`) || 0;
                      const title = `${day} ${gasLabel(gas.id)}: ${formatValue(value, gas.unit)}`;
                      const edgeClass = index === 0 ? "edge-start" : index >= days.length - 3 ? "edge-right" : "";
                      return `<span class="activity-cell ${edgeClass} ${value ? "active" : ""}" style="--heat:${heatOpacity(value, max)}" data-tooltip="${escapeHtml(title)}" aria-label="${escapeHtml(title)}"></span>`;
                    })
                    .join("")}
                </div>
              </div>
            `,
          )
          .join("")}
      </div>
    `;
  }

  function renderYearActivityMatrix(records) {
    const visible = filteredByUnit(records);
    const months = DATA.months.filter((month) => month.startsWith(state.year));
    const rows = aggregateRecords(visible).slice(0, 16);
    if (!months.length || !rows.length) return '<div class="empty-state">暂无年度矩阵数据</div>';

    const valueByGasMonth = new Map();
    visible.forEach((row) => {
      const month = row.date.slice(0, 7);
      const key = `${row.no}|${month}`;
      valueByGasMonth.set(key, (valueByGasMonth.get(key) || 0) + recordConsumption(row));
    });
    const max = Math.max(...Array.from(valueByGasMonth.values()), 0);

    return `
      <div class="activity-map yearly-activity" style="--month-count:${months.length}">
        <div class="activity-head">
          <span></span>
          <div class="activity-months">
            ${months.map((month) => `<span>${escapeHtml(month.slice(5))}月</span>`).join("")}
          </div>
        </div>
        ${rows
          .map(
            (gas) => `
              <div class="activity-row">
                <div class="activity-label" title="${escapeHtml(gas.id)}">${gasLabelHtml(gas.id)}</div>
                <div class="activity-cells">
                  ${months
                    .map((month, index) => {
                      const value = valueByGasMonth.get(`${gas.no}|${month}`) || 0;
                      const title = `${formatMonth(month)} ${gasLabel(gas.id)}: ${formatValue(value, gas.unit)}`;
                      const edgeClass = index === 0 ? "edge-start" : index >= months.length - 3 ? "edge-right" : "";
                      return `<span class="activity-cell ${edgeClass} ${value ? "active" : ""}" style="--heat:${heatOpacity(value, max)}" data-tooltip="${escapeHtml(title)}" aria-label="${escapeHtml(title)}"></span>`;
                    })
                    .join("")}
                </div>
              </div>
            `,
          )
          .join("")}
      </div>
    `;
  }

  function renderYearSummaryTable(records) {
    const rows = aggregateRecords(filteredByUnit(records)).map((row) => {
      const gasRecords = records.filter((item) => item.no === row.no);
      const monthly = groupSum(gasRecords, (item) => item.date.slice(0, 7));
      const peak = Array.from(monthly.entries()).sort((a, b) => b[1] - a[1])[0] || ["--", 0];
      const lastChange = gasRecords
        .filter((item) => item.change)
        .sort((a, b) => b.date.localeCompare(a.date))[0];
      return {
        ...row,
        monthCount: monthly.size || 1,
        peakMonth: peak[0],
        peakMonthValue: peak[1],
        changeEvents: gasRecords.filter((item) => item.change).length,
        lastChangeDate: lastChange?.date || "--",
      };
    });
    if (!rows.length) return '<div class="empty-state">暂无年度汇总数据</div>';

    return `
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>气体 / 气柜</th>
              <th>单位</th>
              <th class="number">全年累计</th>
              <th class="number">月均</th>
              <th>峰值月</th>
              <th class="number">峰值月用量</th>
              <th class="number">换瓶/充装次数</th>
              <th>最近一次</th>
            </tr>
          </thead>
          <tbody>
            ${rows
              .map(
                (row) => `
                  <tr>
                    <td>
                      <div class="gas-cell">
                        <span class="unit-icon ${unitClass(row.unit)}" data-icon="${unitIcon(row.unit)}"></span>
                        <span class="gas-name" title="${escapeHtml(row.id)}">${gasLabelHtml(row.id)}</span>
                      </div>
                    </td>
                    <td>${escapeHtml(row.unit)}</td>
                    <td class="number">${formatValue(row.total, row.unit)}</td>
                    <td class="number">${formatValue(row.total / row.monthCount, row.unit)}</td>
                    <td>${row.peakMonth === "--" ? "--" : escapeHtml(formatMonth(row.peakMonth))}</td>
                    <td class="number">${formatValue(row.peakMonthValue, row.unit)}</td>
                    <td class="number">${formatNumber(row.changeEvents, 0)}</td>
                    <td>${escapeHtml(row.lastChangeDate)}</td>
                  </tr>
                `,
              )
              .join("")}
          </tbody>
        </table>
      </div>
    `;
  }

  function renderOverview() {
    const latestRecords = recordsForDate(state.date);
    const previousDate = dayBefore(state.date);
    const previousRecords = previousDate ? filteredByUnit(recordsForDate(previousDate), "all") : [];
    const visibleLatest = filteredByUnit(latestRecords, "all");
    const gasStatusRows = gasStatusForDate(visibleLatest);
    const activeGasCount = gasStatusRows.filter((item) => item.latestReading !== null && item.latestReading !== 0).length;
    const switchAlerts = gasStatusRows
      .filter((gas) => ["critical", "warning"].includes(gas.latestStatus.status))
      .filter(matchGas)
      .sort((a, b) => (a.latestStatus.usablePercent ?? 1) - (b.latestStatus.usablePercent ?? 1))
      .map((gas) => ({
        id: gas.id,
        status: gas.latestStatus.status,
        meta: gas.latestStatus.usablePercent === null
          ? `${formatValue(gas.latestReading, gas.unit)} / 切换值 ${formatValue(gas.latestStatus.threshold, gas.switchUnit || gas.unit)} / 高出 ${formatValue(gas.latestStatus.distance, gas.unit)}`
          : `${formatValue(gas.latestReading, gas.unit)} / 切换值 ${formatValue(gas.remains, gas.switchUnit || gas.unit)} / 余量 ${formatPercent(gas.latestStatus.usablePercent)}`,
        badge: statusBadge(gas.latestStatus.status),
      }));

    const inventoryAtDate = inventoryForDate(state.date);
    const expiryAlerts = inventoryAtDate
      .filter((item) => item.expiry && ["expired", "critical", "warning"].includes(item.status) && (item.total || 0) > 0)
      .filter((item) => matchText(item.id))
      .sort((a, b) => a.daysLeft - b.daysLeft)
      .map((item) => ({
        id: item.id,
        status: item.status,
        meta: `${item.expiry} / 库存 ${formatNumber(item.total, 0)} / ${item.daysLeft} 天`,
        badge: expiryBadge(item.status),
      }));

    const readingAlerts = [
      ...confirmedReadingCorrectionsForDate(state.date),
      ...dataIssueAlertsForDate(state.date, ["invalid-reading", "missing-latest-reading", "meter-reset", "sudden-zero"]),
      ...readingAnomaliesForDate(state.date),
    ].filter((item) => matchText(item.id));
    const healthAlerts = dataHealthAlerts(gasStatusRows, state.date).filter((item) => matchText(item.id));
    const changeRows = visibleLatest.filter((row) => ["cylinder-change", "inferred-cylinder-change", "pressure-meter-change"].includes(row.calcMode) || (row.calcMode === "liquid-fill" && row.change));
    const rankRows = visibleLatest.filter((row) => row.unit === state.overviewRankUnit);
    const priorityOrder = { critical: 0, expired: 0, warning: 1 };
    const priorityItems = [
      ...switchAlerts.map((item) => ({ ...item, kind: "切换风险" })),
      ...expiryAlerts.map((item) => ({ ...item, kind: "保质期" })),
      ...readingAlerts.map((item) => ({ ...item, kind: "抄表复核" })),
      ...healthAlerts,
    ].sort((a, b) => (priorityOrder[a.status] ?? 2) - (priorityOrder[b.status] ?? 2));
    const attentionCount = priorityItems.length;
    const primaryPanel = priorityItems.length
      ? `
          <section class="panel">
            <div class="panel-header">
              <div class="panel-title"><span data-icon="alert"></span>风险详情</div>
              <div class="panel-note">${priorityItems.length} 项</div>
            </div>
            <div class="panel-body">
              ${renderAlerts(priorityItems, "当前没有待确认事项")}
            </div>
          </section>
        `
      : `
          <section class="panel">
            <div class="panel-header">
              <div class="panel-title"><span data-icon="chart"></span>当日用量最大</div>
              <div class="panel-note">按单位分开列出</div>
            </div>
            <div class="panel-body">
              ${renderUnitLeaders(visibleLatest)}
            </div>
          </section>
        `;

    content.innerHTML = `
      <div class="view-stack">
        <div class="control-row">
          <div class="control-cluster">
            ${overviewDateSelect()}
          </div>
          <div class="status-strip">
            <span class="source-chip"><span data-icon="calendar"></span>${escapeHtml(state.date)} 23:00</span>
            <span class="source-chip"><span data-icon="cylinder"></span>${activeGasCount} 个当前读数</span>
            <span class="source-chip"><span data-icon="alert"></span>${switchAlerts.length} 个接近切换</span>
            ${healthAlerts.length ? `<button class="source-chip health-chip" type="button" data-overview-detail="health"><span data-icon="alert"></span>${healthAlerts.length} 项数据健康待确认</button>` : ""}
          </div>
        </div>

        ${renderOverviewStatus({ activeGasCount, priorityItems, switchAlerts, expiryAlerts, readingAlerts, changeRows, records: visibleLatest })}

        ${renderPriorityQueue(priorityItems)}

        <div class="summary-grid">
          ${metricCard("待确认事项", attentionCount, "风险、复核与数据健康", "alert", attentionCount ? "warning" : "", "all")}
          ${metricCard("接近切换值", switchAlerts.length, "按所选日期读数判断", "cylinder", switchAlerts.length ? "warning" : "", "switch")}
          ${metricCard("保质期关注", expiryAlerts.length, `按 ${state.date} 判断`, "hourglass", expiryAlerts.length ? "warning" : "", "expiry")}
          ${metricCard("抄表复核", readingAlerts.length, "单日突跳并回归的读数", "alert", readingAlerts.length ? "critical" : "", "reading")}
        </div>

        ${renderOverviewDetailPanel(state.overviewDetail, switchAlerts, expiryAlerts, readingAlerts, healthAlerts)}

        ${renderUnitCards(visibleLatest, previousDate ? `当日总量 / 对比 ${previousDate.slice(5)}` : "当日总量", previousDate ? previousRecords : null)}

        <div class="two-column">
          ${primaryPanel}
          <section class="panel">
            <div class="panel-header">
              <div class="panel-title"><span data-icon="refresh"></span>换瓶与充装</div>
              <div class="panel-note">${changeRows.length} 条</div>
            </div>
            <div class="panel-body">
              ${renderChangeList(changeRows, 8)}
            </div>
          </section>
        </div>

        <section class="panel">
          <div class="panel-header">
            <div class="panel-title"><span data-icon="columns"></span>当日排行</div>
            ${renderOverviewRankSegmented()}
          </div>
          <div class="panel-body">
            ${renderBarList(rankRows, 12)}
          </div>
        </section>
      </div>
    `;
  }

  function periodRecords(grain = state.grain) {
    if (grain === "day") return recordsForDate(state.date);
    if (grain === "month") {
      return DATA.daily.filter((row) => row.date.startsWith(state.month) && matchRecord(row));
    }
    return DATA.daily.filter((row) => row.date.startsWith(state.year) && matchRecord(row));
  }

  function trendSeries(records, grain = state.grain) {
    const visible = filteredByUnit(records);
    if (grain === "year") {
      const totals = groupSum(visible, (row) => row.date.slice(0, 7));
      return DATA.months
        .filter((month) => month.startsWith(state.year))
        .map((month) => ({
          label: month.slice(5),
          value: totals.get(month) || 0,
        }));
    }
    const days = unique(records.map((row) => row.date)).sort();
    const totals = groupSum(visible, (row) => row.date);
    return days.map((day) => ({
      label: day.slice(5),
      value: totals.get(day) || 0,
    }));
  }

  function recentDayTrend() {
    const index = Math.max(dayOptions.indexOf(state.date), 0);
    const days = dayOptions.slice(Math.max(0, index - 6), index + 1);
    const unitRecords = filteredByUsageGasType(DATA.daily.filter((row) => row.unit === state.unit && matchRecord(row)));
    const totals = groupSum(unitRecords, (row) => row.date);
    return days.map((day) => ({
      label: day.slice(5),
      value: totals.get(day) || 0,
    }));
  }

  function periodLabel() {
    if (state.grain === "day") return state.date;
    if (state.grain === "month") return formatMonth(state.month);
    return `${state.year}年`;
  }

  function daySelectOptions() {
    const days = dayOptions.length ? dayOptions : [state.date || localDateIso()];
    return days
      .slice()
      .reverse()
      .map((day) => ({ value: day, label: day }));
  }

  function periodSelect() {
    if (state.grain === "day") {
      return selectField(
        "dateSelect",
        "calendar",
        daySelectOptions(),
        state.date,
      );
    }
    if (state.grain === "month") {
      return selectField(
        "monthSelect",
        "calendar",
        DATA.months
          .slice()
          .reverse()
          .map((month) => ({ value: month, label: formatMonth(month) })),
        state.month,
      );
    }
    return selectField(
      "yearSelect",
      "calendar",
      DATA.years
        .slice()
        .reverse()
        .map((year) => ({ value: year, label: `${year}年` })),
      state.year,
    );
  }

  function usageGasTypeSelect() {
    const options = [{ value: "all", label: "全部气体" }, ...gasTypeOptions()];
    const selected = options.some((item) => item.value === state.usageGasType)
      ? state.usageGasType
      : "all";
    if (selected !== state.usageGasType) state.usageGasType = selected;
    return selectField("usageGasTypeSelect", "tank", options, selected);
  }

  function overviewDateSelect() {
    return selectField(
      "dateSelect",
      "calendar",
      daySelectOptions(),
      state.date,
    );
  }

  function gasStatusForDate(records) {
    const byNo = new Map(records.map((row) => [row.no, row]));
    return DATA.gases.map((gas) => {
      const row = byNo.get(gas.no);
      const latestReading = row ? row.reading : gas.latestReading;
      return {
        ...gas,
        latestReading,
        latestStatus: readingStatus(
          latestReading,
          gas.capacity,
          gas.remains,
          gas.monitoringMode === "pressure-meter" ? GAS_MONITORING_RULES[gas.id] : null,
        ),
      };
    });
  }

  function readingAnomaliesForDate(day) {
    const dayIndex = dayOptions.indexOf(day);
    const nextDay = dayIndex >= 0 ? dayOptions[dayIndex + 1] : null;
    const nextByNo = nextDay ? new Map(DATA.daily.filter((row) => row.date === nextDay).map((row) => [row.no, row])) : new Map();

    return DATA.daily
      .filter((row) => row.date === day)
      .filter((row) => row.previousReading !== null && row.reading !== null && !row.change)
      .map((row) => ({ row, next: nextByNo.get(row.no), gas: gasByNo.get(row.no) }))
      .filter(({ gas }) => gas && gas.monitoringMode !== "pressure-meter" && rowIsNotLiquid(gas))
      .filter(({ row, next, gas }) => {
        const upperRatio = row.unit === "psi" ? 1.3 : 1.5;
        const outsideConfiguredRange = gas.capacity !== null && gas.capacityUnit === row.unit && row.reading > gas.capacity * upperRatio;
        if (outsideConfiguredRange) return true;
        if (!next || next.reading === null || next.change) return false;
        const expected = (row.previousReading + next.reading) / 2;
        const deviation = Math.abs(row.reading - expected);
        const continuity = Math.abs(next.reading - row.previousReading);
        const scale = Math.max(Math.abs(row.previousReading), Math.abs(next.reading), 1);
        const spikeLimit = Math.max(gas.capacity ? gas.capacity * 0.25 : 0, scale * 0.3, row.unit === "psi" ? 250 : 1);
        const returnLimit = Math.max(gas.capacity ? gas.capacity * 0.12 : 0, scale * 0.08, row.unit === "psi" ? 50 : 0.2);
        return deviation >= spikeLimit && continuity <= returnLimit;
      })
      .map(({ row, next, gas }) => {
        const upperRatio = row.unit === "psi" ? 1.3 : 1.5;
        const outsideConfiguredRange = gas.capacity !== null && gas.capacityUnit === row.unit && row.reading > gas.capacity * upperRatio;
        const adjacentReadings = next
          ? ` / 前日 ${formatValue(row.previousReading, row.unit)} / 次日 ${formatValue(next.reading, row.unit)}`
          : ` / 前日 ${formatValue(row.previousReading, row.unit)}`;
        return {
        id: row.id,
        status: "critical",
        meta: outsideConfiguredRange
          ? `${day} ${formatValue(row.reading, row.unit)} 高于满瓶设定 ${formatValue(gas.capacity, gas.capacityUnit || row.unit)}${adjacentReadings}`
          : `${day} ${formatValue(row.reading, row.unit)}${adjacentReadings}`,
        badge: `<span class="badge critical">${outsideConfiguredRange ? "疑似抄表错误" : "建议复核"}</span>`,
        };
      });
  }

  function confirmedReadingCorrectionsForDate(day) {
    return (DATA.dataCorrections || [])
      .filter((item) => item.date === day)
      .map((item) => ({
        id: item.id,
        status: "warning",
        meta: `${day} 源表 ${formatValue(item.recorded, item.unit)} 已按确认值更正为 ${formatValue(item.corrected, item.unit)}。`,
        badge: '<span class="badge warning">已修正</span>',
      }));
  }

  function dataIssueAlertsForDate(day, types) {
    return (DATA.dataIssues || [])
      .filter((item) => item.date === day && types.includes(item.type))
      .map((item) => ({
        id: item.id || `编号 ${item.no}`,
        status: item.severity === "critical" ? "critical" : "warning",
        meta: item.reading === undefined || item.reading === null
          ? item.message
          : `${formatValue(item.reading, item.unit)} / ${item.message}`,
        badge: `<span class="badge ${item.severity === "critical" ? "critical" : "warning"}">${item.type === "invalid-reading" ? "已隔离" : "待确认"}</span>`,
      }));
  }

  function rowIsNotLiquid(gas) {
    return gas.unit.toLowerCase() !== "t" && !gas.id.toUpperCase().includes("LIN");
  }

  function dataHealthAlerts(gases, day) {
    const configurationAlerts = gases
      .filter((gas) => gas.latestReading !== null && gas.latestReading !== 0 && gas.monitoringMode !== "pressure-meter")
      .flatMap((gas) => {
        if (gas.measurementMode === "depleting-inventory" && (gas.capacity === null || gas.remains === null)) {
          return [{
            id: gas.id,
            kind: "配置缺失",
            status: "warning",
            meta: "缺少满瓶值或切换值，无法完整判断气瓶状态。",
            badge: '<span class="badge warning">配置待确认</span>',
          }];
        }
        return [];
      });
    const issueAlerts = (DATA.dataIssues || [])
      .filter((item) => ["schema-mismatch", "capacity-drift", "unmatched-change-record", "duplicate-change-record"].includes(item.type))
      .filter((item) => item.date === null || item.date === day)
      .map((item) => ({
        id: item.id || `编号 ${item.no}`,
        kind: item.type === "capacity-drift" ? "配置偏差" : item.type === "schema-mismatch" ? "表格关联" : "操作记录",
        status: item.severity === "critical" ? "critical" : "warning",
        meta: item.message,
        badge: `<span class="badge warning">${item.type === "capacity-drift" ? "配置待核对" : "数据待确认"}</span>`,
      }));
    return [...configurationAlerts, ...issueAlerts];
  }

  function renderUsage() {
    const records = periodRecords();
    const visible = filteredByUsageGasType(filteredByUnit(records));
    const aggregateRows = aggregateRecords(visible);
    const topRows =
      state.grain === "day"
        ? topRecords(visible, 10)
        : aggregateRows.slice(0, 10).map((row) => ({
            id: row.id,
            unit: row.unit,
            consumption: row.total,
          }));
    const total = visible.reduce((sum, row) => sum + recordConsumption(row), 0);
    const dayCount = state.grain === "day" ? 1 : unique(records.map((row) => row.date)).length || 1;
    const topItem = topRows[0];
    const changes = visible.reduce((sum, row) => sum + (row.change || 0), 0);
    const series = state.grain === "day" ? recentDayTrend() : trendSeries(visible);
    const label = periodLabel();
    const trendTitle = state.grain === "day" ? "近7日趋势" : state.grain === "month" ? "日趋势" : "月趋势";
    const changeRows = visible.filter((row) => ["cylinder-change", "inferred-cylinder-change", "pressure-meter-change"].includes(row.calcMode) || (row.calcMode === "liquid-fill" && row.change));
    const activitySection =
      state.grain === "month"
        ? `
          <section class="panel">
            <div class="panel-header">
              <div class="panel-title"><span data-icon="layout"></span>月内用量强度</div>
              <div class="panel-note">悬停查看每日用量</div>
            </div>
            <div class="panel-body">
              ${renderDailyActivityHeatmap(visible)}
            </div>
          </section>
        `
        : state.grain === "year"
          ? `
            <section class="panel">
              <div class="panel-header">
                <div class="panel-title"><span data-icon="layout"></span>年度月度强度</div>
                <div class="panel-note">悬停查看月用量</div>
              </div>
              <div class="panel-body">
                ${renderYearActivityMatrix(visible)}
              </div>
            </section>
          `
          : "";
    const detailTitle = state.grain === "day" ? "日明细表" : state.grain === "month" ? "月度汇总表" : "年度摘要表";
    const detailBody =
      state.grain === "day"
        ? renderDailyTable(visible)
        : state.grain === "month"
          ? renderAggregateTable(visible)
          : renderYearSummaryTable(visible);
    const sidePanel =
      state.grain === "month"
        ? `
          <section class="panel">
            <div class="panel-header">
              <div class="panel-title"><span data-icon="refresh"></span>月内换瓶与充装</div>
              <div class="panel-note">${changeRows.length} 条</div>
            </div>
            <div class="panel-body">
              ${renderChangeList(changeRows, 12)}
            </div>
          </section>
        `
        : `
          <section class="panel">
            <div class="panel-header">
              <div class="panel-title"><span data-icon="layout"></span>${state.grain === "day" ? "当天排行" : "年度排行"}</div>
              <div class="panel-note">${topItem ? escapeHtml(topItem.id) : "Top 10"}</div>
            </div>
            <div class="panel-body">
              ${renderBarList(topRows, 10)}
            </div>
          </section>
        `;

    content.innerHTML = `
      <div class="view-stack">
        <div class="control-row">
          <div class="control-cluster">
            ${renderGrainSegmented()}
            ${renderUnitSegmented()}
            ${periodSelect()}
            ${usageGasTypeSelect()}
          </div>
          <div class="status-strip">
            <span class="source-chip"><span data-icon="refresh"></span>换瓶补偿已计入</span>
            <span class="source-chip"><span data-icon="tank"></span>液氮充装单独计算</span>
          </div>
        </div>

        <div class="summary-grid">
          ${metricCard("当前周期", escapeHtml(label), state.usageGasType === "all" ? `${state.unit} 单位` : gasLabel(state.usageGasType), "calendar")}
          ${metricCard("周期总用量", formatValue(total, state.unit), state.usageGasType === "all" ? "只统计当前单位" : "所选气体类型", unitIcon(state.unit))}
          ${metricCard("日均用量", formatValue(total / dayCount, state.unit), `${dayCount} 个自然日`, "chart")}
          ${metricCard("换瓶/充装", formatNumber(changes, state.unit === "t" ? 2 : 0), "当前周期记录", "refresh")}
        </div>

        <div class="two-column">
          <section class="panel">
            <div class="panel-header">
              <div class="panel-title"><span data-icon="chart"></span>${trendTitle}</div>
              <div class="panel-note">${escapeHtml(state.unit)}</div>
            </div>
            <div class="panel-body chart-box">
              ${renderTrend(series, state.unit)}
            </div>
          </section>
          ${sidePanel}
        </div>

        ${activitySection}

        <section class="panel">
          <div class="panel-header">
            <div class="panel-title"><span data-icon="columns"></span>${detailTitle}</div>
            <div class="panel-note">${escapeHtml(label)} / ${escapeHtml(state.unit)}</div>
          </div>
          <div class="panel-body">
            ${detailBody}
          </div>
        </section>
      </div>
    `;
  }

  function renderCylinderStatusTable(gases) {
    if (!gases.length) return '<div class="empty-state">暂无匹配气瓶状态</div>';
    return `
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>气体 / 气柜</th>
              <th>单位</th>
              <th class="number">当前读数</th>
              <th class="number">满瓶值</th>
              <th class="number">切换值</th>
              <th class="number">距切换值</th>
              <th class="number">可用余量</th>
              <th>状态</th>
            </tr>
          </thead>
          <tbody>
            ${gases
              .map(
                (gas) => `
                  <tr>
                    <td>
                      <div class="gas-cell">
                        <span class="unit-icon ${unitClass(gas.unit)}" data-icon="${unitIcon(gas.unit)}"></span>
                        <span class="gas-name" title="${escapeHtml(gas.id)}">${gasLabelHtml(gas.id)}</span>
                      </div>
                    </td>
                    <td>${escapeHtml(gas.unit)}</td>
                    <td class="number">${formatNumber(gas.latestReading, gas.unit === "t" ? 2 : 1)}</td>
                    <td class="number">${formatValue(gas.capacity, gas.capacityUnit || gas.unit)}</td>
                    <td class="number">${formatValue(gas.remains, gas.switchUnit || gas.unit)}</td>
                    <td class="number">${gas.latestStatus.distance === null ? "--" : formatValue(gas.latestStatus.distance, gas.unit)}</td>
                    <td class="number">${formatPercent(gas.latestStatus.usablePercent)}</td>
                    <td>${statusBadge(gas.latestStatus.status)}</td>
                  </tr>
                `,
              )
              .join("")}
          </tbody>
        </table>
      </div>
    `;
  }

  function renderCylinders() {
    const gases = DATA.gases
      .filter(matchGas)
      .filter((gas) => state.unit === "all" || gas.unit === state.unit)
      .sort((a, b) => {
        const rank = { critical: 0, warning: 1, normal: 2, none: 3 };
        const ar = rank[a.latestStatus.status] ?? 4;
        const br = rank[b.latestStatus.status] ?? 4;
        if (ar !== br) return ar - br;
        return (a.latestStatus.usablePercent ?? 2) - (b.latestStatus.usablePercent ?? 2);
      });
    const watched = gases.filter((gas) => ["critical", "warning"].includes(gas.latestStatus.status));
    const normal = gases.filter((gas) => gas.latestStatus.status === "normal");
    const missing = gases.filter((gas) => gas.latestStatus.status === "none");

    content.innerHTML = `
      <div class="view-stack">
        <div class="control-row">
          <div class="control-cluster">
            ${renderSegmented(
              [{ value: "all", label: "全部" }, ...DATA.units.map((unit) => ({ value: unit, label: unit }))],
              state.unit,
              "unit",
              "单位筛选",
            )}
          </div>
          <div class="status-strip">
            <span class="source-chip"><span data-icon="calendar"></span>${escapeHtml(DATA.overview.latestReadingDate)} 23:00</span>
            <span class="source-chip"><span data-icon="alert"></span>按切换值优先排序</span>
          </div>
        </div>

        <div class="summary-grid">
          ${metricCard("接近/低于切换", watched.length, "需要优先确认", "alert", watched.length ? "warning" : "")}
          ${metricCard("状态正常", normal.length, "有满瓶与切换参数", "cylinder")}
          ${metricCard("参数缺失", missing.length, "未配置 Full Capacity/Remains", "columns")}
          ${metricCard("当前记录", gases.length, "匹配筛选条件", "layout")}
        </div>

        <section class="panel">
          <div class="panel-header">
            <div class="panel-title"><span data-icon="cylinder"></span>气瓶状态表</div>
            <div class="panel-note">按风险优先</div>
          </div>
          <div class="panel-body">
            ${renderCylinderStatusTable(gases)}
          </div>
        </section>
      </div>
    `;
  }

  function renderInventoryTable(rows) {
    if (!rows.length) return '<div class="empty-state">暂无匹配库存记录</div>';
    return `
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>气体</th>
              <th>规格</th>
              <th class="number">库存</th>
              <th>保质期</th>
              <th class="number">剩余天数</th>
              <th>状态</th>
            </tr>
          </thead>
          <tbody>
            ${rows
              .map(
                (row) => `
                  <tr>
                    <td><span class="gas-name" title="${escapeHtml(row.id)}">${gasLabelHtml(row.id)}</span></td>
                    <td>${escapeHtml(row.volume)}</td>
                    <td class="number">${formatNumber(row.total, 0)}</td>
                    <td>${escapeHtml(row.expiry || "--")}</td>
                    <td class="number">${row.daysLeft === null ? "--" : formatNumber(row.daysLeft, 0)}</td>
                    <td>${expiryBadge(row.status)}</td>
                  </tr>
                `,
              )
              .join("")}
          </tbody>
        </table>
      </div>
    `;
  }

  function renderInventory() {
    const rows = inventoryForDate(state.date)
      .filter((row) => matchText(row.id) || matchText(row.volume))
      .sort((a, b) => {
        const av = a.daysLeft === null ? Number.POSITIVE_INFINITY : a.daysLeft;
        const bv = b.daysLeft === null ? Number.POSITIVE_INFINITY : b.daysLeft;
        return av - bv;
      });
    const watch = rows.filter((row) => row.expiry && ["expired", "critical", "warning"].includes(row.status) && (row.total || 0) > 0);
    const stocked = rows.filter((row) => (row.total || 0) > 0);
    const noExpiry = rows.filter((row) => !row.expiry && (row.total || 0) > 0);
    const totalStock = stocked.reduce((sum, row) => sum + (row.total || 0), 0);

    content.innerHTML = `
      <div class="view-stack">
        <div class="control-row">
          <div class="control-cluster">
            ${overviewDateSelect()}
          </div>
          <div class="status-strip">
            <span class="source-chip"><span data-icon="hourglass"></span>30天内到期视为预警</span>
            <span class="source-chip"><span data-icon="calendar"></span>基准日期 ${escapeHtml(state.date)}</span>
          </div>
        </div>

        <div class="summary-grid">
          ${metricCard("保质期预警", watch.length, "有库存且30天内", "hourglass", watch.length ? "warning" : "")}
          ${metricCard("有库存气体", stocked.length, "库存数量大于0", "cylinder")}
          ${metricCard("无期限库存", noExpiry.length, "未设置保质期", "columns")}
          ${metricCard("库存合计", formatNumber(totalStock, 0), "按瓶/罐数量汇总", "layout")}
        </div>

        <section class="panel">
          <div class="panel-header">
            <div class="panel-title"><span data-icon="hourglass"></span>库存保质期表</div>
            <div class="panel-note">按剩余天数排序</div>
          </div>
          <div class="panel-body">
            ${renderInventoryTable(rows)}
          </div>
        </section>
      </div>
    `;
  }

  function normalizeEncyclopediaKey(value) {
    return String(value || "")
      .toUpperCase()
      .replace(/[％%]/g, "%")
      .replace(/[^A-Z0-9%]/g, "");
  }

  function profileForGas(gas) {
    const value = normalizeEncyclopediaKey(gas?.id);
    return ENCYCLOPEDIA.profiles
      .flatMap((profile) =>
        profile.aliases
          .map((alias) => normalizeEncyclopediaKey(alias))
          .filter((alias) => value.includes(alias))
          .map((alias) => ({ profile, score: alias.length })),
      )
      .sort((a, b) => b.score - a.score)[0]?.profile;
  }

  function encyclopediaEntries() {
    const entryByKey = new Map(
      ENCYCLOPEDIA.profiles.map((profile) => [profile.key, { profile, systems: [] }]),
    );
    DATA.gases.forEach((gas) => {
      const profile = profileForGas(gas);
      if (profile) entryByKey.get(profile.key)?.systems.push(gas);
    });
    return Array.from(entryByKey.values()).filter((entry) => entry.systems.length);
  }

  function roomDefinition(roomKey) {
    return ENCYCLOPEDIA.room[roomKey] || { label: "待核对", note: "现场存放位置待确认", tone: "verify" };
  }

  function encyclopediaSearchText(profile) {
    return [
      profile.formula,
      profile.name,
      profile.english,
      profile.kind,
      profile.composition,
      profile.appearance,
      ...(profile.appearanceTraits || []),
      profile.summary,
      profile.use,
      ...profile.risks,
    ]
      .join(" ")
      .toLowerCase();
  }

  function encyclopediaRiskClass(risk) {
    if (risk.includes("氧化")) return "oxidizer";
    if (risk.includes("毒") || risk.includes("腐蚀") || risk.includes("刺激")) return "toxic";
    if (risk.includes("燃") || risk.includes("自燃")) return "flammable";
    if (risk.includes("反应")) return "reactive";
    if (risk.includes("温室")) return "climate";
    return "neutral";
  }

  function renderRiskChips(risks, compact = false) {
    return `<div class="risk-chips ${compact ? "compact" : ""}">${risks
      .map((risk) => `<span class="risk-chip ${encyclopediaRiskClass(risk)}">${escapeHtml(risk)}</span>`)
      .join("")}</div>`;
  }

  function renderAppearanceChips(traits) {
    if (!traits?.length) return "";
    return `<div class="appearance-chips">${traits
      .map((trait) => `<span class="appearance-chip">${escapeHtml(trait)}</span>`)
      .join("")}</div>`;
  }

  function encyclopediaSourceLinks(profile) {
    const pubchemUrl = `https://pubchem.ncbi.nlm.nih.gov/#query=${encodeURIComponent(profile.pubchem)}`;
    const wikiUrl = `https://en.wikipedia.org/wiki/${encodeURIComponent(profile.wiki)}`;
    const literatureUrl = `https://www.sciencedirect.com/search?qs=${encodeURIComponent(profile.topic)}`;
    return `
      <div class="knowledge-sources">
        <a href="${pubchemUrl}" target="_blank" rel="noreferrer"><span>PubChem 物性资料</span><span data-icon="external"></span></a>
        <a href="${wikiUrl}" target="_blank" rel="noreferrer"><span>Wikipedia 性质概览</span><span data-icon="external"></span></a>
        <a href="${literatureUrl}" target="_blank" rel="noreferrer"><span>ScienceDirect 文献检索</span><span data-icon="external"></span></a>
      </div>
    `;
  }

  function encyclopediaProfileCard(entry) {
    const { profile, systems } = entry;
    const room = roomDefinition(profile.room);
    const liveReadings = systems.filter((item) => item.latestReading !== null && item.latestReading !== 0).length;
    return `
      <button class="knowledge-card" type="button" data-encyclopedia-profile="${escapeHtml(profile.key)}">
        <div class="knowledge-card-top">
          <span class="knowledge-formula">${chemicalFormulaHtml(profile.formula)}</span>
          <span class="room-dot ${escapeHtml(room.tone)}" title="${escapeHtml(room.label)}"></span>
        </div>
        <div class="knowledge-name">${escapeHtml(profile.name)}</div>
        <div class="knowledge-english">${escapeHtml(profile.english)}</div>
        ${renderRiskChips(profile.risks, true)}
        <div class="knowledge-card-foot">
          <span>${escapeHtml(room.label)}</span>
          <span>${systems.length} 个系统 / ${liveReadings} 个在读</span>
        </div>
      </button>
    `;
  }

  function encyclopediaSystemList(entry) {
    const systems = entry.systems;
    if (!systems.length) return '<div class="empty-state">当前用量表未找到关联设备</div>';
    return `
      <div class="knowledge-system-list">
        ${systems
          .map((gas) => {
            const status = gas.latestStatus?.status || "none";
            const reading = gas.latestReading === null ? "--" : formatValue(gas.latestReading, gas.unit);
            return `
              <div class="knowledge-system-row">
                <div>
                  <div class="knowledge-system-id">${gasLabelHtml(gas.id)}</div>
                  <div class="knowledge-system-meta">${escapeHtml(gas.unit)} 读数 / ${escapeHtml(status === "none" ? "状态参数待补充" : "已接入当前状态")}</div>
                </div>
                <div class="knowledge-system-reading">${reading}</div>
                <div class="knowledge-system-actions">
                  <button class="mini-action" type="button" data-encyclopedia-route="cylinders" data-encyclopedia-gas="${gas.no}">状态</button>
                  <button class="mini-action" type="button" data-encyclopedia-route="usage" data-encyclopedia-gas="${gas.no}">用量</button>
                </div>
              </div>
            `;
          })
          .join("")}
      </div>
    `;
  }

  function moleculeSvg(viewBox, content, label) {
    return `<svg class="molecule-svg" viewBox="${viewBox}" role="img" aria-label="${escapeHtml(label)} 结构式" xmlns="http://www.w3.org/2000/svg">${content}</svg>`;
  }

  function moleculeAtom(symbol, label) {
    return moleculeSvg("0 0 180 120", `<text class="molecule-center" x="90" y="72" text-anchor="middle">${escapeHtml(symbol)}</text>`, label);
  }

  function moleculeLinear(parts, bonds, label) {
    const step = 150 / Math.max(parts.length - 1, 1);
    const nodes = parts.map((part, index) => ({ x: 15 + index * step, y: 60, text: part }));
    const lines = bonds
      .map((bond, index) => {
        const start = nodes[index];
        const end = nodes[index + 1];
        const startInset = Math.max(12, start.text.length * 4.8 + 7);
        const endInset = Math.max(12, end.text.length * 4.8 + 7);
        const offset = bond === "=" ? 3.4 : bond === "≡" ? 5.4 : 0;
        if (!offset) return `<line x1="${start.x + startInset}" y1="${start.y}" x2="${end.x - endInset}" y2="${end.y}"/>`;
        const extra = bond === "≡" ? `<line x1="${start.x + startInset}" y1="${start.y}" x2="${end.x - endInset}" y2="${end.y}"/>` : "";
        return `<line x1="${start.x + startInset}" y1="${start.y - offset}" x2="${end.x - endInset}" y2="${end.y - offset}"/><line x1="${start.x + startInset}" y1="${start.y + offset}" x2="${end.x - endInset}" y2="${end.y + offset}"/>${extra}`;
      })
      .join("");
    const labels = nodes
      .map((node) => `<text x="${node.x}" y="${node.y + 5}" text-anchor="middle">${escapeHtml(node.text)}</text>`)
      .join("");
    return moleculeSvg("0 0 180 120", `<g class="molecule-bonds">${lines}</g><g class="molecule-labels">${labels}</g>`, label);
  }

  function moleculeCentral(center, atoms, label) {
    const centerPoint = { x: 90, y: 60 };
    const bondRadius = 45;
    const positionedAtoms = atoms.map((atom) => {
      const dx = atom.x - centerPoint.x;
      const dy = atom.y - centerPoint.y;
      const length = Math.hypot(dx, dy) || 1;
      return {
        ...atom,
        x: centerPoint.x + (dx / length) * bondRadius,
        y: centerPoint.y + (dy / length) * bondRadius,
      };
    });
    const lines = positionedAtoms
      .map((atom) => {
        const dx = atom.x - centerPoint.x;
        const dy = atom.y - centerPoint.y;
        const length = Math.hypot(dx, dy) || 1;
        const centerInset = Math.max(12, center.length * 4.8 + 7);
        const atomInset = Math.max(11, atom.text.length * 4.8 + 7);
        return `<line x1="${centerPoint.x + (dx / length) * centerInset}" y1="${centerPoint.y + (dy / length) * centerInset}" x2="${atom.x - (dx / length) * atomInset}" y2="${atom.y - (dy / length) * atomInset}"/>`;
      })
      .join("");
    const labels = positionedAtoms
      .map((atom) => `<text x="${atom.x}" y="${atom.y + 5}" text-anchor="middle">${escapeHtml(atom.text)}</text>`)
      .join("");
    return moleculeSvg(
      "0 0 180 120",
      `<g class="molecule-bonds">${lines}</g><g class="molecule-labels"><text class="molecule-center" x="${centerPoint.x}" y="${centerPoint.y + 5}" text-anchor="middle">${escapeHtml(center)}</text>${labels}</g>`,
      label,
    );
  }

  function moleculeTeos(label) {
    return moleculeSvg(
      "0 0 320 180",
      '<g class="molecule-bonds"><line x1="151" y1="82" x2="129" y2="61"/><line x1="112" y1="51" x2="96" y2="34"/><line x1="74" y1="28" x2="54" y2="28"/><line x1="169" y1="82" x2="191" y2="61"/><line x1="208" y1="51" x2="224" y2="34"/><line x1="246" y1="28" x2="266" y2="28"/><line x1="151" y1="98" x2="129" y2="119"/><line x1="112" y1="129" x2="96" y2="146"/><line x1="74" y1="152" x2="54" y2="152"/><line x1="169" y1="98" x2="191" y2="119"/><line x1="208" y1="129" x2="224" y2="146"/><line x1="246" y1="152" x2="266" y2="152"/></g><g class="molecule-labels"><text class="molecule-center" x="160" y="95" text-anchor="middle">Si</text><text x="120" y="60" text-anchor="middle">O</text><text x="85" y="31" text-anchor="middle">CH₂</text><text x="42" y="31" text-anchor="middle">CH₃</text><text x="200" y="60" text-anchor="middle">O</text><text x="235" y="31" text-anchor="middle">CH₂</text><text x="278" y="31" text-anchor="middle">CH₃</text><text x="120" y="130" text-anchor="middle">O</text><text x="85" y="155" text-anchor="middle">CH₂</text><text x="42" y="155" text-anchor="middle">CH₃</text><text x="200" y="130" text-anchor="middle">O</text><text x="235" y="155" text-anchor="middle">CH₂</text><text x="278" y="155" text-anchor="middle">CH₃</text></g>',
      label,
    );
  }

  function moleculeStructure(profile) {
    if (profile.kind.includes("混合气")) {
      return `<div class="molecule-empty"><span data-icon="columns"></span><span>混合气不显示单一结构式</span></div>`;
    }
    const structures = {
      argon: () => moleculeAtom("Ar", profile.name),
      helium: () => moleculeAtom("He", profile.name),
      hydrogen: () => moleculeLinear(["H", "H"], ["-"], profile.name),
      oxygen: () => moleculeLinear(["O", "O"], ["="], profile.name),
      co2: () => moleculeLinear(["O", "C", "O"], ["=", "="], profile.name),
      n2o: () => moleculeLinear(["N", "N", "O"], ["≡", "-"], profile.name),
      cl2: () => moleculeLinear(["Cl", "Cl"], ["-"], profile.name),
      nh3: () => moleculeCentral("N", [{ x: 90, y: 18, text: "H" }, { x: 142, y: 88, text: "H" }, { x: 38, y: 88, text: "H" }], profile.name),
      ch4: () => moleculeCentral("C", [{ x: 90, y: 18, text: "H" }, { x: 148, y: 60, text: "H" }, { x: 90, y: 102, text: "H" }, { x: 32, y: 60, text: "H" }], profile.name),
      ch2f2: () => moleculeCentral("C", [{ x: 90, y: 18, text: "F" }, { x: 148, y: 60, text: "H" }, { x: 90, y: 102, text: "F" }, { x: 32, y: 60, text: "H" }], profile.name),
      chf3: () => moleculeCentral("C", [{ x: 90, y: 18, text: "F" }, { x: 148, y: 60, text: "H" }, { x: 90, y: 102, text: "F" }, { x: 32, y: 60, text: "F" }], profile.name),
      cf4: () => moleculeCentral("C", [{ x: 90, y: 18, text: "F" }, { x: 148, y: 60, text: "F" }, { x: 90, y: 102, text: "F" }, { x: 32, y: 60, text: "F" }], profile.name),
      nf3: () => moleculeCentral("N", [{ x: 90, y: 18, text: "F" }, { x: 142, y: 88, text: "F" }, { x: 38, y: 88, text: "F" }], profile.name),
      geh4: () => moleculeCentral("Ge", [{ x: 90, y: 18, text: "H" }, { x: 148, y: 60, text: "H" }, { x: 90, y: 102, text: "H" }, { x: 32, y: 60, text: "H" }], profile.name),
      sif4: () => moleculeCentral("Si", [{ x: 90, y: 18, text: "F" }, { x: 148, y: 60, text: "F" }, { x: 90, y: 102, text: "F" }, { x: 32, y: 60, text: "F" }], profile.name),
      sicl4: () => moleculeCentral("Si", [{ x: 90, y: 18, text: "Cl" }, { x: 148, y: 60, text: "Cl" }, { x: 90, y: 102, text: "Cl" }, { x: 32, y: 60, text: "Cl" }], profile.name),
      sih4: () => moleculeCentral("Si", [{ x: 90, y: 18, text: "H" }, { x: 148, y: 60, text: "H" }, { x: 90, y: 102, text: "H" }, { x: 32, y: 60, text: "H" }], profile.name),
      bcl3: () => moleculeCentral("B", [{ x: 90, y: 18, text: "Cl" }, { x: 142, y: 88, text: "Cl" }, { x: 38, y: 88, text: "Cl" }], profile.name),
      sf6: () => moleculeCentral("S", [{ x: 90, y: 15, text: "F" }, { x: 145, y: 35, text: "F" }, { x: 145, y: 85, text: "F" }, { x: 90, y: 105, text: "F" }, { x: 35, y: 85, text: "F" }, { x: 35, y: 35, text: "F" }], profile.name),
      c2f6: () => moleculeLinear(["F₃C", "CF₃"], ["-"], profile.name),
      c3f8: () => moleculeLinear(["F₃C", "CF₂", "CF₃"], ["-", "-"], profile.name),
      c4f6: () => moleculeLinear(["F₂C", "CF", "CF", "CF₂"], ["=", "-", "="], profile.name),
      dcs: () => moleculeCentral("Si", [{ x: 90, y: 18, text: "Cl" }, { x: 148, y: 60, text: "H" }, { x: 90, y: 102, text: "Cl" }, { x: 32, y: 60, text: "H" }], profile.name),
      c4f8: () => moleculeSvg("0 0 180 120", '<g class="molecule-bonds"><polygon points="58,28 122,28 122,92 58,92"/></g><g class="molecule-labels"><text x="58" y="28" text-anchor="middle">CF₂</text><text x="122" y="28" text-anchor="middle">CF₂</text><text x="122" y="104" text-anchor="middle">CF₂</text><text x="58" y="104" text-anchor="middle">CF₂</text></g>', profile.name),
      teos: () => moleculeTeos(profile.name),
      lin: () => moleculeLinear(["N", "N"], ["≡"], profile.name),
    };
    const render = structures[profile.key];
    return render ? render() : `<div class="molecule-empty"><span data-icon="columns"></span><span>暂无适用的单一结构式</span></div>`;
  }

  function renderEncyclopediaArticle(entry) {
    const { profile } = entry;
    const room = roomDefinition(profile.room);
    return `
      <div class="knowledge-detail view-stack">
        <div class="knowledge-detail-toolbar">
          <button class="back-button" type="button" data-encyclopedia-back><span data-icon="arrowLeft"></span>返回气体目录</button>
          <span class="knowledge-room-badge ${escapeHtml(room.tone)}">${escapeHtml(room.label)}</span>
        </div>

        <section class="knowledge-hero">
          <div>
            <div class="knowledge-eyebrow">${escapeHtml(profile.kind)}</div>
            <h2>${chemicalFormulaHtml(profile.formula)}</h2>
            <div class="knowledge-hero-name">${escapeHtml(profile.name)}</div>
            <div class="knowledge-hero-english">${escapeHtml(profile.english)}</div>
          </div>
          <div class="knowledge-hero-side">
            <div class="knowledge-hero-label">现场存放位置</div>
            <div class="knowledge-hero-room">${escapeHtml(room.label)}</div>
            <div class="knowledge-hero-note">${escapeHtml(room.note)}</div>
          </div>
          ${renderRiskChips(profile.risks)}
          <div class="knowledge-appearance-line">
            <span>外观与气味</span>
            ${renderAppearanceChips(profile.appearanceTraits)}
          </div>
        </section>

        <div class="knowledge-detail-grid">
          <section class="knowledge-section overview">
            <div class="knowledge-section-label">物质概览</div>
            <p>${escapeHtml(profile.summary)}</p>
            <p class="knowledge-detail-copy">${escapeHtml(profile.summaryDetail || "")}</p>
            <dl class="knowledge-facts">
              <div><dt>外观与气味</dt><dd>${escapeHtml(profile.appearance || "请以供应商 SDS 为准。")}</dd></div>
              <div><dt>组成</dt><dd>${escapeHtml(profile.composition)}</dd></div>
              <div><dt>工艺用途</dt><dd>${escapeHtml(profile.use)}</dd></div>
              <div><dt>存放与使用关注</dt><dd>${escapeHtml(profile.storage)}</dd></div>
            </dl>
          </section>

          <aside class="knowledge-section molecule-panel">
            <div class="knowledge-section-label">结构式</div>
            <div class="molecule-stage">
              ${moleculeStructure(profile)}
            </div>
            ${profile.kind.includes("混合气") ? "" : '<div class="molecule-caption">键线/结构示意</div>'}
          </aside>
        </div>

        <section class="knowledge-section">
          <div class="knowledge-section-header">
            <div>
              <div class="knowledge-section-label">关联运行系统</div>
              <div class="knowledge-section-caption">当前读数来自已导入的特气每日用量表</div>
            </div>
            <div class="knowledge-section-count">${entry.systems.length} 个系统</div>
          </div>
          ${encyclopediaSystemList(entry)}
        </section>

        <section class="knowledge-section sources">
          <div class="knowledge-section-label">资料与复核</div>
          <p>物性与术语可由公开资料交叉核对；现场安全操作必须优先采用供应商 SDS 和公司受控文件。</p>
          ${encyclopediaSourceLinks(profile)}
        </section>
      </div>
    `;
  }

  function riskFilterDefinitions(entries) {
    const aggregateFilters = [
      {
        value: "oxidizing-family",
        label: "氧化性",
        tone: "oxidizer",
        matches: (risk) => risk.includes("氧化性"),
      },
      {
        value: "flammable-family",
        label: "可燃/自燃",
        tone: "flammable",
        matches: (risk) => ["易燃", "可燃性", "含可燃组分", "自燃倾向"].includes(risk),
      },
    ];
    const allRisks = unique(entries.flatMap((entry) => entry.profile.risks));
    const visibleAggregateFilters = aggregateFilters.filter((filter) => allRisks.some(filter.matches));
    const exactFilters = allRisks
      .filter((risk) => !aggregateFilters.some((filter) => filter.matches(risk)))
      .sort((a, b) => a.localeCompare(b, "zh-CN"))
      .map((risk) => ({ value: risk, label: risk, tone: encyclopediaRiskClass(risk) }));
    return [...visibleAggregateFilters, ...exactFilters];
  }

  function matchesEncyclopediaRisk(profile, filterValue) {
    if (filterValue === "all") return true;
    if (filterValue === "oxidizing-family") return profile.risks.some((risk) => risk.includes("氧化性"));
    if (filterValue === "flammable-family") {
      return profile.risks.some((risk) => ["易燃", "可燃性", "含可燃组分", "自燃倾向"].includes(risk));
    }
    return profile.risks.includes(filterValue);
  }

  function renderEncyclopedia() {
    const entries = encyclopediaEntries();
    const profileByKey = new Map(entries.map((entry) => [entry.profile.key, entry]));
    const selected = state.encyclopediaProfile ? profileByKey.get(state.encyclopediaProfile) : null;
    if (selected) {
      content.innerHTML = renderEncyclopediaArticle(selected);
      return;
    }

    const riskFilters = riskFilterDefinitions(entries);
    const roomKeys = Object.keys(ENCYCLOPEDIA.room);
    const roomCount = (roomKey) => entries.filter((entry) => entry.profile.room === roomKey).length;
    const filtered = entries.filter(({ profile }) => {
      const roomMatches = state.encyclopediaRoom === "all" || profile.room === state.encyclopediaRoom;
      const riskMatches = matchesEncyclopediaRisk(profile, state.encyclopediaRisk);
      const queryMatches = !state.query || encyclopediaSearchText(profile).includes(state.query);
      return roomMatches && riskMatches && queryMatches;
    });

    content.innerHTML = `
      <div class="knowledge-workspace">
        <aside class="knowledge-directory" aria-label="气体房目录">
          <div class="knowledge-directory-intro">
            <span data-icon="book"></span>
            <div>
              <div class="knowledge-directory-title">现场气体目录</div>
              <div class="knowledge-directory-copy">按巡检表的气体房位置组织</div>
            </div>
          </div>
          <button class="knowledge-room-item ${state.encyclopediaRoom === "all" ? "active" : ""}" type="button" data-encyclopedia-room="all">
            <span>全部气体</span><strong>${entries.length}</strong>
          </button>
          <div class="knowledge-directory-label">气体房</div>
          ${roomKeys
            .filter((roomKey) => roomCount(roomKey))
            .map((roomKey) => {
              const room = roomDefinition(roomKey);
              return `
                <button class="knowledge-room-item ${state.encyclopediaRoom === roomKey ? "active" : ""}" type="button" data-encyclopedia-room="${escapeHtml(roomKey)}">
                  <span><i class="room-dot ${escapeHtml(room.tone)}"></i>${escapeHtml(room.label)}</span><strong>${roomCount(roomKey)}</strong>
                </button>
              `;
            })
            .join("")}
          <div class="knowledge-directory-foot">“房间待核对”仅表示本次提供的巡检表未列出对应柜位，不代表该气体未受管理。</div>
        </aside>

        <div class="knowledge-main">
          <section class="knowledge-banner">
            <div>
              <div class="knowledge-eyebrow">Gas knowledge base</div>
              <h2>现场气体百科</h2>
              <p>将气体性质、风险标签与当前柜位读数放在同一处。点击条目查看关联系统与资料来源。</p>
            </div>
            <div class="knowledge-banner-facts">
              <div><strong>${entries.length}</strong><span>种气体/混合气</span></div>
              <div><strong>${entries.reduce((sum, entry) => sum + entry.systems.length, 0)}</strong><span>个关联系统</span></div>
            </div>
          </section>

          <div class="knowledge-filter-row">
            <div class="knowledge-filter-label">风险筛选</div>
            <div class="knowledge-filters">
              <button class="knowledge-filter ${state.encyclopediaRisk === "all" ? "active" : ""}" type="button" data-encyclopedia-risk="all">全部</button>
              ${riskFilters
                .map(
                  (filter) => `<button class="knowledge-filter ${state.encyclopediaRisk === filter.value ? "active" : ""} ${escapeHtml(filter.tone)}" type="button" data-encyclopedia-risk="${escapeHtml(filter.value)}">${escapeHtml(filter.label)}</button>`,
                )
                .join("")}
            </div>
          </div>

          <div class="knowledge-list-header">
            <div><strong>${state.encyclopediaRoom === "all" ? "全部气体" : escapeHtml(roomDefinition(state.encyclopediaRoom).label)}</strong><span>${filtered.length} 个条目</span></div>
            ${state.query ? `<span class="knowledge-search-note">搜索：${escapeHtml(state.query)}</span>` : ""}
          </div>
          <div class="knowledge-card-grid">
            ${filtered.map(encyclopediaProfileCard).join("") || '<div class="empty-state">没有匹配的气体条目</div>'}
          </div>
        </div>
      </div>
    `;
  }

  function scrollContentToTop() {
    content.scrollTop = 0;
  }

  function clearSearchFilter() {
    state.query = "";
    searchInput.value = "";
  }

  function render() {
    chartQueue = [];
    const [title, eyebrow] = titles[state.view];
    document.getElementById("viewTitle").textContent = title;
    document.getElementById("viewEyebrow").textContent = eyebrow;
    document.querySelectorAll(".nav-item").forEach((button) => {
      button.classList.toggle("active", button.dataset.view === state.view);
    });

    if (state.view === "overview") renderOverview();
    if (state.view === "usage") renderUsage();
    if (state.view === "cylinders") renderCylinders();
    if (state.view === "inventory") renderInventory();
    if (state.view === "encyclopedia") renderEncyclopedia();

    hydrateIcons();
    wireDynamicEvents();
    renderQueuedCharts();
  }

  function wireDynamicEvents() {
    document.querySelectorAll(".segment").forEach((button) => {
      button.addEventListener("click", () => {
        if (button.dataset.unit) {
          state.unit = button.dataset.unit;
          if (state.usageGasType !== "all" && !gasTypeOptions().some((item) => item.value === state.usageGasType)) {
            state.usageGasType = "all";
            clearSearchFilter();
          }
        }
        if (button.dataset.overviewUnit) state.overviewRankUnit = button.dataset.overviewUnit;
        if (button.dataset.grain) state.grain = button.dataset.grain;
        render();
      });
    });

    document.querySelectorAll("[data-overview-detail]").forEach((button) => {
      button.addEventListener("click", () => {
        const nextDetail = button.dataset.overviewDetail;
        state.overviewDetail = state.overviewDetail === nextDetail ? null : nextDetail;
        render();
      });
    });

    document.querySelectorAll("[data-overview-detail-close]").forEach((button) => {
      button.addEventListener("click", () => {
        state.overviewDetail = null;
        render();
      });
    });

    document.querySelectorAll("[data-encyclopedia-room]").forEach((button) => {
      button.addEventListener("click", () => {
        state.encyclopediaRoom = button.dataset.encyclopediaRoom || "all";
        state.encyclopediaProfile = null;
        render();
        scrollContentToTop();
      });
    });

    document.querySelectorAll("[data-encyclopedia-risk]").forEach((button) => {
      button.addEventListener("click", () => {
        state.encyclopediaRisk = button.dataset.encyclopediaRisk || "all";
        state.encyclopediaProfile = null;
        render();
        scrollContentToTop();
      });
    });

    document.querySelectorAll("[data-encyclopedia-profile]").forEach((button) => {
      button.addEventListener("click", () => {
        state.encyclopediaProfile = button.dataset.encyclopediaProfile || null;
        render();
        scrollContentToTop();
      });
    });

    document.querySelectorAll("[data-encyclopedia-back]").forEach((button) => {
      button.addEventListener("click", () => {
        state.encyclopediaProfile = null;
        render();
        scrollContentToTop();
      });
    });

    document.querySelectorAll("[data-encyclopedia-route]").forEach((button) => {
      button.addEventListener("click", () => {
        const gas = gasByNo.get(Number(button.dataset.encyclopediaGas));
        state.view = button.dataset.encyclopediaRoute;
        if (gas?.unit) state.unit = gas.unit;
        if (state.view === "usage") {
          state.grain = "day";
          state.usageGasType = gas ? gasTypeKey(gas.id) : "all";
          clearSearchFilter();
        } else {
          searchInput.value = gas?.id || "";
          state.query = (gas?.id || "").toLowerCase();
        }
        render();
        scrollContentToTop();
      });
    });

    const dateSelect = document.getElementById("dateSelect");
    if (dateSelect) {
      dateSelect.addEventListener("change", (event) => {
        state.date = event.target.value;
        render();
      });
    }

    const monthSelect = document.getElementById("monthSelect");
    if (monthSelect) {
      monthSelect.addEventListener("change", (event) => {
        state.month = event.target.value;
        render();
      });
    }

    const yearSelect = document.getElementById("yearSelect");
    if (yearSelect) {
      yearSelect.addEventListener("change", (event) => {
        state.year = event.target.value;
        render();
      });
    }

    const usageGasTypeSelect = document.getElementById("usageGasTypeSelect");
    if (usageGasTypeSelect) {
      usageGasTypeSelect.addEventListener("change", (event) => {
        state.usageGasType = event.target.value;
        clearSearchFilter();
        render();
      });
    }
  }

  function setImportState(message, isError = false) {
    const meta = document.getElementById("sourceMeta");
    if (!meta) return;
    meta.textContent = message;
    meta.title = message;
    meta.classList.toggle("is-error", isError);
  }

  function showFeedback(message, tone = "success") {
    let notice = document.getElementById("appFeedback");
    if (!notice) {
      notice = document.createElement("div");
      notice.id = "appFeedback";
      notice.className = "app-feedback";
      notice.setAttribute("role", "status");
      document.body.append(notice);
    }
    notice.textContent = message;
    notice.dataset.tone = tone;
    notice.classList.add("visible");
    if (feedbackTimer) window.clearTimeout(feedbackTimer);
    feedbackTimer = window.setTimeout(() => notice.classList.remove("visible"), 3600);
  }

  function isTargetWorkbook(file) {
    return file && !file.name.startsWith("~$") && TARGET_WORKBOOK_PATTERN.test(file.name);
  }

  function newestWorkbook(files) {
    return files
      .filter(isTargetWorkbook)
      .sort((a, b) => {
        const timeDiff = (b.lastModified || 0) - (a.lastModified || 0);
        if (timeDiff) return timeDiff;
        return b.name.localeCompare(a.name);
      })[0];
  }

  async function collectMatchingDirectoryFiles(directoryHandle) {
    const files = [];
    for await (const entry of directoryHandle.values()) {
      if (entry.kind !== "file") continue;
      if (entry.name.startsWith("~$") || !TARGET_WORKBOOK_PATTERN.test(entry.name)) continue;
      const file = await entry.getFile();
      files.push(file);
    }
    return files;
  }

  function folderNameFromFiles(files) {
    const firstPath = files.find((file) => file.webkitRelativePath)?.webkitRelativePath || "";
    return firstPath.split("/")[0] || "已选择文件";
  }

  function isTauriRuntime() {
    return Boolean(window.__TAURI__?.core?.invoke);
  }

  async function invokeTauri(command, args = {}) {
    return window.__TAURI__.core.invoke(command, args);
  }

  function bytesToFile(payload, name) {
    let bytes = payload;
    if (payload instanceof ArrayBuffer) {
      bytes = new Uint8Array(payload);
    } else if (Array.isArray(payload)) {
      bytes = new Uint8Array(payload);
    } else if (payload?.data && Array.isArray(payload.data)) {
      bytes = new Uint8Array(payload.data);
    }
    if (!(bytes instanceof Uint8Array)) {
      throw new Error("Tauri 返回的 Excel 数据格式无法识别");
    }
    return new File([bytes], name || "特气每日用量记录表2026年最新版.xlsx", {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      lastModified: Date.now(),
    });
  }

  async function getTauriStatus() {
    if (!isTauriRuntime()) return null;
    try {
      return await invokeTauri("get_app_status");
    } catch (error) {
      console.error(error);
      return null;
    }
  }

  async function chooseTauriSourceDirectory() {
    if (!isTauriRuntime()) return false;
    const dialog = window.__TAURI__.dialog;
    if (!dialog?.open) {
      throw new Error("Tauri 目录选择插件未加载");
    }
    const selected = await dialog.open({
      directory: true,
      multiple: false,
      title: "选择钉钉下载目录",
    });
    if (!selected) return true;
    const directoryPath = Array.isArray(selected) ? selected[0] : selected;
    folderButton.disabled = true;
    setImportState(`正在确认目录：${directoryPath}`);
    try {
      const status = await invokeTauri("set_source_directory", { path: directoryPath });
      backendSourceDirectory = status.sourceDirectory || directoryPath;
      downloadDirectoryHandle = null;
      folderSnapshotFiles = [];
      const latest = status.latestWorkbook;
      setImportState(
        latest
          ? `目录：${backendSourceDirectory} / 最新 ${latest.name}`
          : `目录：${backendSourceDirectory} / 未找到特气表格`,
        !latest,
      );
      showFeedback(
        latest ? `来源目录已确认，最新表格：${latest.name}` : "来源目录已确认，但未找到目标特气表格",
        latest ? "success" : "warning",
      );
    } finally {
      folderButton.disabled = false;
    }
    return true;
  }

  async function latestWorkbookFromTauri() {
    if (!isTauriRuntime()) return null;
    const status = await getTauriStatus();
    const latest = status?.latestWorkbook;
    if (!latest) return null;
    const payload = await invokeTauri("read_latest_workbook");
    return bytesToFile(payload, latest.name);
  }

  async function persistDataToTauri(data) {
    if (!isTauriRuntime()) return { ok: false, skipped: true, reason: "not running in Tauri" };
    try {
      await invokeTauri("save_parsed_data", { data });
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error.message || String(error) };
    }
  }

  async function loadSavedDataFromTauri() {
    if (!isTauriRuntime()) return false;
    try {
      const saved = await invokeTauri("load_saved_data");
      if (!saved) return false;
      if (saved.algorithmVersion !== DATA_ALGORITHM_VERSION) {
        setImportState("本地缓存使用旧算法，请重新导入或一键更新", true);
        return false;
      }
      DATA = saved;
      window.GAS_REPORT_DATA = saved;
      updateDerivedState();
      setImportState(`已加载本地数据：${saved.sourceWorkbook || "GasReport"}`);
      return true;
    } catch (error) {
      console.error(error);
      setImportState(`加载本地数据失败：${error.message || String(error)}`, true);
      return false;
    }
  }

  async function chooseDownloadDirectory() {
    try {
      if (window.location.protocol === "file:") {
        window.location.assign("http://127.0.0.1:8765/?choose-source=1");
        return;
      }
      if (await chooseTauriSourceDirectory()) {
        return;
      }
      if (window.showDirectoryPicker) {
        downloadDirectoryHandle = await window.showDirectoryPicker({ mode: "read" });
        folderSnapshotFiles = [];
        const files = await collectMatchingDirectoryFiles(downloadDirectoryHandle);
        const latest = newestWorkbook(files);
        setImportState(
          latest
            ? `目录：${downloadDirectoryHandle.name} / 最新 ${latest.name}`
            : `目录：${downloadDirectoryHandle.name} / 未找到特气表格`,
          !latest,
        );
        return;
      }
      const backendStatus = await getLocalBackendStatus();
      if (backendStatus?.ok) {
        await chooseBackendSourceDirectory(backendStatus);
        return;
      }
      setImportState("当前浏览器无法安全读取文件夹，请直接导入最新 Excel 文件", false);
      excelInput.click();
    } catch (error) {
      if (error?.name === "AbortError") return;
      console.error(error);
      setImportState(`选择目录失败：${error.message || "无法读取目录"}`, true);
    }
  }

  async function getLocalBackendStatus() {
    if (!["http:", "https:"].includes(window.location.protocol)) return null;
    try {
      const response = await fetch("/api/status");
      return await response.json();
    } catch (_) {
      return null;
    }
  }

  async function hydrateLocalBackendSource() {
    const status = await getLocalBackendStatus();
    if (!status?.ok || !status.sourceDirectory) return;
    backendSourceDirectory = status.sourceDirectory;
    const latest = status.latestWorkbook;
    setImportState(
      latest
        ? `目录：${backendSourceDirectory} / 最新 ${latest.name}`
        : `目录：${backendSourceDirectory} / 未找到特气表格`,
      !latest,
    );
  }

  async function chooseBackendSourceDirectory(status) {
    sourceDirectoryInput.value = status?.sourceDirectory || backendSourceDirectory || "";
    sourceDialog.hidden = false;
    window.setTimeout(() => {
      sourceDirectoryInput.focus();
      sourceDirectoryInput.select();
    }, 0);
  }

  function closeSourceDirectoryDialog() {
    sourceDialog.hidden = true;
  }

  async function confirmBackendSourceDirectory() {
    const directoryPath = sourceDirectoryInput.value.trim();
    if (!directoryPath) return;
    try {
      folderButton.disabled = true;
      setImportState(`正在确认目录：${directoryPath}`);
      const response = await fetch("/api/source-directory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: directoryPath }),
      });
      const payload = await response.json();
      if (!response.ok || !payload.ok) {
        throw new Error(payload.error || `HTTP ${response.status}`);
      }
      backendSourceDirectory = payload.sourceDirectory || backendSourceDirectory || "已选择目录";
      downloadDirectoryHandle = null;
      folderSnapshotFiles = [];
      const latest = payload.latestWorkbook;
      setImportState(
        latest
          ? `目录：${backendSourceDirectory} / 最新 ${latest.name}`
          : `目录：${backendSourceDirectory} / 未找到特气表格`,
        !latest,
      );
      showFeedback(
        latest ? `来源目录已确认，最新表格：${latest.name}` : "来源目录已确认，但未找到目标特气表格",
        latest ? "success" : "warning",
      );
      closeSourceDirectoryDialog();
    } catch (error) {
      console.error(error);
      setImportState(`选择目录失败：${error.message || "无法确认目录"}`, true);
    } finally {
      folderButton.disabled = false;
    }
  }

  async function latestWorkbookFromBackend() {
    if (!["http:", "https:"].includes(window.location.protocol)) return null;
    try {
      const response = await fetch("/api/latest-workbook");
      if (!response.ok) return null;
      const blob = await response.blob();
      const name = response.headers.get("X-File-Name") || "特气每日用量记录表2026年最新版.xlsx";
      return new File([blob], name, {
        type: blob.type || "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        lastModified: Date.now(),
      });
    } catch (_) {
      return null;
    }
  }

  async function updateFromDownloadDirectory() {
    try {
      if (window.location.protocol === "file:") {
        window.location.assign("http://127.0.0.1:8765/?refresh-source=1");
        return;
      }
      refreshButton.disabled = true;
      const tauriFile = await latestWorkbookFromTauri();
      if (tauriFile) {
        setImportState(`正在读取目录最新表格：${tauriFile.name}`);
        await handleExcelFile(tauriFile);
        return;
      }
      let files = [];
      let sourceLabel = "";
      if (downloadDirectoryHandle) {
        files = await collectMatchingDirectoryFiles(downloadDirectoryHandle);
        sourceLabel = downloadDirectoryHandle.name;
      } else if (folderSnapshotFiles.length) {
        files = folderSnapshotFiles;
        sourceLabel = folderNameFromFiles(files);
      }

      if (files.length) {
        const latest = newestWorkbook(files);
        if (!latest) {
          setImportState(`未找到：特气每日用量记录表2026年最新版.xlsx（${sourceLabel}）`, true);
          return;
        }
        setImportState(`正在读取最新表格：${latest.name}`);
        await handleExcelFile(latest);
        return;
      }

      const backendFile = await latestWorkbookFromBackend();
      if (backendFile) {
        setImportState(`正在读取目录最新表格：${backendFile.name}`);
        await handleExcelFile(backendFile);
        return;
      }
      setImportState("请先选择来源目录或导入 Excel 文件", true);
    } catch (error) {
      console.error(error);
      setImportState(`一键更新失败：${error.message || "无法读取目录"}`, true);
    } finally {
      refreshButton.disabled = false;
    }
  }

  async function persistDataToLocalBackend(data) {
    const nativeResult = await persistDataToTauri(data);
    if (nativeResult.ok) return nativeResult;
    if (isTauriRuntime()) return nativeResult;

    if (!["http:", "https:"].includes(window.location.protocol)) {
      return { ok: false, skipped: true, reason: "not served from local backend" };
    }
    try {
      const response = await fetch("/api/save-data", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ data }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload.ok) {
        return { ok: false, error: payload.error || `HTTP ${response.status}` };
      }
      return { ok: true, payload };
    } catch (error) {
      return { ok: false, error: error.message || "local backend unavailable" };
    }
  }

  async function handleExcelFile(file) {
    if (!file) return;
    if (!window.XLSX) {
      setImportState("Excel 解析库未加载", true);
      return;
    }
    if (file.size > MAX_WORKBOOK_SIZE) {
      setImportState("Excel 文件超过 50 MB，请精简后重新导入", true);
      showFeedback("导入失败：文件超过 50 MB", "error");
      return;
    }
    const previousData = DATA;
    try {
      importButton.disabled = true;
      folderButton.disabled = true;
      refreshButton.disabled = true;
      setImportState(`正在导入：${file.name}`);
      const buffer = await file.arrayBuffer();
      const workbook = XLSX.read(buffer, { type: "array", cellDates: true });
      const nextData = buildDataFromWorkbook(workbook, file.name);
      DATA = nextData;
      window.GAS_REPORT_DATA = nextData;
      state.view = "overview";
      state.grain = "day";
      state.date = nextData.overview.latestDailyDate || nextData.overview.latestReadingDate || nextData.readingDateRange?.dailyEnd;
      state.month = nextData.months[nextData.months.length - 1];
      state.year = nextData.years[nextData.years.length - 1];
      state.usageGasType = "all";
      clearSearchFilter();
      state.unit = nextData.units.includes("psi") ? "psi" : nextData.units[0];
      state.overviewRankUnit = nextData.units.includes(state.overviewRankUnit)
        ? state.overviewRankUnit
        : nextData.units.includes("psi")
          ? "psi"
          : nextData.units[0];
      updateDerivedState();
      render();
      const persisted = await persistDataToLocalBackend(nextData);
      if (persisted.ok) {
        setImportState(`已固定：${file.name}`);
      } else {
        setImportState(`已导入但未固定：${file.name}`, true);
      }
    } catch (error) {
      console.error(error);
      DATA = previousData;
      window.GAS_REPORT_DATA = previousData;
      updateDerivedState();
      render();
      setImportState(`导入失败：${error.message || "无法解析文件"}`, true);
    } finally {
      importButton.disabled = false;
      folderButton.disabled = false;
      excelInput.value = "";
      refreshButton.disabled = false;
    }
  }

  function init() {
    updateDerivedState();
    if (!isTauriRuntime()) hydrateLocalBackendSource();
    loadSavedDataFromTauri().then((loaded) => {
      if (loaded) render();
      else {
        getTauriStatus().then((status) => {
          if (!status?.sourceDirectory) return;
          const latest = status.latestWorkbook;
          setImportState(
            latest
              ? `目录：${status.sourceDirectory} / 最新 ${latest.name}`
              : `目录：${status.sourceDirectory} / 未找到特气表格`,
            !latest,
          );
        });
      }
    });

    document.querySelectorAll(".nav-item").forEach((button) => {
      button.addEventListener("click", () => {
        const nextView = button.dataset.view;
        if (nextView !== state.view) clearSearchFilter();
        state.view = nextView;
        if (state.view === "usage" && state.unit === "all") {
          state.unit = DATA.units.includes("psi") ? "psi" : DATA.units[0];
        }
        if (state.view === "cylinders") {
          state.unit = "all";
        }
        render();
        scrollContentToTop();
      });
    });

    searchInput.addEventListener("input", (event) => {
      state.query = event.target.value.trim().toLowerCase();
      render();
    });

    refreshButton.addEventListener("click", () => {
      updateFromDownloadDirectory();
    });

    importButton.addEventListener("click", () => {
      excelInput.click();
    });

    folderButton.addEventListener("click", () => {
      chooseDownloadDirectory();
    });

    excelInput.addEventListener("change", (event) => {
      handleExcelFile(event.target.files?.[0]);
    });

    sourceDialogCancel.addEventListener("click", closeSourceDirectoryDialog);
    sourceDialogConfirm.addEventListener("click", confirmBackendSourceDirectory);
    sourceDirectoryInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") confirmBackendSourceDirectory();
      if (event.key === "Escape") closeSourceDirectoryDialog();
    });

    // Tauri: 拦截 target="_blank" 链接，使用 shell.open 在系统浏览器中打开
    if (isTauriRuntime()) {
      document.addEventListener("click", (event) => {
        const link = event.target.closest('a[target="_blank"]');
        if (link && link.href) {
          event.preventDefault();
          window.__TAURI__.shell.open(link.href);
        }
      });
    }

    hydrateIcons();
    render();

    const locationUrl = new URL(window.location.href);
    const shouldChooseSource = locationUrl.searchParams.get("choose-source") === "1";
    const shouldRefreshSource = locationUrl.searchParams.get("refresh-source") === "1";
    if (shouldChooseSource || shouldRefreshSource) {
      locationUrl.searchParams.delete("choose-source");
      locationUrl.searchParams.delete("refresh-source");
      window.history.replaceState({}, "", locationUrl.toString());
      window.setTimeout(() => (shouldChooseSource ? chooseDownloadDirectory() : updateFromDownloadDirectory()), 120);
    }
  }

  init();
})();

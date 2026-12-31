(function () {
  const DATA_ALGORITHM_VERSION = window.GasDataContract.VERSION;
  const {localDateIso, unique, text, rounded, normalizedId, daysBetween, readingStatus, expiryStatus, buildDataFromWorkbook,
    inferredCylinderChange, recordedCylinderChange, adaptiveReadingTolerance, recordConsumption, confirmedTotal} = window.GasReportParser;
  const years = window.GasYearLedger;
  const recalculateLedger = years.recalculate;
  let DATA = createEmptyData();
  let currentBook = DATA;
  const viewingArchive = () => DATA !== currentBook && Boolean(currentBook.readingDateRange.end);
  const ENCYCLOPEDIA = window.GAS_ENCYCLOPEDIA || { room: {}, profiles: [] };

  let chartQueue = [];
  let activeCharts = [];
  let downloadDirectoryHandle = null;
  let folderSnapshotFiles = [];
  let backendSourceDirectory = "";
  let feedbackTimer = null;
  const dataStore = window.GasDataStore.createClient();
  let dataRevision = null;
  let dataGeneration = 0;
  let dataBusy = false;
  let initialization = Promise.resolve();

  const TARGET_WORKBOOK_PATTERN = /^特气每日用量记录表(20\d{2})年最新版(?:\s*\(\d+\))?\.(xlsx|xlsm|xls)$/i;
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
  // Keep deployment-specific rules in the application, outside the reusable parser.
  window.GasReportParser.configureMonitoring(GAS_MONITORING_RULES);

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
      sourceIssues: [],
      calculationInputs: [],
      calculationOverrides: {},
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
    if (sourceMeta) {
      sourceMeta.textContent = DATA.gases.length ? (viewingArchive() ? "历史归档" : "本地账本") : "未导入";
      sourceMeta.title = DATA.sourceWorkbook;
    }
    if (latestReadingDate) latestReadingDate.textContent = DATA.overview.latestReadingDate || "--";
  }

  function activateData(next, {latest = false, historical = false} = {}) {
    window.GasDataContract.validate(next);
    // Validate and prepare before replacing any of the live application state.
    const days = unique(next.daily.map(row => row.date)).sort();
    const byNo = new Map(next.gases.map(gas => [gas.no, gas]));
    if (!historical) currentBook = next; // A read-only archive never becomes the save target.
    DATA = next;
    window.GAS_REPORT_DATA = next;
    dayOptions = days; gasByNo = byNo;
    dataGeneration += 1;
    if (latest) {
      state.overviewDetail = null;
      state.view = "overview"; state.grain = "day"; state.usageGasType = "all";
      state.date = next.overview.latestDailyDate;
      state.month = next.months.at(-1); state.year = next.years.at(-1);
      clearSearchFilter();
      state.unit = next.units.includes("psi") ? "psi" : next.units[0];
    }
    updateDerivedState();
  }

  function setDataControlsBusy(busy) {
    for (const control of [importButton, folderButton, refreshButton, document.getElementById("bookYear")]) control.disabled = busy;
  }

  async function beginDataOperation() {
    await initialization;
    if (dataBusy) { showFeedback("数据正在处理，请稍候", "warning"); return false; }
    dataBusy = true; dataGeneration += 1;
    setDataControlsBusy(true);
    return true;
  }

  function endDataOperation() {
    dataBusy = false;
    setDataControlsBusy(false);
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
    const resolvedDigits = digits;
    return new Intl.NumberFormat("zh-CN", {
      maximumFractionDigits: resolvedDigits,
      minimumFractionDigits: 0,
    }).format(number);
  }

  function formatValue(value, unit, digits = 3) {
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
      const values = series.map((item) => item.value);
      const confirmedValues = values.filter(value => value !== null);
      const average = confirmedValues.length ? confirmedValues.reduce((sum, value) => sum + value, 0) / confirmedValues.length : 0;
      const chart = echarts.init(element, null, { renderer: "canvas" });
      chart.setOption({
        animationDuration: 260,
        grid: { left: 46, right: 38, top: 28, bottom: 32 },
        tooltip: {
          trigger: "axis",
          confine: true,
          formatter: (params) => {
            const item = series[params[0]?.dataIndex];
            return item ? `${escapeHtml(item.label)}<br>${escapeHtml(item.detail || formatValue(item.value, unit))}` : "";
          },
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
            smooth: false,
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
              data: series.every(point=>point.comparable) ? [{ yAxis: average }] : [],
            },
          },
        ],
      });
      activeCharts.push(chart);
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

  function consumptionDescription(row) {
    if (row.calculationSource==="activation-baseline") return row.reading===0 ? "初始零值" : "启用基准";
    if (row.calculationSource==="initial-baseline-missing") return "首读建基准";
    if (row.consumption === null && row.signedBalance < 0) return `负差 ${formatValue(row.signedBalance,row.unit)} · 待核对`;
    if (row.relatedFillDate) return `待核对 ${row.relatedFillDate} 充装`;
    if (row.consumption === null) return row.quality === "missing" ? "读数缺失，耗减未确认" : "待核对，未计入确认耗减";
    const period = row.isInterval ? `${row.periodStart} 23:00 至 ${row.periodEnd} 23:00 跨日确认` : "确认耗减";
    const pending = row.pendingDepletion > 0 ? ` / 待结转 ${formatValue(row.pendingDepletion, row.unit)}` : "";
    const residual = row.consumptionBasis === "inventory-depletion"
      ? row.removedResidual === null ? " / 未扣退瓶余量" : ` / 退瓶余量 ${formatValue(row.removedResidual, row.unit)} / 扣除后 ${formatValue(row.processConsumption, row.unit)}`
      : "";
    return `${period} ${formatValue(row.consumption, row.unit)}${pending}${residual}`;
  }

  function crossesConsumptionMonth(row) {
    // A one-day interval ending on the first belongs to that reporting day.
    if (!row.isInterval || !row.periodStart || !row.periodEnd || !row.consumption) return false;
    const firstDay = new Date(`${row.periodStart}T00:00:00Z`);
    firstDay.setUTCDate(firstDay.getUTCDate() + 1);
    return firstDay.toISOString().slice(0, 7) !== row.periodEnd.slice(0, 7);
  }

  function crossMonthSummary(rows) {
    const cross = rows.filter(crossesConsumptionMonth);
    if (!cross.length) return "";
    const totals = new Map();
    cross.forEach(row => totals.set(row.unit, (totals.get(row.unit) || 0) + row.consumption));
    return `含跨月确认 ${Array.from(totals, ([unit, total]) => formatValue(total, unit)).join("、")}，实际月份未分摊`;
  }

  function updateCalibrationPreview() {
    const no = Number(document.getElementById("ledgerDialog").dataset.key.split("|")[0]);
    const day = document.getElementById("ledgerCalibrationDate").value;
    const row = DATA.daily.find(item => item.no === no && item.date === day);
    document.getElementById("ledgerCalibrationPreview").textContent = row
      ? `新基准：${day} 23:00，${formatValue(row.reading, row.unit, 6)}。从该日开始重算。` : "请选择有效日期。";
  }

  // Keep the daily record unknown even after a later interval covers its date.
  // Only search inside the selected reporting period.
  function settlement(rows) {
    const byNo = new Map(), pending = [], covered = [];
    for (const row of rows) {
      if (!byNo.has(row.no)) byNo.set(row.no,[]);
      byNo.get(row.no).push(row);
    }
    for (const series of byNo.values()) {
      let start = null;
      for (let i=series.length-1; i>=0; i--) {
        const row = series[i];
        if (row.isInterval && row.consumption > 0) start = row.periodStart;
        if (row.consumption === null) (start && row.date>start ? covered : pending).push(row);
      }
    }
    return {pending,covered};
  }

  function averageAvailable(rows) {
    return rows.length > 0 && !rows.some(row=>row.consumption===null || row.isInterval ||
      row.calculationSource==="activation-baseline" || daysBetween(row.date,row.previousDate)!==1);
  }

  function reviewGroups(rows) {
    const {pending,covered} = settlement(rows);
    if (!pending.length && !covered.length) return "";
    const labels = {"baseline-review":"基线","operation-review":"换瓶","negative-balance":"负差",
      "spike-pending":"突跳","zero-quarantined":"归零","missing-or-invalid-reading":"缺读数",
      "initial-baseline-missing":"首读","liquid-inventory-balance":"充装","fill-followup":"充装关联",
      "rejected-inference":"推断已排除"};
    const groups = [];
    for (const row of pending) {
      const last = groups.at(-1);
      if (last && last.no===row.no && last.source===row.calculationSource && last.previous===row.date) {
        last.start = row.date; last.previous = row.previousDate; last.count++;
      } else groups.push({no:row.no, start:row.date, previous:row.previousDate, end:row.date, row, count:1, source:row.calculationSource});
    }
    return `<details class="panel pending-groups">
      <summary>待核区间 <b>${groups.length}</b><span>未结 ${pending.length} · 已跨日结算 ${covered.length}</span></summary>
      <div>${groups.sort((a,b)=>b.end.localeCompare(a.end)).map(({row,start,end,count,source})=>
        `<button type="button" data-jump-day="${end}" data-jump-no="${row.no}">
           <span class="badge warning">${labels[source] || "待核"}</span><strong>${gasLabelHtml(row.id)}</strong>
           <time>${start.slice(5)}${start===end ? "" : " – "+end.slice(5)}</time><span>${count} 天 ›</span></button>`).join("")}</div>
      </details>`;
  }

  function compactSummary(rows) {
    const {pending,covered} = settlement(rows);
    const residual = rows.some(row=>row.consumptionBasis==="inventory-depletion" && row.removedResidual===null);
    const cross = rows.some(crossesConsumptionMonth);
    return [pending.length ? `${pending.length} 未结` : "", covered.length ? `${covered.length} 区间` : "",
      cross ? "含跨月" : "", residual ? "余量未扣" : ""].filter(Boolean).join(" · ") || "按确认日";
  }

  function ledgerSummary(rows) {
    const {pending,covered} = settlement(rows);
    const interval = rows.filter(row => row.isInterval).length;
    const residual = rows.some(row => row.consumptionBasis === "inventory-depletion" && row.removedResidual === null);
    const inferred = rows.filter(row=>row.calcMode==="inferred-cylinder-change").length;
    return [pending.length ? `${pending.length} 未结` : "", covered.length ? `${covered.length} 已跨日结算` : "",
      interval ? `${interval} 跨日` : "", crossMonthSummary(rows), inferred ? `${inferred} 推断` : "",
      residual ? "余量未扣" : ""].filter(Boolean).join(" · ") || "按确认日";
  }

  function trendPoint(rows, label) {
    const value = confirmedTotal(rows);
    return {label, value, comparable:averageAvailable(rows) && !rows.some(row=>row.calcMode==="inferred-cylinder-change"), detail: `${value === null ? "耗减未确认" : `确认耗减 ${formatValue(value, state.unit)}`} / ${ledgerSummary(rows)}`};
  }

  function reviewButton(key) {
    const [no, day] = key.split("|");
    if (viewingArchive() || gasByNo.get(Number(no))?.measurementMode !== "depleting-inventory") return "";
    const row = DATA.daily.find(item=>item.no===Number(no) && item.date===day);
    if (row?.calculationSource==="negative-balance" && row.calcMode!=="inferred-cylinder-change") return "";
    if (row?.unresolvedChangeDates?.some(date=>!dayOptions.includes(date))) return "";
    return `<button type="button" class="icon-button ledger-review" data-review-record="${escapeHtml(key)}" title="核对读数或退瓶余量" aria-label="核对读数或退瓶余量"><span data-icon="settings"></span></button>`;
  }

  function openLedgerReview(key) {
    if (dataBusy) { showFeedback("数据正在处理，请稍候", "warning"); return; }
    if (viewingArchive() || !key) return;
    const [no, day] = key.split("|");
    const row = DATA.daily.find(item => item.no === Number(no) && item.date === day);
    if (!row) return;
    const recordDay = row.manualChangeRecordDate || row.unresolvedChangeDates?.[0] || day;
    const input = DATA.calculationInputs.find(item => item.gas.no === row.no);
    const oldDecision = DATA.calculationOverrides?.[overrideKeyFor(row.id, recordDay)];
    const operationReview = Boolean(input?.changes[recordDay] && (row.unresolvedChangeDates?.length || row.manualChangeRecordDate || ["confirm-change", "reject-change"].includes(oldDecision?.action)));
    if (row.reading === null && !operationReview) return;
    const dialog = document.getElementById("ledgerDialog");
    dialog.dataset.key = `${no}|${recordDay}`;
    dialog.dataset.generation = String(dataGeneration);
    document.getElementById("ledgerSubject").textContent = `${gasLabel(row.id)} · ${day} 23:00`;
    document.getElementById("ledgerFacts").textContent = `原始读数 ${formatValue(row.rawReading, row.unit, 6)} / 计算基准 ${formatValue(row.calculationBaseline, row.unit, 6)} / ${consumptionDescription(row)}${row.baselineAdjustment !== null ? ` / 基准调整 ${formatValue(row.baselineAdjustment, row.unit, 6)}（不计作消耗）` : ""}`;
    const options = operationReview
      ? [{value: "confirm-change", label: "确认换瓶"}, {value: "reject-change", label: "排除错误登记"}]
      : row.change && row.consumptionBasis === "inventory-depletion"
      ? [...(row.consumption!==null ? [{value:"residual",label:"补录退瓶余量"}] : []),
          ...(row.calcMode==="inferred-cylinder-change" ? [{value:"reject-inference",label:"排除推断换瓶"}] : [])]
      : [{value: "accept-reading", label: "确认读数"}, ...(row.reading > 0 ? [{value: "baseline-reset", label: "校准基准"}] : [])];
    if (!options.length && !oldDecision) return;
    if (oldDecision) options.push({value: "remove", label: "撤销本条核对"});
    const select = document.getElementById("ledgerAction");
    select.innerHTML = options.map(item => `<option value="${item.value}">${item.label}</option>`).join("");
    const residual = document.getElementById("ledgerResidual");
    residual.value = row.removedResidual ?? oldDecision?.removedResidual ?? "";
    residual.max = String(row.consumption ?? 0);
    document.getElementById("ledgerResidualLabel").textContent = `实际退瓶余量（${row.unit}）`;
    document.getElementById("ledgerChangeQuantity").value = oldDecision?.quantity ?? input?.changes[recordDay] ?? 1;
    const dateSelect = document.getElementById("ledgerChangeDate");
    dateSelect.innerHTML = input.samples.slice(1).map(sample => `<option value="${sample.date}">${sample.date}</option>`).join("");
    dateSelect.value = oldDecision?.eventDate || day;
    document.getElementById("ledgerChangeRecord").textContent = operationReview ? `源表记录日期：${recordDay}` : "";
    document.getElementById("ledgerError").textContent = "";
    const calibrationDate = document.getElementById("ledgerCalibrationDate");
    calibrationDate.innerHTML = DATA.daily.filter(item => item.no === row.no && item.date <= day && item.reading > 0 && !item.change)
      .map(item => `<option value="${item.date}">${item.date}</option>`).join("");
    calibrationDate.value = day;
    updateCalibrationPreview();
    updateLedgerReviewFields();
    dialog.showModal();
  }

  function updateLedgerReviewFields() {
    const action = document.getElementById("ledgerAction").value;
    const residualVisible = ["residual", "confirm-change"].includes(action);
    document.getElementById("ledgerResidualField").hidden = !residualVisible;
    document.getElementById("ledgerResidual").disabled = !residualVisible;
    document.getElementById("ledgerResidual").required = action === "residual";
    if (action === "confirm-change") document.getElementById("ledgerResidual").removeAttribute("max");
    document.getElementById("ledgerChangeFields").hidden = action !== "confirm-change";
    document.getElementById("ledgerCalibrationField").hidden = action !== "baseline-reset";
    document.getElementById("ledgerConsequence").textContent = action === "reject-inference" ? "隔离本次上升，保留原基准。" : action === "baseline-reset"
      ? "从校准日重算，差额不计耗减。"
      : action === "residual" ? "另列扣除余量后的用量。"
      : action === "confirm-change" ? "按确认日结算。余量留空时不扣除。"
      : action === "reject-change" ? "忽略该笔操作，保留有效读数。"
      : action === "remove" ? "撤销后按原始数据重算。" : "解除读数隔离，保留原基准。";
  }

  async function saveLedgerReview(event) {
    event.preventDefault();
    const dialog = document.getElementById("ledgerDialog"), button = document.getElementById("ledgerSave");
    const [no, openedDay] = dialog.dataset.key.split("|");
    const action = document.getElementById("ledgerAction").value;
    const day = action === "baseline-reset" ? document.getElementById("ledgerCalibrationDate").value : openedDay;
    const row = DATA.daily.find(item => item.no === Number(no) && item.date === day);
    if (!row || button.disabled) return;
    if (action === "baseline-reset" && (day > openedDay || !(row.reading > 0) || row.change)) {
      document.getElementById("ledgerError").textContent = "请选择有效的校准日期，该日须有正读数且无换瓶。"; return;
    }
    if (dialog.dataset.generation !== String(dataGeneration)) {
      document.getElementById("ledgerError").textContent = "数据已更新，请关闭后重新打开此项核对。"; return;
    }
    if (!await beginDataOperation()) return;
    const overrides = {...DATA.calculationOverrides}, key = overrideKeyFor(row.id, day);
    try {
      if (action === "baseline-reset" && day !== openedDay && overrides[key]) throw new Error("所选校准日期已有核对记录，请先打开该日核对或撤销原记录。");
      if (action === "remove") delete overrides[key];
      else {
        const residualText = document.getElementById("ledgerResidual").value.trim();
        const residual = Number(residualText);
        if (action === "residual" && (!residualText || !Number.isFinite(residual) || residual < 0 || residual > row.consumption)) throw new Error("退瓶余量须介于 0 与本次库存耗减之间");
        const decision = {action, rawReading: row.rawReading, removedResidual: ["residual", "confirm-change"].includes(action) && residualText ? residual : undefined, confirmedAt: new Date().toISOString()};
        const input = DATA.calculationInputs.find(item => item.gas.no === row.no);
        if (action === "confirm-change") {
          decision.quantity = Number(document.getElementById("ledgerChangeQuantity").value);
          decision.eventDate = document.getElementById("ledgerChangeDate").value;
          if (!Number.isSafeInteger(decision.quantity) || decision.quantity <= 0 || !input.samples.slice(1).some(sample => sample.date === decision.eventDate)) throw new Error("请填写有效的换瓶数量和日期");
          if (residualText && (!Number.isFinite(residual) || residual < 0)) throw new Error("实际退瓶余量须为非负数，未知时请留空");
          if (Object.entries(overrides).some(([otherKey, value]) => otherKey !== key && normalizedId(otherKey.split("|")[0]) === normalizedId(row.id) && value.action === "confirm-change" && value.eventDate === decision.eventDate)) throw new Error("该日期已有换瓶核对，请先核对或撤销原记录");
        }
        decision.context = years.contextFor(DATA, input, day, decision, overrides);
        overrides[key] = decision;
      }
      button.disabled = true;
      button.textContent = "正在保存…";
      document.getElementById("ledgerCancel").disabled = true;
      const next = recalculateLedger(DATA, overrides, row.no);
      if (action === "reject-inference" && next.daily.find(x=>x.no===row.no && x.date===day)?.confirmation!=="reject-inference") throw new Error("换瓶依据已变，请重新核对");
      if (action === "baseline-reset" && next.daily.find(item => item.no === row.no && item.date === day)?.confirmation !== "baseline-reset") {
        throw new Error("所选日期存在未解决的读数或操作问题，校准基准未能应用，请先核对该日记录。");
      }
      if (action === "confirm-change") {
        const conflict = next.dataIssues.find(item => item.no === row.no && item.type === "stale-confirmation" && [day, overrides[key].eventDate].includes(item.date));
        if (conflict) throw new Error(conflict.message);
      }
      if (action === "confirm-change" && overrides[key].removedResidual !== undefined) {
        const settled = next.daily.find(item => item.no === row.no && item.date === overrides[key].eventDate);
        if (settled?.removedResidual === null) throw new Error("退瓶余量无法应用，请核对读数和本次耗减，或将未知余量留空");
      }
      const saved = await persistDataToLocalBackend(next);
      if (!saved.ok) throw new Error(`${saved.uncertain ? "保存结果未确认，请重新加载核实" : "核对未保存"}：${saved.error || "请重新加载后再试"}`);
      activateData(next); dialog.close(); render();
      showFeedback("核对记录已保存，用量已重新计算", "success");
    } catch (error) {
      document.getElementById("ledgerError").textContent = error.message;
    } finally {
      button.disabled = false;
      button.textContent = "保存核对";
      document.getElementById("ledgerCancel").disabled = false;
      endDataOperation();
      dialog.dataset.generation = String(dataGeneration);
    }
  }

  function overrideKeyFor(id, day) {
    const canonical = `${normalizedId(id)}|${day}`;
    return Object.keys(DATA.calculationOverrides || {}).find(key => `${normalizedId(key.split("|")[0])}|${key.split("|")[1]}` === canonical) || canonical;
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
      reviewCount: records.filter(row => row.unit === unit && row.consumption === null).length,
      intervalCount: records.filter(row => row.unit === unit && row.isInterval).length,
      residualUnknown: records.some(row => row.unit === unit && row.consumptionBasis === "inventory-depletion" && row.removedResidual === null),
    }));
  }

  function recentRecords(day) {
    const prior = daysBetween(day,dayOptions[0])<6 ? years.previousWeek(DATA) : [];
    return prior.length ? [...prior,...DATA.daily] : DATA.daily;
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
            const previous = comparisonRecords?.filter(row => row.unit === item.unit) || [];
            const incompleteComparison = !item.count || !previous.length || item.reviewCount || item.intervalCount || item.residualUnknown || previous.some(row => row.consumption === null || row.isInterval || (row.consumptionBasis === "inventory-depletion" && row.removedResidual === null));
            const detail = [item.reviewCount ? `${item.reviewCount} 项待确认` : "", item.intervalCount ? `${item.intervalCount} 项跨日确认` : "", item.residualUnknown ? "含未扣退瓶余量" : ""].filter(Boolean).join(" · ");
            const delta = !item.count ? "暂无匹配记录" : incompleteComparison ? detail || "对比日含待确认或跨日数据" : comparisonTotals ? formatDelta(item.total, comparisonTotals.get(item.unit) || 0, item.unit) : "";
            return `
              <div class="unit-card">
                <div class="unit-icon ${unitClass(item.unit)}" data-icon="${unitIcon(item.unit)}"></div>
                <div>
                  <div class="unit-title">${escapeHtml(item.unit)}</div>
                  <div class="unit-value">${!item.count ? "--" : item.reviewCount === item.count ? "待确认" : formatValue(item.total, item.unit)}</div>
                  <div class="unit-sub">
                    <span>已确认耗减</span>
                    <span class="${comparisonTotals && !incompleteComparison ? `unit-delta ${item.total >= (comparisonTotals.get(item.unit) || 0) ? "up" : "down"}` : "muted"}">${escapeHtml(delta)}</span>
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
    if (status !== "normal") return '<span class="badge">状态待确认</span>';
    return '<span class="badge">正常</span>';
  }

  function expiryBadge(status) {
    if (status === "expired") return '<span class="badge expired">已过期</span>';
    if (status === "none" || !status) return '<span class="badge">未登记</span>';
    if (status === "critical") return '<span class="badge critical">即将到期</span>';
    if (status === "warning") return '<span class="badge warning">保质期预警</span>';
    return '<span class="badge">正常</span>';
  }

  function modeBadge(row) {
    let primary = '<span class="badge">常规</span>';
    if (row.calcMode === "cylinder-change") primary = '<span class="badge change">换瓶</span>';
    else if (row.calcMode === "inferred-cylinder-change") primary = '<span class="badge warning">推断换瓶</span>';
    else if (row.calcMode === "pressure-meter-change") primary = '<span class="badge change">换瓶（压力监测）</span>';
    else if (row.calcMode === "liquid-fill" && row.change) primary = '<span class="badge fill">充装</span>';
    if (["activation-baseline","initial-baseline-missing"].includes(row.calculationSource)) primary = `<span class="badge">${consumptionDescription(row)}</span>`;
    else if (row.calculationSource === "negative-balance" || row.signedBalance<0) primary = '<span class="badge critical">负差待核</span>';
    else if (row.calculationSource === "fill-followup") primary = '<span class="badge warning">充装关联</span>';
    else if (row.confirmation === "reject-inference") primary = '<span class="badge">已排除</span>';
    else if (row.calculationSource === "sustained-depletion") primary = '<span class="badge">连续下降</span>';
    else if (row.quality === "review") primary = '<span class="badge warning">待核对</span>';
    else if (row.quality === "missing") primary = '<span class="badge warning">读数缺失</span>';
    else if (row.confirmation) primary = '<span class="badge">已核对</span>';
    else if (row.pendingDepletion > 0) primary = '<span class="badge">待结转</span>';
    const provisional = row.isInterval ? '<span class="badge provisional">跨日确认</span>' : "";
    return provisional ? `<span class="badge-group">${primary}${provisional}</span>` : primary;
  }

  function renderBarList(records, limit = 10) {
    const rows = topRecords(records, limit);
    if (!rows.length) return '<div class="empty-state">暂无用量数据</div>';
    const max = Math.max(...rows.map(recordConsumption)) || 1;
    return `
      <div class="bar-list">
        ${rows
          .map((row) => {
            const percent = (recordConsumption(row) / max) * 100;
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
            const action = isFill ? "充装" : row.calcMode === "inferred-cylinder-change" ? "推断" : "换瓶";
            const actionValue = isFill ? formatValue(row.change, row.unit, 2) : `${formatNumber(row.change, 0)} 瓶`;
            const recordedAt = row.date?.slice(5) || "";
            const meta = `${recordedAt} · ${action} ${actionValue} · ${formatNumber(row.previousReading, 2)} → ${formatValue(row.reading, row.unit)}`;
            return `
              <div class="alert-item change-record">
                <span class="unit-icon ${unitClass(row.unit)}" data-icon="${unitIcon(row.unit)}"></span>
                <div class="alert-main">
                  <div class="alert-title">${gasLabelHtml(row.id)}</div>
                  <div class="alert-meta">${escapeHtml(meta)}</div>
                </div>
                <div class="ledger-actions">${modeBadge(row)}${!isFill ? reviewButton(`${row.no}|${row.date}`) : ""}</div>
              </div>
            `;
          })
          .join("")}
      </div>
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
              <th class="number">确认耗减</th>
              <th class="number">23:00读数</th>
              <th class="number">前日读数</th>
              <th class="number">换瓶/充装</th>
              <th class="number">距切换值</th>
              <th>状态</th>
              <th>核对</th>
            </tr>
          </thead>
          <tbody>
            ${rows
              .map((row) => {
                const gas = gasByNo.get(row.no);
                const limit = row.remains === undefined ? gas?.remains : row.remains;
                const distance = row.reading !== null && limit != null ? row.reading - limit : null;
                return `
                  <tr>
                    <td>
                      <div class="gas-cell">
                        <span class="unit-icon ${unitClass(row.unit)}" data-icon="${unitIcon(row.unit)}"></span>
                        <span class="gas-name" title="${escapeHtml(row.id)}">${gasLabelHtml(row.id)}</span>
                      </div>
                    </td>
                    <td>${escapeHtml(row.unit)}</td>
                    <td class="number" title="${escapeHtml(consumptionDescription(row))}">${row.consumption === null ? '<span class="muted">待确认</span>' : formatValue(row.consumption, row.unit)}${row.isInterval ? `<small class="ledger-period">${escapeHtml(row.periodStart)} 至 ${escapeHtml(row.periodEnd)}</small>` : ""}</td>
                    <td class="number">${formatNumber(row.reading, 6)}</td>
                    <td class="number">${formatNumber(row.previousReading, 6)}</td>
                    <td class="number">${formatNumber(row.change, row.unit === "t" ? 2 : 0)}</td>
                    <td class="number">${distance === null || distance === undefined ? "--" : formatValue(distance, row.unit)}</td>
                    <td>${modeBadge(row)}</td>
                    <td>${row.reading !== null ? reviewButton(`${row.no}|${row.date}`) : ""}</td>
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
        map.set(key, {
          no: row.no,
          id: row.id,
          unit: row.unit,
          total: 0,
          crossMonthTotal: 0,
          days: 0,
          confirmedDays: 0,
          activeDays: 0,
          peak: 0,
          peakDate: "",
          changes: 0,
          fills: 0,
          latestReading: row.reading,
          canAverage: true,
        });
      }
      const item = map.get(key);
      const value = recordConsumption(row);
      item.total += value;
      if (crossesConsumptionMonth(row)) item.crossMonthTotal += value;
      item.days += 1;
      item.latestReading = row.reading;
      if (!averageAvailable([row])) item.canAverage = false;
      if (row.consumption !== null) item.confirmedDays += 1;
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
              <th class="number">确认耗减</th>
              <th class="number">已确认日均</th>
              <th class="number">其中跨月确认</th>
              <th class="number">确认日峰值</th>
              <th>峰值日期</th>
              <th class="number">换瓶/充装</th>
              <th class="number">期末读数</th>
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
                    <td class="number">${row.confirmedDays ? formatValue(row.total, row.unit) : "待确认"}<small class="ledger-period">${escapeHtml(ledgerSummary(records.filter(item => item.no === row.no)))}</small></td>
                    <td class="number">${row.canAverage ? formatValue(row.total / row.days, row.unit) : "—"}</td>
                    <td class="number">${row.confirmedDays ? formatValue(row.crossMonthTotal, row.unit) : "待确认"}${row.crossMonthTotal ? '<small class="ledger-period">实际月份未分摊</small>' : ""}</td>
                    <td class="number">${row.confirmedDays ? formatValue(row.peak, row.unit) : "--"}</td>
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
    const recordByGasDay = new Map(visible.map(row => [`${row.no}|${row.date}`, row]));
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
                      const record = recordByGasDay.get(`${gas.no}|${day}`);
                      const title = `${day} ${gasLabel(gas.id)}: ${record ? consumptionDescription(record) : "无读数"}`;
                      const edgeClass = index === 0 ? "edge-start" : index >= days.length - 3 ? "edge-right" : "";
                      return `<span tabindex="0" class="activity-cell ${edgeClass} ${value ? "active" : ""} ${record?.consumption === null ? "unconfirmed" : ""}" style="--heat:${heatOpacity(value, max)}" data-tooltip="${escapeHtml(title)}" aria-label="${escapeHtml(title)}"></span>`;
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
                      const monthRows = visible.filter(row => row.no === gas.no && row.date.startsWith(month));
                      const partial = monthRows.some(row => row.consumption === null);
                      const title = `${formatMonth(month)} ${gasLabel(gas.id)}: ${confirmedTotal(monthRows) === null ? "耗减未确认" : `确认耗减 ${formatValue(value, gas.unit)}`} / ${ledgerSummary(monthRows)}`;
                      const edgeClass = index === 0 ? "edge-start" : index >= months.length - 3 ? "edge-right" : "";
                      return `<span tabindex="0" class="activity-cell ${edgeClass} ${value ? "active" : ""} ${partial ? "unconfirmed" : ""}" style="--heat:${heatOpacity(value, max)}" data-tooltip="${escapeHtml(title)}" aria-label="${escapeHtml(title)}"></span>`;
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
      const monthly = unique(gasRecords.map(item => item.date.slice(0, 7))).map(month => [month, confirmedTotal(gasRecords.filter(item => item.date.startsWith(month)))]);
      const confirmedMonths = monthly.filter(([, value]) => value !== null);
      const peak = confirmedMonths.slice().sort((a, b) => b[1] - a[1])[0] || ["--", null];
      const lastChange = gasRecords
        .filter((item) => item.change)
        .sort((a, b) => b.date.localeCompare(a.date))[0];
      return {
        ...row,
        monthCount: confirmedMonths.length || 1,
        partial: gasRecords.some(item => item.consumption === null),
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
              <th class="number">全年确认耗减</th>
              <th class="number">已确认月均</th>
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
                    <td class="number">${row.confirmedDays ? formatValue(row.total, row.unit) : "待确认"}<small class="ledger-period">${escapeHtml(ledgerSummary(records.filter(item => item.no === row.no)))}</small></td>
                    <td class="number">${!row.partial && !row.crossMonthTotal ? formatValue(row.total / row.monthCount, row.unit) : "—"}</td>
                    <td>${row.peakMonth === "--" ? "待确认" : `${escapeHtml(formatMonth(row.peakMonth))}${row.partial ? '<small class="ledger-period">按已确认部分</small>' : ""}`}</td>
                    <td class="number">${row.peakMonthValue === null ? "待确认" : formatValue(row.peakMonthValue, row.unit)}</td>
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
    const daily = recentRecords(state.date);
    const previousDate = new Date(Date.parse(state.date) - 86400000).toISOString().slice(0,10);
    const previousRecords = daily.filter(row=>row.date===previousDate && matchRecord(row));
    const visibleLatest = latestRecords;
    const gasStatusRows = gasStatusForDate(visibleLatest).filter(matchGas);
    const activeGasCount = gasStatusRows.filter((item) => item.latestReading !== null && item.latestReading !== 0).length;
    const switchAlerts = gasStatusRows
      .filter((gas) => ["critical", "warning"].includes(gas.latestStatus.status))
      .filter(matchGas)
      .sort((a, b) => (a.latestStatus.usablePercent ?? 1) - (b.latestStatus.usablePercent ?? 1))
      .map((gas) => ({
        id: gas.id,
        status: gas.latestStatus.status,
        meta: gas.readingNeedsReview ? `原始读数 ${formatValue(gas.latestReading, gas.unit)} / 读数已隔离，请核对仪表；可用余量待确认` : gas.latestStatus.usablePercent === null
          ? `${formatValue(gas.latestReading, gas.unit)} / 切换值 ${formatValue(gas.latestStatus.threshold, gas.switchUnit || gas.unit)} / 高出 ${formatValue(gas.latestStatus.distance, gas.unit)}`
          : `${formatValue(gas.latestReading, gas.unit)} / 切换值 ${formatValue(gas.remains, gas.switchUnit || gas.unit)} / 余量 ${formatPercent(gas.latestStatus.usablePercent)}`,
        badge: gasReadingBadge(gas),
      }));

    const inventoryAtDate = inventoryForDate(state.date);
    const expiryAlerts = inventoryAtDate
      .filter((item) => item.expiry && ["expired", "critical", "warning"].includes(item.status) && (item.total || 0) > 0)
      .filter((item) => matchText(item.id))
      .sort((a, b) => a.daysLeft - b.daysLeft)
      .map((item) => ({
        id: item.id,
        status: item.status, expiry: item.expiry,
        meta: `${item.expiry} / 库存 ${formatNumber(item.total, 0)} / ${item.daysLeft} 天`,
        badge: expiryBadge(item.status),
      }));

    const readingAlerts = [
      ...confirmedReadingCorrectionsForDate(state.date),
      ...dataIssueAlertsForDate(state.date, ["invalid-reading", "missing-latest-reading", "meter-reset", "zero-review", "fill-review", "negative-balance"]),
      ...readingAnomaliesForDate(state.date),
    ].filter((item) => matchText(item.id));
    const healthAlerts = dataHealthAlerts(gasStatusRows, state.date).filter((item) => matchText(item.id));
    const changeRows = visibleLatest.filter((row) => ["cylinder-change", "inferred-cylinder-change", "pressure-meter-change"].includes(row.calcMode) || (row.calcMode === "liquid-fill" && row.change));
    const priorityOrder = { critical: 0, expired: 0, warning: 1 };
    const priorityItems = [
      ...switchAlerts.map((item) => ({ ...item, kind: "切换风险" })),
      ...expiryAlerts.map((item) => ({ ...item, kind: "保质期" })),
      ...readingAlerts.map((item) => ({ ...item, kind: "抄表复核" })),
      ...healthAlerts,
    ].sort((a, b) => (priorityOrder[a.status] ?? 2) - (priorityOrder[b.status] ?? 2));
    content.innerHTML = window.GasDashboard.renderOverview({
      data: {...DATA,daily}, state, latestRecords, previousRecords, gasStatusRows, inventoryAtDate,
      switchAlerts, expiryAlerts, readingAlerts, healthAlerts, changeRows, priorityItems, activeGasCount,
      helpers: {escapeHtml,gasLabelHtml,formatNumber,formatValue,overviewDateSelect,renderOverviewRankSegmented,
        renderChangeList,reviewButton},
    });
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
      return DATA.months
        .filter((month) => month.startsWith(state.year))
        .map((month) => trendPoint(visible.filter(row => row.date.startsWith(month)), month));
    }
    const days = unique(records.map((row) => row.date)).sort();
    return days.map((day) => trendPoint(visible.filter(row => row.date === day), day.slice(5)));
  }

  function recentDayTrend() {
    const days = Array.from({length:7}, (_,i)=>new Date(Date.parse(state.date)-(6-i)*86400000).toISOString().slice(0,10));
    const unitRecords = filteredByUsageGasType(recentRecords(state.date).filter((row) => row.unit === state.unit && matchRecord(row)));
    return days.map((day) => trendPoint(unitRecords.filter(row => row.date === day), day.slice(5)));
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

  function gasReadingBadge(gas) {
    if (!gas.readingNeedsReview) return statusBadge(gas.latestStatus.status);
    const low = ["critical", "warning"].includes(gas.latestStatus.status);
    return `<span class="badge ${low ? "critical" : "warning"}">${low ? "低读数预警 · " : ""}读数待核对</span>`;
  }

  function gasStatusForDate(records) {
    const byNo = new Map(records.map((row) => [row.no, row]));
    return DATA.gases.map((gas) => {
      const row = byNo.get(gas.no);
      const latestReading = row ? row.reading : gas.latestReading;
      gas = {...gas,...years.atDate(gas,row?.date)};
      return {
        ...gas,
        latestReading,
        readingNeedsReview: Boolean(row && ["spike-pending", "zero-quarantined", "missing-or-invalid-reading"].includes(row.calculationSource)),
        latestStatus: readingStatus(
          latestReading,
          gas.capacity,
          gas.remains,
          gas.monitoringMode === "pressure-meter" ? GAS_MONITORING_RULES[normalizedId(gas.id)] : null,
          gas,
        ),
      };
    });
  }

  function readingAnomaliesForDate(day) {
    if (DATA.algorithmVersion >= 5) return dataIssueAlertsForDate(day, ["reading-spike"]);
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
      .filter((item) => item.date === day && item.applied !== false)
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
        type: item.type, signedBalance:item.signedBalance, relatedFillDate:item.relatedFillDate, reading: item.reading, unit: item.unit, count: item.count, episodeDays: item.episodeDays,
        id: item.id || `编号 ${item.no}`,
        status: item.severity === "critical" ? "critical" : "warning",
        meta: item.reading === undefined || item.reading === null
          ? item.message
          : `${formatValue(item.reading, item.unit)} / ${item.message}`,
        badge: `<span class="badge ${item.severity === "critical" ? "critical" : "warning"}">${item.type === "invalid-reading" ? "已隔离" : "待确认"}</span>`,
        reviewKey: item.no && DATA.daily.some(row => row.no === item.no && row.date === day && row.reading !== null) ? `${item.no}|${day}` : null,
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
    const issueAlerts = baselineEpisodesThrough(day)
      .filter((item) => ["partial-dates", "schema-mismatch", "unit-mismatch", "reading-correction-stale", "capacity-drift", "unmatched-change-record", "duplicate-change-record", "baseline-review", "stale-confirmation", "formula-missing", "formula-mismatch"].includes(item.type))
      .filter((item) => item.date === null || item.date === day)
      .map((item) => ({
        type: item.type, reading: item.reading, unit: item.unit, count: item.count, episodeDays: item.episodeDays,
        id: item.id || `编号 ${item.no}`,
        kind: item.type.startsWith("formula-") ? "源表公式" : item.type === "baseline-review" ? "基线核对" : item.type === "capacity-drift" ? "配置偏差" : item.type === "schema-mismatch" ? "表格关联" : "操作记录",
        status: item.severity === "critical" ? "critical" : "warning",
        meta: item.type === "baseline-review" ? `${item.episodeStart} 至 ${day}，连续 ${item.episodeDays} 个抄表日 / ${item.message}` : item.message,
        badge: `<span class="badge warning">${item.type === "capacity-drift" ? "配置待核对" : "数据待确认"}</span>`,
        reviewKey: ["baseline-review", "unmatched-change-record", "stale-confirmation"].includes(item.type) && item.no ? `${item.no}|${day}` : null,
      }));
    return [...configurationAlerts, ...issueAlerts];
  }

  function baselineEpisodesThrough(day) {
    const issues = DATA.dataIssues || [];
    const days = unique(DATA.daily.map(row => row.date)).filter(date => date <= day).sort();
    const positions = new Map(days.map((date, index) => [date, index]));
    const active = new Map();
    issues.filter(item => item.type === "baseline-review" && item.date <= day)
      .sort((a, b) => a.date.localeCompare(b.date)).forEach(item => {
        const previous = active.get(item.no);
        const continuous = previous && positions.get(item.date) === positions.get(previous.date) + 1
          && item.baselineDate === previous.baselineDate && item.baseline === previous.baseline;
        active.set(item.no, {...item, episodeStart: continuous ? previous.episodeStart : item.date,
          episodeDays: continuous ? previous.episodeDays + 1 : 1});
      });
    return [...issues.filter(item => item.type !== "baseline-review"), ...active.values()];
  }

  function renderUsage() {
    const records = periodRecords();
    const visible = filteredByUsageGasType(filteredByUnit(records));
    const aggregateRows = aggregateRecords(visible);
    const topRows =
      state.grain === "day"
        ? topRecords(visible, 10)
        : aggregateRows.filter(row => row.confirmedDays).slice(0, 10).map((row) => ({
            id: row.id,
            unit: row.unit,
            consumption: row.total,
          }));
    const total = confirmedTotal(visible);
    const dayCount = unique(visible.map(row=>row.date)).length;
    const canAverage = averageAvailable(visible);
    const inferred = visible.filter(row=>row.calcMode==="inferred-cylinder-change").length;
    const verified = visible.filter(row=>row.confirmation && row.change && row.calcMode==="cylinder-change").length;
    const gaps = visible.filter(row=>row.unit==="t" && row.signedBalance<0);
    const fillNote = gaps.length ? `负差 ${formatValue(gaps.reduce((sum,r)=>sum+r.signedBalance,0),"t",3)} · ${gaps.length} 笔` : "";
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
              <div class="panel-title"><span data-icon="layout"></span>按日耗减</div>
              <div class="panel-note">按确认日归集</div>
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
                <div class="panel-note">按确认月归集</div>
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
              <div class="month-changes">${renderChangeList(changeRows, changeRows.length)}</div>
            </div>
          </section>
        `
        : `
          <section class="panel">
            <div class="panel-header">
              <div class="panel-title"><span data-icon="layout"></span>${state.grain === "day" ? "当天排行" : "年度排行"}</div>
              <div class="panel-note">${escapeHtml(state.unit)}</div>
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

        </div>

        <div class="summary-grid">
          ${metricCard("周期", escapeHtml(label), state.usageGasType === "all" ? state.unit : gasLabel(state.usageGasType), "calendar")}
          ${metricCard("确认耗减", total === null ? "待确认" : formatValue(total, state.unit), compactSummary(visible), unitIcon(state.unit))}
          ${state.grain === "day" || !canAverage
            ? metricCard("确认记录", `${visible.filter(row=>row.consumption!==null).length} / ${visible.length}`, state.grain==="day" ? "当日" : "日均暂缺", "chart")
            : metricCard("日均耗减", formatValue(total / dayCount, state.unit), `${dayCount} 天`, "chart")}
          ${state.unit==="t" ? metricCard("充装",formatValue(changes,"t",3),fillNote || `${changeRows.length} 次`,"tank")
            : metricCard("换瓶", formatNumber(changes,0)+" 瓶", `登记 ${changeRows.length-inferred-verified} · 核实 ${verified} · 推断 ${inferred}`, "refresh")}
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

        ${state.grain==="day" ? "" : reviewGroups(visible)}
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

  function levelMeter(status) {
    if (status.usablePercent==null) return "—";
    return `<span class="level-meter ${status.status}"><i><b style="width:${Math.min(100, Math.max(0, status.usablePercent*100))}%"></b></i>${formatPercent(status.usablePercent)}</span>`;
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
                    <td class="number">${gas.readingNeedsReview ? "待核对" : gas.latestStatus.distance === null ? "--" : formatValue(gas.latestStatus.distance, gas.unit)}</td>
                    <td class="number">${gas.readingNeedsReview ? "待核对" : levelMeter(gas.latestStatus)}</td>
                    <td>${gasReadingBadge(gas)}</td>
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
    const gases = gasStatusForDate(recordsForDate(DATA.overview.latestReadingDate))
      .filter(matchGas)
      .filter((gas) => state.unit === "all" || gas.unit === state.unit)
      .sort((a, b) => {
        const rank = { critical: 0, warning: 1, normal: 2, none: 3 };
        const ar = rank[a.latestStatus.status] ?? 4;
        const br = rank[b.latestStatus.status] ?? 4;
        if (ar !== br) return ar - br;
        return (a.latestStatus.usablePercent ?? 2) - (b.latestStatus.usablePercent ?? 2);
      });
    const watched = gases.filter(gas => ["critical", "warning"].includes(gas.latestStatus.status));
    const normal = gases.filter((gas) => !gas.readingNeedsReview && gas.latestStatus.status === "normal");
    const missing = gases.filter(gas=>gas.latestStatus.status==="none" || gas.readingNeedsReview && gas.latestStatus.status==="normal");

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
          </div>
        </div>

        <div class="summary-grid">
          ${metricCard("接近/低于切换", watched.length, "需要优先确认", "alert", watched.length ? "warning" : "")}
          ${metricCard("状态正常", normal.length, "读数正常", "cylinder")}
          ${metricCard("待核对", missing.length, "读数或参数", "columns")}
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
            <span class="source-chip"><span data-icon="calendar"></span>基准日期 ${escapeHtml(state.date)}</span>
          </div>
        </div>

        <div class="summary-grid">
          ${metricCard("保质期预警", watch.length, "有库存且30天内", "hourglass", watch.length ? "warning" : "")}
          ${metricCard("有库存气体", stocked.length, "库存数量大于0", "cylinder")}
          ${metricCard("有效期未登记", noExpiry.length, "待补录", "columns")}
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
    activeCharts.forEach(chart => chart.dispose());
    activeCharts = [];
    chartQueue = [];
    const bookYear = document.getElementById("bookYear");
    const books = [years.yearOf(currentBook), ...(currentBook.archives || []).map(item=>item.year)].filter(Boolean).sort().reverse();
    bookYear.hidden = books.length < 2;
    bookYear.innerHTML = books.map((year,i)=>`<option value="${year}">${year} · ${i ? "归档" : "当前"}</option>`).join("");
    bookYear.value = years.yearOf(DATA) || "";
    document.getElementById("bookLabel").textContent = viewingArchive() ? "归档 · 只读" : "最新读数";
    const [title, eyebrow] = titles[state.view];
    document.getElementById("viewTitle").textContent = title;
    document.getElementById("viewEyebrow").textContent = eyebrow;
    document.querySelectorAll(".nav-item").forEach((button) => {
      button.classList.toggle("active", button.dataset.view === state.view);
    });

    if (!DATA.gases.length && state.view !== "encyclopedia") {
      content.innerHTML = `<section class="start-panel">
        <span class="start-glyph" data-icon="chart"></span>
        <h2>导入特气用量表</h2>
        <p>Excel · 多年度账本</p>
        <div><button class="dialog-button primary" id="startImport"><span data-icon="upload"></span>导入 Excel</button>
        <button class="dialog-button secondary" id="startFolder"><span data-icon="folder"></span>选择来源</button></div>
      </section>`;
      document.getElementById("startImport")?.addEventListener("click",()=>importButton.click());
      document.getElementById("startFolder")?.addEventListener("click",()=>folderButton.click());
    } else {
      if (state.view === "overview") renderOverview();
      if (state.view === "usage") renderUsage();
      if (state.view === "cylinders") renderCylinders();
      if (state.view === "inventory") renderInventory();
      if (state.view === "encyclopedia") renderEncyclopedia();
    }

    hydrateIcons();
    wireDynamicEvents();
    renderQueuedCharts();
  }

  function wireDynamicEvents() {
    document.querySelectorAll("[data-jump-day]").forEach(button=>{
      button.addEventListener("click",()=>{
        const gas = gasByNo.get(Number(button.dataset.jumpNo));
        state.date = button.dataset.jumpDay;
        state.month = state.date.slice(0,7); state.year = state.date.slice(0,4);
        state.grain = "day";
        state.usageGasType = gasTypeKey(gas.id);
        state.unit = gas.unit;
        clearSearchFilter();
        render();
        scrollContentToTop();
      });
    });
    document.querySelectorAll("[data-review-record]").forEach(button => {
      button.addEventListener("click", () => openLedgerReview(button.dataset.reviewRecord));
    });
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
        state.month = state.date.slice(0,7); state.year = state.date.slice(0,4);
        render();
      });
    }

    const monthSelect = document.getElementById("monthSelect");
    if (monthSelect) {
      monthSelect.addEventListener("change", (event) => {
        state.month = event.target.value;
        state.date = dayOptions.filter(day=>day.startsWith(state.month)).at(-1) || state.date;
        state.year = state.month.slice(0,4);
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
    meta.textContent = isError ? message : /^(已加载本地数据|已固定)/.test(message) ? "本地账本"
      : message.startsWith("正在导入") ? "正在导入…" : message;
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
        const byYear = Number(b.name.match(TARGET_WORKBOOK_PATTERN)[1])-Number(a.name.match(TARGET_WORKBOOK_PATTERN)[1]);
        if (byYear) return byYear;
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
    return new File([bytes], name || "特气每日用量记录表.xlsx", {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      lastModified: Date.now(),
    });
  }

  async function getTauriStatus() {
    if (!isTauriRuntime()) return null;
    return invokeTauri("get_app_status");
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
    if (!latest) throw new Error(status?.warning || (status?.sourceDirectory ? "所选目录未找到目标表格，请检查文件名或重新选择来源" : "请先选择来源目录"));
    const payload = await invokeTauri("read_latest_workbook");
    return bytesToFile(payload, latest.name);
  }

  async function loadSavedData(attempt = 0) {
    const generation = dataGeneration;
    try {
      const snapshot = await dataStore.load();
      if (generation !== dataGeneration) return false;
      dataRevision = snapshot.revision;
      if (!snapshot.data) {
        setImportState(snapshot.warning || "未加载数据，请导入 Excel", Boolean(snapshot.warning));
        return false;
      }
      window.GasDataContract.validate(snapshot.data,{allowLegacy:true});
      const saved = recalculateLedger(snapshot.data, window.GasConsumptionEngine.bindLegacyOverrides(snapshot.data));
      window.GasDataContract.validate(saved);
      let warning = snapshot.warning;
      if (snapshot.data.algorithmVersion !== DATA_ALGORITHM_VERSION) {
        const result = await persistDataToLocalBackend(saved);
        if (generation !== dataGeneration) return false;
        if (result.conflict) {
          if (attempt === 0) return loadSavedData(1);
          throw new Error("本地数据正在被其他页面更新，请稍后重新加载");
        }
        if (!result.ok) warning = `旧缓存已复算，但更新未保存：${result.error}`;
      }
      activateData(saved);
      setImportState(warning || `已加载本地数据：${saved.sourceWorkbook}`, Boolean(warning));
      if (warning) showFeedback(warning, "warning");
      return true;
    } catch (error) {
      console.error(error);
      setImportState(`加载本地数据失败：${error.message || String(error)}`, true);
      return false;
    }
  }

  async function chooseDownloadDirectory() {
    try {
      if (!isTauriRuntime() && window.location.protocol === "file:" && !window.showDirectoryPicker) {
        setImportState("当前浏览器不支持目录授权，请选择最新 Excel 文件");
        excelInput.click();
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
    return dataStore.status();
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
      const payload = await dataStore.setSource(directoryPath);
      if (!payload.ok) throw new Error(payload.error || "目录确认失败");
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
    const response = await dataStore.request("/api/latest-workbook");
    const blob = await response.blob();
    const name = decodeURIComponent(response.headers.get("X-File-Name") || "特气每日用量记录表.xlsx");
    return new File([blob], name, {
      type: blob.type || "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      lastModified: Date.now(),
    });
  }

  async function updateFromDownloadDirectory() {
    if (!isTauriRuntime() && window.location.protocol === "file:" && !downloadDirectoryHandle) {
      setImportState("请选择最新 Excel 文件更新本地数据");
      excelInput.click();
      return;
    }
    if (!await beginDataOperation()) return;
    try {
      const tauriFile = await latestWorkbookFromTauri();
      if (tauriFile) {
        setImportState(`正在读取目录最新表格：${tauriFile.name}`);
        await handleExcelFile(tauriFile, {operationHeld: true});
        return;
      }
      let files = [];
      let sourceLabel = "";
      if (downloadDirectoryHandle) {
        files = await collectMatchingDirectoryFiles(downloadDirectoryHandle);
        sourceLabel = downloadDirectoryHandle.name;
        if (!files.length) throw new Error(`所选目录未找到目标表格：${sourceLabel}`);
      } else if (folderSnapshotFiles.length) {
        files = folderSnapshotFiles;
        sourceLabel = folderNameFromFiles(files);
      }

      if (files.length) {
        const latest = newestWorkbook(files);
        if (!latest) {
          setImportState(`未找到年度用量表（${sourceLabel}）`, true);
          return;
        }
        setImportState(`正在读取最新表格：${latest.name}`);
        await handleExcelFile(latest, {operationHeld: true});
        return;
      }

      const backendFile = await latestWorkbookFromBackend();
      if (backendFile) {
        setImportState(`正在读取目录最新表格：${backendFile.name}`);
        await handleExcelFile(backendFile, {operationHeld: true});
        return;
      }
      setImportState("请先选择来源目录或导入 Excel 文件", true);
    } catch (error) {
      console.error(error);
      setImportState(`一键更新失败：${error.message || "无法读取目录"}`, true);
    } finally {
      endDataOperation();
    }
  }

  async function persistDataToLocalBackend(data) {
    try {
      const result = await dataStore.save(data, dataRevision);
      if (result.ok) dataRevision = result.revision;
      return result;
    } catch (error) {
      return { ok: false, error: error.message || "local backend unavailable" };
    }
  }

  function confirmImportPlan(plan,parsed) {
    const dialog = document.getElementById("importReview");
    const end = parsed.readingDateRange.end;
    document.getElementById("importTitle").textContent = plan.rollover ? "跨年衔接" : "导入核对";
    const stat = (name,n)=>n ? `<span>${name}<b>${n}</b></span>` : "";
    const model = gas => [formatValue(gas.capacity,gas.capacityUnit),formatValue(gas.remains,gas.switchUnit)].join(" / ");
    const details = (name,list)=> list.length ? `<details><summary>${name} · ${list.length}</summary><p>${list.map(escapeHtml).join("、")}</p></details>` : "";
    document.getElementById("importDiff").innerHTML = `
      <div class="book-range"><strong>${currentBook.readingDateRange.end}</strong><span>→</span><strong>${end}</strong></div>
      <div class="import-stats">${stat("衔接",plan.carry)}${stat("修订读数",plan.readings)}${stat("操作变更",plan.operations)}${stat("配置变更",plan.changes.length)}</div>
      ${plan.rollover ? '<div class="import-note">旧年只读归档 · 未结区间延续</div>' : ""}
      ${details("新增系统",plan.added)}${details("新表缺少系统",plan.removed)}
      ${details("期初或单位变化，独立建账",plan.disconnected)}
      ${details("期初操作冲突，保留旧年记录",plan.openingOperations)}
      ${plan.changes.length ? `<div class="config-head"><span>满瓶 / 切换</span><span>生效日</span></div>
        ${plan.changes.map(({id,from,to},i)=>`<label class="config-row">
          <span><strong>${gasLabelHtml(id)}</strong><small>${escapeHtml(model(from))} → ${escapeHtml(model(to))}</small></span>
          <input type="date" required min="${plan.start}" max="${end}" value="${plan.suggested}" data-config-index="${i}" /></label>`).join("")}
        <div class="import-note">请核实生效日，之前沿用旧配置。</div>` : ""}`;
    return new Promise(resolve=>{
      const form = document.getElementById("reviewImportForm");
      const stats = form.querySelector(".import-stats");
      const impact = document.createElement("span");
      stats.append(impact);
      impact.setAttribute("aria-live","polite");
      let preview;
      const refresh = () => {
        const dates = Object.create(null);
        for (const field of form.querySelectorAll("[data-config-index]")) {
          dates[normalizedId(plan.changes[Number(field.dataset.configIndex)].id)] = field.value;
        }
        preview = null;
        if (!form.checkValidity()) { impact.textContent = ""; return; }
        try {
          preview = years.applyImport(currentBook,parsed,dates);
          impact.innerHTML = plan.rollover ? "" : "历史结果变化<b>" + years.impact(currentBook,preview) + "</b>";
        } catch (error) {
          impact.textContent = error.message;
        }
      };
      form.oninput = () => { preview = null; };
      form.onchange = refresh;
      refresh();
      const finish = result => {
        dialog.close();
        form.onsubmit = form.oninput = form.onchange = dialog.oncancel = null;
        document.getElementById("dismissImport").onclick = null;
        resolve(result);
      };
      form.onsubmit = event => {
        event.preventDefault();
        if (!preview) refresh();
        if (preview) finish(preview);
      };
      document.getElementById("dismissImport").onclick = ()=>finish(null);
      dialog.oncancel = event=>{event.preventDefault();finish(null);};
      dialog.showModal();
    });
  }

  async function handleExcelFile(file, {operationHeld = false} = {}) {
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
    if (!operationHeld && !await beginDataOperation()) return;
    try {
      setImportState(`正在导入：${file.name}`);
      const buffer = await file.arrayBuffer();
      const workbook = XLSX.read(buffer, { type: "array", cellDates: true });
      const parsed = buildDataFromWorkbook(workbook, file.name, currentBook.calculationOverrides || {}, currentBook.dataCorrections || [], currentBook);
      const plan = years.compare(currentBook,parsed);
      const nextData = plan?.review ? await confirmImportPlan(plan,parsed) : years.applyImport(currentBook,parsed);
      if (nextData === null) {
        setImportState(DATA.sourceWorkbook);
        showFeedback("已取消，原账本未变","warning");
        return;
      }
      const persisted = await persistDataToLocalBackend(nextData);
      if (persisted.ok) {
        activateData(nextData, {latest: true});
        render();
        setImportState(`已固定：${file.name}`);
        showFeedback(`已保存 · ${nextData.overview.latestDailyDate}`, "success");
      } else {
        throw new Error(`${persisted.uncertain ? "保存结果未确认，请重新加载核实" : "未保存"}：${persisted.error || "本地存储不可用"}`);
      }
    } catch (error) {
      console.error(error);
      setImportState(`导入失败：${error.message || "无法解析文件"}`, true);
      showFeedback(`导入未完成：${error.message || "无法解析文件"}`, "error");
    } finally {
      excelInput.value = "";
      if (!operationHeld) endDataOperation();
    }
  }

  function init() {
    document.getElementById("bookYear").addEventListener("change", (event)=>{
      if (dataBusy) return;
      try {
        const next = years.viewYear(currentBook,event.target.value);
        dataGeneration++;
        activateData(next,{latest:true,historical:true});
        render();
      } catch (error) {
        event.target.value = years.yearOf(DATA);
        showFeedback(error.message,"error");
      }
    });
    document.getElementById("ledgerForm").addEventListener("submit", saveLedgerReview);
    document.getElementById("ledgerAction").addEventListener("change", updateLedgerReviewFields);
    document.getElementById("ledgerCalibrationDate").addEventListener("change", updateCalibrationPreview);
    document.getElementById("ledgerCancel").addEventListener("click", () => document.getElementById("ledgerDialog").close());
    document.getElementById("ledgerDialog").addEventListener("cancel", event => { if (document.getElementById("ledgerSave").disabled) event.preventDefault(); });
    window.addEventListener("resize", () => activeCharts.forEach(chart => chart.resize()), {passive: true});
    updateDerivedState();
    setDataControlsBusy(true);
    initialization = loadSavedData().then((loaded) => { if (loaded) render(); })
      .finally(() => setDataControlsBusy(false));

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

    // Importing is always an explicit user action, never triggered by a URL query.
  }

  init();
})();

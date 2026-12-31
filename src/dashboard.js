(function (root) {
  "use strict";

  const dayMs = 86400000;
  const unitInfo = {
    psi: ["压力", "pressure", "blue"],
    kg: ["质量", "scale", "teal"],
    t: ["液态库存", "tank", "violet"],
  };
  const issueNames = {
    "negative-balance": "换瓶负差",
    "baseline-review": "基线偏移",
    "capacity-drift": "满瓶值偏差",
    "reading-spike": "读数突跳",
    "zero-review": "异常归零",
    "missing-latest-reading": "读数缺失",
    "invalid-reading": "读数异常",
    "meter-reset": "读数回退",
    "partial-dates": "末列不完整",
    "formula-missing": "缺少公式",
    "formula-mismatch": "公式错位",
    "fill-review": "充装待核",
    "schema-mismatch": "编号不符",
    "unit-mismatch": "单位不符",
    "unmatched-change-record": "换瓶待核",
    "stale-confirmation": "核对失效",
    "reading-correction-stale": "修正失效",
  };

  function summarize(rows) {
    const values = rows.filter(row => Number.isFinite(row.consumption));
    const pending = rows.length - values.length;
    const interval = values.filter(row => row.isInterval).length;
    const residual = values.some(row => row.consumptionBasis === "inventory-depletion" && row.removedResidual == null);
    const activation = values.filter(row=>row.calculationSource==="activation-baseline").length;
    const inferred = values.some(row => row.calcMode === "inferred-cylinder-change" && !row.confirmation);
    return {
      value: values.length ? values.reduce((sum, row) => sum + row.consumption, 0) : null,
      pending, interval, residual, inferred, activation,
      comparable: !!values.length && !activation && !pending && !interval && !residual && !inferred,
    };
  }

  // A missing calendar day occupies its own slot. Only the active selection is
  // included, so the mini chart and the large value have identical scope.
  function weekByUnit(data, selected, day) {
    const dates = Array.from({length: 7}, (_, index) =>
      new Date(Date.parse(day) - (6 - index) * dayMs).toISOString().slice(0, 10));
    const chosen = new Set(selected.map(row => row.no));
    const groups = new Map(data.units.map(unit => [unit, dates.map(() => [])]));
    for (const row of data.daily) {
      if (!chosen.has(row.no) || row.date < dates[0] || row.date > day) continue;
      groups.get(row.unit)?.[dates.indexOf(row.date)]?.push(row);
    }
    return new Map([...groups].map(([unit, days]) =>
      [unit, days.map((rows, i) => ({date: dates[i], ...summarize(rows)}))]));
  }

  function renderWeek(series, unit, h) {
    const peak = Math.max(...series.map(p => p.value ?? 0));
    return `<div class="dash-week" role="img" aria-label="${h.escapeHtml(unit)} 近七日确认耗减">
      ${series.map(({date, value, pending, interval, residual}) => {
        const description = [date, value === null ? "无确认值" : h.formatValue(value, unit),
          pending ? `${pending} 待核` : "", interval ? `${interval} 跨日` : "", residual ? "余量未扣" : ""].filter(Boolean).join(" · ");
        const height = peak && value ? 100 * value / peak : 0;
        return `<span title="${description}" class="${value === null ? "gap" : pending ? "partial" : ""}"><i style="height:${height}%"></i></span>`;
      }).join("")}
    </div>`;
  }

  function renderUnit(unit, rows, previous, series, h) {
    const [label, icon, color] = unitInfo[unit] || ["累计表", "tank", "blue"];
    const today = summarize(rows), yesterday = summarize(previous);
    const notes = [];
    if (!rows.length) notes.push("无匹配");
    if (today.pending) notes.push(`${today.pending} 待确认`);
    if (today.activation) notes.push(`${today.activation} 建基准`);
    if (today.interval) notes.push(`${today.interval} 跨日`);
    if (today.inferred) notes.push("含推断");
    if (today.residual) notes.push("余量未扣");
    const previousIds = new Set(previous.map(row => row.no));
    const comparable = today.comparable && yesterday.comparable && yesterday.value > 0 &&
      previous[0].date === series[5].date && rows.length === previousIds.size && rows.every(row => previousIds.has(row.no));
    if (comparable) {
      const delta = (today.value / yesterday.value - 1) * 100;
      notes.push(Math.abs(delta) < .05 ? "与昨日持平"
        : `较昨日 ${delta > 0 ? "↑" : "↓"} ${h.formatNumber(Math.abs(delta), 1)}%`);
    }
    if (!notes.length) notes.push("已确认");
    const amount = today.value === null ? "—" : h.formatNumber(today.value, unit === "t" ? 2 : 3);
    return `<section class="dash-unit ${color}">
      <div class="dash-unit-top"><span data-icon="${icon}"></span>${label}<small>近 7 日</small></div>
      <div class="dash-unit-main">
        <div class="dash-value"><strong>${amount}</strong> ${h.escapeHtml(unit)}</div>
        ${renderWeek(series, unit, h)}
      </div>
      <div class="dash-note${today.pending ? " pending" : ""}">${notes.join(" · ")}</div>
    </section>`;
  }

  function renderIssue(item, ctx) {
    const {helpers: h, gasStatusRows, inventoryAtDate} = ctx;
    const urgent = item.status === "critical" || item.status === "expired";
    let reason = issueNames[item.type] || item.kind || "数据待核";
    let figure = "";
    if (item.kind === "切换风险") {
      const gas = gasStatusRows.find(x => x.id === item.id);
      reason = gas?.readingNeedsReview ? "低值待核" : urgent ? "低于切换值" : "接近切换值";
      if (gas && gas.latestReading !== null) figure = h.formatValue(gas.latestReading, gas.unit);
    } else if (item.kind === "保质期") {
      reason = item.status === "expired" ? "已过期" : "即将到期";
      const expiry = item.expiry || inventoryAtDate.find(x => x.id === item.id && x.total > 0 && x.expiry && item.meta?.includes(x.expiry))?.expiry;
      if (expiry) figure = h.escapeHtml(expiry);
    } else if (item.signedBalance < 0) {
      figure = h.formatValue(item.signedBalance, item.unit);
    } else if (item.type === "fill-review" && item.relatedFillDate) {
      reason = "充装关联";
      figure = h.escapeHtml(item.relatedFillDate);
    } else if (item.episodeDays) figure = `${Number(item.episodeDays)} 天`;
    else if (Number.isFinite(item.count)) figure = `${item.count} 项`;
    else if (Number.isFinite(item.reading)) figure = h.formatValue(item.reading, item.unit);
    return `<div class="dash-issue">
      <details>
        <summary>
          <span class="dash-issue-label ${urgent ? "urgent" : ""}">${h.escapeHtml(reason)}</span>
          <span class="dash-gas" title="${h.escapeHtml(item.id)}">${h.gasLabelHtml(item.id)}</span>
          <span class="dash-figure">${figure}</span><i class="dash-chevron"></i>
        </summary>
        <div class="dash-explanation">${h.escapeHtml(item.meta || "")}</div>
      </details>
      ${item.reviewKey ? h.reviewButton(item.reviewKey) : ""}
    </div>`;
  }

  function renderQueue(ctx) {
    const {state, switchAlerts, expiryAlerts, readingAlerts, healthAlerts, priorityItems} = ctx;
    const filters = [
      ["all", "全部", priorityItems],
      ["switch", "切换", switchAlerts.map(item => ({...item, kind: "切换风险"}))],
      ["expiry", "保质期", expiryAlerts.map(item => ({...item, kind: "保质期"}))],
      ["reading", "读数", readingAlerts.map(item => ({...item, kind: "抄表复核"}))],
      ["health", "数据", healthAlerts],
    ];
    const [current, , items] = filters.find(([key]) => key === state.overviewDetail) || filters[0];
    return `<section class="panel dash-queue">
      <div class="panel-header">
        <div class="panel-title"><span data-icon="alert"></span>待确认</div>
        <span class="panel-note">${items.length} 项</span>
      </div>
      <div class="dash-filters" role="group" aria-label="待确认分类">
        ${filters.map(([key, label, rows]) => `<button type="button" data-overview-detail="${key}" aria-pressed="${key === current}">${label} <b>${rows.length}</b></button>`).join("")}
      </div>
      <div class="dash-queue-list">${items.map(item => renderIssue(item, ctx)).join("") || '<div class="dash-empty">暂无待确认项</div>'}</div>
    </section>`;
  }

  function renderRank(ctx) {
    const {state, latestRecords, helpers: h} = ctx;
    const unitRows = latestRecords.filter(row => row.unit === state.overviewRankUnit);
    const rows = unitRows.filter(row => row.consumption > 0)
      .sort((a, b) => b.consumption - a.consumption).slice(0, 12);
    const peak = rows[0]?.consumption;
    const empty = !unitRows.length ? "暂无匹配记录" : unitRows.some(row => row.consumption === null) ? "耗减待确认" : "无耗减";
    return `<section class="panel dash-rank">
      <div class="panel-header">
        <div class="panel-title"><span data-icon="columns"></span>耗减排行</div>
        ${h.renderOverviewRankSegmented()}
      </div>
      <div class="dash-rank-list">
        ${rows.map((row, index) => `<div class="dash-rank-row">
          <span class="dash-index">${String(index + 1).padStart(2, "0")}</span>
          <span class="dash-gas" title="${h.escapeHtml(row.id)}">${h.gasLabelHtml(row.id)}</span>
          <strong>${h.formatValue(row.consumption, row.unit)}</strong>
          <span class="dash-track"><i style="width:${100 * row.consumption / peak}%"></i></span>
        </div>`).join("") || `<div class="dash-empty">${empty}</div>`}
      </div>
    </section>`;
  }

  function renderOverview(ctx) {
    const {data, state, latestRecords, previousRecords, changeRows, helpers: h} = ctx;
    const history = weekByUnit(data, latestRecords, state.date);
    const confirmed = latestRecords.filter(row => Number.isFinite(row.consumption)).length;
    const populated = latestRecords.filter(row => row.reading != null).length;
    const coverage = latestRecords.length ? 100 * confirmed / latestRecords.length : 0;
    const units = data.units.filter(unit => !state.query || latestRecords.some(row => row.unit === unit));
    return `<div class="view-stack dashboard">
      <div class="control-row">
        <div class="control-cluster">${h.overviewDateSelect()}<span class="dash-time">23:00</span></div>
        <div class="dash-coverage">
          <span>读数 <b>${populated}</b></span>
          <span>确认耗减 <b>${confirmed} / ${latestRecords.length}</b></span>
          <span class="dash-track" aria-hidden="true"><i style="width:${coverage}%"></i></span>
        </div>
      </div>
      <div class="dash-units">
        ${units.map(unit => renderUnit(unit, latestRecords.filter(row => row.unit === unit),
          previousRecords.filter(row => row.unit === unit), history.get(unit), h)).join("") ||
          '<div class="empty-state">暂无匹配记录</div>'}
      </div>
      <div class="dash-columns">
        ${renderQueue(ctx)}
        <div class="dash-side">
          ${renderRank(ctx)}
          <section class="panel dash-changes">
            <div class="panel-header">
              <div class="panel-title"><span data-icon="refresh"></span>换瓶与充装</div>
              <span class="panel-note">${changeRows.length} 条</span>
            </div>
            ${changeRows.length ? h.renderChangeList(changeRows, changeRows.length) : '<div class="dash-empty">暂无记录</div>'}
          </section>
        </div>
      </div>
    </div>`;
  }

  root.GasDashboard = {renderOverview};
})(window);

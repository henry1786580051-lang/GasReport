const test = require('node:test');
const assert = require('node:assert/strict');
const app = require('./run_ledger.cjs');
const ui = app.testUI;
const gas = {no: 1, id: 'TEST-01', unit: 'kg', capacity: 50, capacityUnit: 'kg', switchUnit: 'kg', remains: 5, measurementMode: 'depleting-inventory'};
const row = {no: 1, id: gas.id, unit: 'kg', date: '2026-01-02', consumption: null, reading: 0, previousReading: 40, rawReading: 0, quality: 'review', calculationSource: 'zero-quarantined', change: 0, calcMode: 'normal'};
const data = {gases: [gas], daily: [row], units: ['kg'], months: ['2026-01'], years: ['2026'],
  overview: {latestDailyDate: row.date, latestReadingDate: row.date}, readingDateRange: {end: row.date}, dataQuality: {}, sourceIssues: [],
  calculationInputs: [{gas, samples: [{date: '2026-01-01', value: 40, rawValue: 40}, {date: row.date, value: 0, rawValue: 0}], changes: {}}]};

test('quarantined low readings retain an alarm without claiming usable inventory', () => {
  ui.setData(data);
  const suspect = {...row, reading: 2, calculationSource: 'spike-pending'};
  const status = ui.gasStatusForDate([suspect])[0];
  assert.equal(status.latestStatus.status, 'critical');
  assert.match(ui.gasReadingBadge(status), /低读数预警.*读数待核对/);
  assert.match(ui.renderCylinderStatusTable([status]), /待核对/);
  assert.doesNotMatch(ui.renderCylinderStatusTable([status]), /-6.7%/);
  const accepted = ui.gasStatusForDate([{...suspect, quality: 'confirmed', calculationSource: 'conservation-baseline-rule'}])[0];
  assert.equal(accepted.readingNeedsReview, false);
  assert.doesNotMatch(ui.gasReadingBadge(accepted), /待核对/);
});

test('month attribution excludes ordinary first-day depletion and preserves mixed units', () => {
  const interval = {...row, consumption: 1.8, isInterval: true, periodStart: '2026-07-12', periodEnd: '2026-09-10', date: '2026-09-10'};
  assert.equal(ui.crossesConsumptionMonth(interval), true);
  assert.equal(ui.crossesConsumptionMonth({...interval, periodStart: '2026-08-31', periodEnd: '2026-09-02'}), false);
  assert.equal(ui.crossesConsumptionMonth({...interval, periodStart: '2026-08-30', periodEnd: '2026-09-02'}), true);
  assert.equal(ui.crossesConsumptionMonth({...interval, consumption: null}), false);
  assert.match(ui.crossMonthSummary([interval, {...interval, unit: 'psi', consumption: 9}]), /1.8 kg、9 psi/);
  ui.setData({...data, daily: [interval]});
  assert.match(ui.renderAggregateTable([interval]), /其中跨月确认/);
  assert.match(ui.renderAggregateTable([interval]), /实际月份未分摊/);
});

test('baseline episodes merge consecutive readings and stop at recovery without future leakage', () => {
  const dates = ['2026-01-02', '2026-01-03', '2026-01-04', '2026-01-05'];
  const issue = {type: 'baseline-review', no: 1, id: gas.id, baseline: 40, baselineDate: '2026-01-01', message: '核对基准'};
  ui.setData({...data, daily: dates.map(date => ({...row, date})), dataIssues: [0, 1, 3].map(i => ({...issue, date: dates[i]}))});
  const active = ui.baselineEpisodesThrough(dates[1]).filter(item => item.type === 'baseline-review');
  assert.equal(active.length, 1);
  assert.equal(active[0].episodeDays, 2);
  assert.equal(active[0].episodeStart, dates[0]);
  assert.equal(ui.dataHealthAlerts([], dates[2]).length, 0);
  assert.equal(ui.baselineEpisodesThrough(dates[3])[0].episodeDays, 1);
  assert.match(ui.dataHealthAlerts([], dates[1])[0].meta, /连续 2 个抄表日/);
});

test('calibration date selection lists only eligible past readings', () => {
  const rows = [
    {...row, date: '2026-01-02', reading: 40},
    {...row, date: '2026-01-03', reading: null},
    {...row, date: '2026-01-04', reading: 45, change: 1},
    {...row, date: '2026-01-05', reading: 41},
    {...row, date: '2026-01-06', reading: 42},
  ];
  ui.setData({...data, daily: rows});
  ui.openLedgerReview('1|2026-01-05');
  const html = app.testElements.get('ledgerCalibrationDate').innerHTML;
  assert.match(html, /2026-01-02/);
  assert.match(html, /2026-01-05/);
  assert.doesNotMatch(html, /2026-01-03|2026-01-04|2026-01-06/);
});

test('saving a past calibration binds the decision to that day and recomputes following use', async () => {
  const samples = [40, 44, 43].map((value, i) => ({date: `2026-01-0${i + 1}`, value, rawValue: value}));
  const input = {gas, samples, changes: {}};
  const baselineData = app.recalculateLedger({...data, calculationInputs: [input]}, {});
  ui.setData(baselineData);
  ui.openLedgerReview('1|2026-01-03');
  app.testElements.get('ledgerAction').value = 'baseline-reset';
  app.testElements.get('ledgerCalibrationDate').value = '2026-01-02';
  app.testElements.get('ledgerResidual').value = '';
  let saved;
  ui.setStore({save: async value => { saved = value; return {ok: false, error: 'test stops before persistence'}; }});
  await ui.saveLedgerReview({preventDefault() {}});
  assert.equal(saved.calculationOverrides['TEST-01|2026-01-02'].rawReading, 44);
  assert.equal(saved.calculationOverrides['TEST-01|2026-01-03'], undefined);
  assert.equal(saved.daily[0].baselineAdjustment, 4);
  assert.equal(saved.daily[1].consumption, 1);
  assert.equal(baselineData.daily[1].consumption, 0);
});

test('unknown values remain gaps instead of zero totals or trend points', () => {
  ui.setData(data);
  assert.equal(ui.confirmedTotal([row]), null);
  assert.equal(ui.trendPoint([row], row.date).value, null);
  assert.equal(ui.confirmedTotal([{...row, consumption: 0}]), 0);
});

test('tables show review state in all three grains', () => {
  ui.setData(data);
  for (const render of [ui.renderDailyTable, ui.renderAggregateTable, ui.renderYearSummaryTable]) {
    assert.match(render([row]), /待确认/);
  }
});

test('unit cards suppress misleading percentages and empty units', () => {
  ui.setData(data);
  const card = ui.renderUnitCards([row], '', [{...row, consumption: 5}]);
  assert.match(card, /待确认/);
  assert.doesNotMatch(card, /较昨日|与昨日持平/);
  const empty = ui.renderUnitCards([], '', []);
  assert.match(empty, /暂无匹配记录/);
  assert.doesNotMatch(empty, /待确认|与昨日持平/);
});

test('confirmation and revocation recompute without mutating source', () => {
  const decision = {action: 'accept-reading', rawReading: 0};
  decision.context = app.GasConsumptionEngine.decisionContext(gas, data.calculationInputs[0].samples, {}, row.date, decision);
  const confirmed = app.recalculateLedger(data, {[`${gas.id}|${row.date}`]: decision});
  assert.equal(confirmed.daily[0].consumption, 40);
  assert.equal(data.daily[0].consumption, null);
  assert.equal(app.recalculateLedger(confirmed, {}).daily[0].consumption, null);
});

test('annual peak is unknown when all consumption is unknown', () => {
  ui.setData(data);
  const html = ui.renderYearSummaryTable([row]);
  assert.doesNotMatch(html, /0 kg|2026年1月/);
  assert.ok((html.match(/待确认/g) || []).length >= 3);
});

test('dimensional mismatch produces unknown status, not healthy inventory', () => {
  assert.equal(ui.readingStatus(100, 50, 5, null, {unit: 'psi', capacityUnit: 'kg', switchUnit: 'kg'}).status, 'none');
  assert.doesNotMatch(ui.statusBadge('none'), /正常/);
});

test('confirmation contexts survive key reordering by native JSON serialization', () => {
  const samples = [{date: '2026-01-01', value: 10, rawValue: 10}, {date: '2026-01-02', value: 48, rawValue: 48}];
  const changes = {'2026-01-02': 1};
  const decision = {action: 'residual', rawReading: 48, removedResidual: 5};
  const context = app.GasConsumptionEngine.decisionContext(gas, samples, changes, '2026-01-02', decision);
  decision.context = Object.fromEntries(Object.entries(context).sort(([a], [b]) => a.localeCompare(b)));
  const result = app.GasConsumptionEngine.reconcileSeries(gas, samples, changes, app.testHelpers, {'TEST-01|2026-01-02': decision});
  assert.equal(result.rows[0].confirmation, 'residual');
  assert.equal(result.rows[0].processConsumption, 7);
});

test('large kg readings and small depletion keep meaningful decimals', () => {
  assert.equal(ui.formatValue(258.2, 'kg'), '258.2 kg');
  assert.equal(ui.formatValue(.03, 'kg'), '0.03 kg');
});

test('an interval covers only earlier dates in the same system and visible period', () => {
  const first = {...row, date:'2026-03-02'};
  const other = {...first,no:2};
  const next = {...row,date:'2026-03-03',consumption:3,isInterval:true,periodStart:'2026-03-01'};
  assert.equal(ui.settlement([first]).pending.length,1);
  const result = ui.settlement([first,other,next]);
  assert.equal(result.pending[0],other);
  assert.equal(result.covered[0],first);
  assert.equal(ui.settlement([first,{...next,periodStart:first.date}]).covered.length,0);
});

test('only complete daily readings allow a daily average', () => {
  const saved = {...row,consumption:2,previousDate:'2026-01-01'};
  assert.equal(ui.averageAvailable([saved]),true);
  for (const changes of [{consumption:null},{isInterval:true},{previousDate:'2025-12-31'},{calculationSource:'activation-baseline'}]) {
    assert.equal(ui.averageAvailable([{...saved,...changes}]),false);
  }
  assert.equal(ui.averageAvailable([]),false);
  assert.match(ui.expiryBadge('none'),/未登记/);
});

test('workbook discovery prefers higher years, then modification time, ignoring lock files', () => {
  const file = (year, lastModified, suffix='')=>({name:'特气每日用量记录表'+year+'年最新版'+suffix+'.xlsx',lastModified});
  const wanted = file(2027,2,' (1)');
  assert.equal(ui.newestWorkbook([file(2026,10),file(2027,1),wanted,{name:'~$'+file(2028,5).name}]),wanted);
});

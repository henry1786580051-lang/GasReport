const test = require('node:test');
const assert = require('node:assert/strict');
const app = require('./run_ledger.cjs');
const ui = app.testUI;
const gas = {no: 1, id: 'TEST-01', unit: 'kg', capacity: 50, capacityUnit: 'kg', remains: 5, measurementMode: 'depleting-inventory'};
const row = {no: 1, id: gas.id, unit: 'kg', date: '2026-01-02', consumption: null, reading: 0, previousReading: 40, rawReading: 0, quality: 'review', calculationSource: 'zero-quarantined', change: 0, calcMode: 'normal'};
const data = {gases: [gas], daily: [row], units: ['kg'], months: ['2026-01'], years: ['2026'],
  overview: {latestDailyDate: row.date, latestReadingDate: row.date}, readingDateRange: {end: row.date}, dataQuality: {}, sourceIssues: [],
  calculationInputs: [{gas, samples: [{date: '2026-01-01', value: 40, rawValue: 40}, {date: row.date, value: 0, rawValue: 0}], changes: {}}]};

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

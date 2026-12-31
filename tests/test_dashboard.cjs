const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const vm = require('node:vm');

const window = {};
vm.runInNewContext(readFileSync(join(__dirname, '../src/dashboard.js'), 'utf8'), {window});
const escapeHtml = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
const helpers = {
  escapeHtml, gasLabelHtml: escapeHtml,
  formatNumber: n => String(n), formatValue: (n, unit) => n + ' ' + escapeHtml(unit),
  overviewDateSelect: () => '<select id="dateSelect"></select>',
  renderOverviewRankSegmented: () => '<button data-overview-unit="kg"></button>',
  renderChangeList: rows => rows.map(x => escapeHtml(x.id)).join(''),
  reviewButton: key => '<button data-review-record="' + key + '"></button>',
};
const base = {id: 'TEST-A', unit: 'kg', no: 1, date: '2027-01-01', consumption: 2, reading: 40};
const prev = {...base, date: '2026-12-31', consumption: 1};

function render({rows = [base], history = [prev], state = {}, ...extra} = {}) {
  return window.GasDashboard.renderOverview({
    data: {units: [...new Set(rows.map(row => row.unit))], daily: [...history, ...rows]},
    state: {date: base.date, overviewRankUnit: 'kg', ...state},
    latestRecords: rows, previousRecords: history.filter(row => row.date < base.date),
    gasStatusRows: [], inventoryAtDate: [], switchAlerts: [], expiryAlerts: [],
    readingAlerts: [], healthAlerts: [], priorityItems: [], changeRows: [], helpers, ...extra,
  });
}

test('calendar trend uses only selected instruments and never includes future readings', () => {
  const result = render({history: [prev, {...prev, no: 2, consumption: 501}, {...base, date: '2027-01-02', consumption: 627}]});
  assert.match(result, /2026-12-31 · 1 kg/);
  assert.match(result, /2027-01-01 · 2 kg/);
  assert.doesNotMatch(result, /501 kg|627 kg|2027-01-02/);
  assert.equal((result.match(/class="gap"/g) || []).length, 5);
  assert.match(result, /dateSelect/);
  assert.match(result, /data-overview-unit/);
});

test('daily comparisons require equivalent confirmed coverage on consecutive days', () => {
  assert.match(render(), /较昨日 ↑ 100%/);
  for (const updates of [
    {consumption: null}, {isInterval: true}, {calcMode: 'inferred-cylinder-change'},
    {consumptionBasis: 'inventory-depletion', removedResidual: null},
  ]) {
    assert.doesNotMatch(render({rows: [{...base, ...updates}]}), /较昨日/);
    assert.doesNotMatch(render({history: [{...prev, ...updates}]}), /较昨日/);
  }
  assert.doesNotMatch(render({history: [{...prev, date: '2026-12-30'}]}), /较昨日/);
  assert.doesNotMatch(render({history: [{...prev, no: 2}]}), /较昨日/);
});

test('zero, missing and mixed units have distinct summaries', () => {
  const result = render({rows: [{...base, consumption: null}, {...base, unit: 'psi', no: 2, consumption: 0}]});
  assert.match(result, /<strong>—<\/strong> kg/);
  assert.match(result, /<strong>0<\/strong> psi/);
  assert.match(result, /耗减待确认/);
  assert.match(result, /1 待确认/);
  assert.match(render({rows: [], state: {query: 'absent'}}), /暂无匹配记录/);
});

test('queue filters preserve actionable alerts, risk flags and safe text disclosure', () => {
  const alert = {id: 'TEST-<img>', type: 'reading-spike', reviewKey: '1|2027-01-01', meta: '<script>'};
  const expiry = {id: 'TEST-B', status: 'expired', expiry: '2026-12-12', kind: '保质期'};
  const inputs = {priorityItems: [expiry, alert], readingAlerts: [alert], expiryAlerts: [expiry]};
  const all = render(inputs);
  assert.match(all, /已过期/);
  assert.match(all, /2026-12-12/);
  assert.match(all, /读数突跳/);
  assert.match(all, /data-review-record="1\|2027-01-01"/);
  assert.doesNotMatch(all, /<img>|<script>/);
  const filtered = render({...inputs, state: {overviewDetail: 'reading'}});
  assert.match(filtered, /data-overview-detail="reading" aria-pressed="true"/);
  assert.doesNotMatch(filtered, /已过期/);
  assert.match(filtered, /&lt;script>/);
});

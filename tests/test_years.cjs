const test = require('node:test');
const assert = require('node:assert/strict');
const { XLSX, GasReportParser: parser, GasYearLedger: ledger, GasDataContract: contract } = require('./run_ledger.cjs');

// Exercise the real SheetJS importer without checking any business records into Git.
function parse(days, cabinets, previous = null) {
  const workbook = XLSX.utils.book_new();
  const add = (name, rows) => XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), name);
  const readings = [['Readings'], [null, null, null, ...days]];
  const operationDays = [...new Set([...days, ...cabinets.flatMap(c => Object.keys(c.operations || {}))])].sort();
  const changes = [['Operations'], [null, null, ...operationDays]];
  const configuration = [['Configuration']];
  for (const [index, entry] of cabinets.entries()) {
    const { id = 'TEST-A', unit = 'kg', capacity = 50, remains = 5, values, operations = {} } = entry;
    assert.equal(values.length, days.length);
    const no = index + 1;
    readings.push([no, unit, id, ...values]);
    configuration.push([no, unit, id, capacity, null, null, null, null, remains]);
    changes.push([no, id, ...operationDays.map(day => operations[day] ?? null)]);
  }
  add('Reading Taken', readings);
  add('Gas  Change', changes);
  add('S.G-FAB', configuration);
  add('Cylinder Inventory', [['Inventory']]);
  return parser.buildDataFromWorkbook(workbook, 'synthetic-year.xlsx',
    previous?.calculationOverrides || {}, previous?.dataCorrections || [], previous);
}

const dec = ['2026-12-30', '2026-12-31'];
const jan = ['2027-01-01', '2027-01-02'];
const lookup = (data, day, no = 1) => data.daily.find(row => row.no === no && row.date === day);
const roundTrip = data => contract.validate(JSON.parse(JSON.stringify(data)));
const field = (rows, name) => Array.from(rows, row => row[name]);

function decisions(data, no, day, details) {
  const input = data.calculationInputs.find(item => item.gas.no === no);
  const decision = { rawReading: lookup(data, day, no).rawReading, ...details };
  decision.context = ledger.contextFor(data, input, day, decision, data.calculationOverrides);
  return { ...data.calculationOverrides, [input.gas.id + '|' + day]: decision };
}

test('a single January reading needs a prior closing day and carries pending amounts by stable ID', () => {
  const old = parse(dec, [{values: [10, 9.94]}, {id: 'TEST-B', values: [40, 36]}]);
  const first = [
    {id: 'TEST-B', values: [30]},
    {id: 'test- a', values: [9.88]},
    {id: 'TEST-NEW', values: [35]},
  ];
  assert.throws(() => parse([jan[0]], first), /至少需要/);
  const parsed = parse([jan[0]], first, old);
  const plan = ledger.compare(old, parsed);
  assert.equal(plan.rollover, true);
  assert.equal(plan.carry, 2);
  assert.deepEqual(Array.from(plan.added), ['TEST-NEW']);
  const data = roundTrip(ledger.applyImport(old, parsed));
  assert.equal(data.readingDateRange.start, dec[1]);
  assert.equal(data.readingDateRange.dailyStart, jan[0]);
  assert.deepEqual(field(data.daily, 'consumption'), [6, .12, null]);
  assert.equal(data.daily[1].periodStart, dec[0]);
  assert.equal(data.daily[1].isInterval, true);
  assert.equal(data.overview.latestTotalsByUnit.kg, 6.12);
  assert.equal(data.archives.length, 1);
  assert.equal(data.archives[0].year, '2026');
  assert.equal(Object.hasOwn(data.archives[0], 'daily'), false);
  assert.equal(Object.hasOwn(data.archives[0], 'dataIssues'), false);
  assert.equal(Object.hasOwn(data.archives[0], 'archives'), false);
});

test('subsequent imports with no December column reuse the same closing reading once', () => {
  const old = parse(dec, [{values: [20, 18]}]);
  const first = ledger.applyImport(old, parse([jan[0]], [{values: [16]}], old));
  const extension = parse(jan, [{values: [16, 15]}], first);
  assert.equal(ledger.compare(first, extension).review, false);
  const second = ledger.applyImport(first, extension);
  assert.deepEqual(field(second.daily, 'consumption'), [2, 1]);
  assert.equal(second.archives.length, 1);
  const series = ledger.seriesFor(second, second.calculationInputs[0]);
  assert.deepEqual(field(series.samples, 'date'), [...dec, ...jan]);
  assert.deepEqual(field(series.samples, 'value'), [20, 18, 16, 15]);
});

test('a same-year file without its opening column preserves the original baseline even without archives', () => {
  const first = parse([dec[1], jan[0]], [{values: [30, 29]}]);
  const extension = parse(jan, [{values: [29, 25]}], first);
  assert.equal(ledger.compare(first, extension).readings, 0);
  const next = ledger.applyImport(first, extension);
  assert.deepEqual(field(next.daily, 'consumption'), [1, 4]);
  assert.equal(next.archives.length, 0);
});

test('two archived years rebuild in order without duplicate opening dates or future configuration', () => {
  const old = parse(dec, [{values: [12, 10]}]);
  const middle = ledger.applyImport(old, parse([jan[0], '2027-12-31'], [
    {capacity: 60, values: [58, 8], operations: {[jan[0]]: 1}},
  ], old));
  const latest = roundTrip(ledger.applyImport(middle, parse(['2028-01-01'], [
    {capacity: 70, values: [68], operations: {'2028-01-01': 1}},
  ], middle)));
  assert.deepEqual(field(latest.archives, 'year'), ['2026', '2027']);
  const series = ledger.seriesFor(latest, latest.calculationInputs[0]);
  assert.deepEqual(field(series.samples, 'date'), [...dec, jan[0], '2027-12-31', '2028-01-01']);
  assert.deepEqual(field(series.gas.configHistory, 'capacity'), [50, 60, 70]);
  assert.deepEqual(field(latest.daily, 'consumption'), [10]);
  const previous = ledger.viewYear(latest, '2027');
  assert.deepEqual(field(previous.daily, 'consumption'), [12, 50]);
  assert.deepEqual(field(previous.archives, 'year'), ['2026']);
  assert.deepEqual(field(ledger.viewYear(latest, '2026').daily, 'consumption'), [2]);
});

test('a disputed year-end liquid balance remains linked to the following reading', () => {
  const old = parse(dec, [{unit: 't', values: [10, 20]}]);
  const next = ledger.applyImport(old, parse(jan, [{unit: 't', values: [12, 11]}], old));
  assert.deepEqual(field(next.daily, 'consumption'), [null, 1]);
  assert.equal(next.daily[0].signedBalance, 8);
  assert.equal(next.daily[0].relatedFillDate, dec[1]);
  assert.equal(next.dataIssues.filter(issue => issue.type === 'fill-review').length, 1);
  const restored = ledger.viewYear(next, '2026');
  assert.equal(restored.daily[0].signedBalance, -10);
  assert.equal(restored.daily[0].consumption, null);
});

test('mismatched opening readings and incompatible units cannot borrow the old baseline', () => {
  const old = parse(dec, [{values: [10, 9.94]}, {id: 'TEST-B', values: [40, 39]}]);
  const parsed = parse([dec[1], jan[0]], [
    {values: [8, 7]}, {id: 'TEST-B', unit: 'psi', capacity: 2000, values: [null, 1500]},
  ], old);
  const plan = ledger.compare(old, parsed);
  assert.deepEqual(Array.from(plan.disconnected), ['TEST-A', 'TEST-B']);
  const next = ledger.applyImport(old, parsed);
  assert.deepEqual(field(next.daily, 'consumption'), [1, null]);
  assert.equal(next.daily[0].periodStart, dec[1]);
  assert.ok(next.sourceIssues.some(i => i.type === 'schema-mismatch' && i.date === jan[0]));
  assert.equal(next.dataQuality.schemaMismatchRows, next.dataIssues.filter(i => i.type === 'schema-mismatch').length);
  assert.equal(ledger.seriesFor(next, next.calculationInputs[0]).samples.length, 2);
});

test('future operations in an old workbook cannot overwrite or supplement a new year', () => {
  const old = parse(dec, [
    {values: [10, 9], operations: {[jan[0]]: 2}},
    {id: 'TEST-B', values: [12, 10], operations: {[jan[0]]: 2}},
  ]);
  const next = ledger.applyImport(old, parse(jan, [
    {values: [48, 46]},
    {id: 'TEST-B', values: [47, 45], operations: {[jan[0]]: 1}},
  ], old));
  const first = lookup(next, jan[0]);
  assert.equal(first.changeRecordedDate, null);
  assert.equal(first.change, 1);
  assert.equal(first.consumption, 11);
  const second = lookup(next, jan[0], 2);
  assert.equal(second.changeRecordedDate, jan[0]);
  assert.equal(second.change, 1);
  assert.equal(second.consumption, 13);
});

test('a conflicting opening operation does not replace or duplicate a closed-year change', () => {
  const old = parse(dec, [{values: [9, 48], operations: {[dec[1]]: 1}}]);
  const parsed = parse([dec[1], ...jan], [{values: [48, 47, 46], operations: {[dec[1]]: 3}}], old);
  assert.deepEqual(Array.from(ledger.compare(old, parsed).openingOperations), ['TEST-A']);
  const next = ledger.applyImport(old, parsed);
  const series = ledger.seriesFor(next, next.calculationInputs[0]);
  assert.equal(series.changes[dec[1]], 1);
  assert.deepEqual(field(next.daily, 'change'), [0, 0]);
  assert.equal(ledger.viewYear(next, '2026').daily[0].change, 1);
  assert.ok(next.sourceIssues.some(i => i.type === 'schema-mismatch' && i.date === jan[0]));
});

test('rejected inferences survive annual rollover and archived views restore the prior decision', () => {
  const base = parse(dec, [{values: [10, 49]}]);
  const old = ledger.recalculate(base, decisions(base, 1, dec[1], {action: 'reject-inference'}), 1);
  assert.equal(old.daily[0].confirmation, 'reject-inference');
  const next = roundTrip(ledger.applyImport(old, parse(jan, [{values: [9, 8]}], old)));
  assert.deepEqual(field(next.daily, 'consumption'), [1, 1]);
  assert.equal(next.daily[0].calculationBaseline, 10);
  assert.deepEqual(Object.keys(next.calculationOverrides), []);
  const snapshot = JSON.stringify(next);
  const past = ledger.viewYear(next, '2026');
  assert.equal(past.daily[0].confirmation, 'reject-inference');
  assert.equal(past.daily[0].change, 0);
  assert.equal(ledger.viewYear(next, '2027'), next);
  assert.throws(() => ledger.viewYear(next, '2025'), /未归档/);
  assert.equal(JSON.stringify(next), snapshot);
});

test('current confirmations bind to the archived inputs and survive a save/reload', () => {
  const old = parse(dec, [{values: [12, 10]}]);
  const current = ledger.applyImport(old, parse(jan, [{values: [48, 46], operations: {[jan[0]]: 1}}], old));
  const overrides = decisions(current, 1, jan[0], {action: 'residual', removedResidual: 3});
  const saved = roundTrip(ledger.recalculate(current, overrides));
  const recalculated = ledger.recalculate(saved);
  assert.equal(recalculated.daily[0].confirmation, 'residual');
  assert.equal(recalculated.daily[0].processConsumption, 9);
  saved.archives[0].calculationInputs[0].samples[0].rawValue = 13;
  const revised = ledger.recalculate(saved);
  assert.equal(revised.daily[0].confirmation, null);
  assert.ok(revised.dataIssues.some(i => i.type === 'stale-confirmation' && i.date === jan[0]));
});

test('configuration changes respect effective dates and historical confirmations', () => {
  const dates = ['2026-04-01', '2026-04-02', '2026-04-03', '2026-04-04'];
  const operations = {[dates[1]]: 1, [dates[3]]: 1};
  const base = parse(dates.slice(0, 3), [{values: [10, 48, 5], operations}]);
  const old = ledger.recalculate(base, decisions(base, 1, dates[1], {action: 'residual', removedResidual: 2}));
  const parsed = parse(dates, [{values: [10, 48, 5, 58], operations, capacity: 60, remains: 6}], old);
  const plan = ledger.compare(old, parsed);
  assert.equal(plan.suggested, dates[3]);
  assert.equal(plan.changes.length, 1);
  const next = roundTrip(ledger.applyImport(old, parsed, {'TEST-A': dates[3]}));
  assert.deepEqual(field(next.daily, 'capacity'), [50, 50, 60]);
  assert.deepEqual(field(next.daily, 'consumption'), [12, 43, 7]);
  assert.equal(next.daily[0].processConsumption, 10);
  assert.equal(ledger.impact(old,next), 0);
  assert.equal(ledger.atDate(next.gases[0], dates[1]).remains, 5);
  assert.equal(ledger.atDate(next.gases[0], dates[3]).remains, 6);
  const backdated = ledger.applyImport(old, parsed, {'TEST-A': dates[1]});
  assert.equal(backdated.daily[0].confirmation, null);
  assert.ok(ledger.impact(old,backdated)>0);
  assert.ok(backdated.dataIssues.some(i => i.type === 'stale-confirmation'));
  for (const badDate of ['2026-02-29', '2026-03-31', '2026-04-05']) {
    assert.throws(() => ledger.applyImport(old, parsed, {'TEST-A': badDate}), /生效日/);
  }
});

test('a smaller cylinder does not invalidate previously valid readings under an older limit', () => {
  const dates = ['2026-04-01', '2026-04-02', '2026-04-03'];
  const old = parse(dates.slice(0, 2), [{values: [48, 47]}]);
  const parsed = parse(dates, [{values: [48, 47, 18], capacity: 20}], old);
  assert.equal(parsed.dataQuality.hardInvalidReadings, 2);
  const next = ledger.applyImport(old, parsed);
  assert.deepEqual(field(next.calculationInputs[0].samples, 'value'), [48, 47, 18]);
  assert.deepEqual(field(next.daily, 'capacity'), [50, 20]);
  assert.equal(next.dataQuality.hardInvalidReadings, 0);
  assert.equal(next.daily[0].consumption, 1);
  assert.equal(next.dataIssues.some(i => i.type === 'invalid-reading'), false);
});

test('a January change of capacity leaves both December and the first January day intact', () => {
  const old = parse(dec, [{values: [10, 48], operations: {[dec[1]]: 1}}]);
  const parsed = parse(jan, [{capacity: 65, values: [6, 63], operations: {[jan[1]]: 1}}], old);
  const next = ledger.applyImport(old, parsed, {'TEST-A': jan[1]});
  assert.deepEqual(field(next.daily, 'capacity'), [50, 65]);
  assert.deepEqual(field(next.daily, 'consumption'), [42, 8]);
  assert.equal(ledger.viewYear(next, '2026').daily[0].consumption, 12);
  assert.throws(() => ledger.applyImport(old, parsed, {'TEST-A': dec[1]}), /生效日/);
});

test('same-year configuration revisions cannot take effect on the archived closing date', () => {
  const old = parse(dec, [{values: [11, 10]}]);
  const cabinet = {values: [48, 47], operations: {[jan[0]]: 1}};
  const current = ledger.applyImport(old, parse(jan, [cabinet], old));
  const revised = parse(jan, [{...cabinet, capacity: 60}], current);
  assert.equal(ledger.compare(current, revised).start, jan[0]);
  assert.throws(() => ledger.applyImport(current, revised, {'TEST-A': dec[1]}), /生效日/);
  const next = roundTrip(ledger.applyImport(current, revised, {'TEST-A': jan[0]}));
  assert.deepEqual(field(next.daily, 'capacity'), [60, 60]);
  assert.deepEqual(field(next.daily, 'consumption'), [22, 1]);
  assert.equal(ledger.viewYear(next, '2026').daily[0].capacity, 50);
});

test('partial recalculation updates one cabinet, preserves other issues and matches a full rebuild', () => {
  const data = parse(dec, [
    {values: [10, 49]}, {id: 'TEST-B', values: [45, 0]},
    {id: 'TEST-C', values: [2, 54], operations: {[dec[1]]: 1}},
  ]);
  const overrides = decisions(data, 1, dec[1], {action: 'reject-inference'});
  const partial = ledger.recalculate(data, overrides, 1);
  const full = ledger.recalculate(data, overrides);
  assert.notEqual(partial.daily[0], data.daily[0]);
  assert.equal(partial.daily[1], data.daily[1]);
  assert.equal(partial.daily[2], data.daily[2]);
  assert.equal(data.daily[0].change, 1);
  assert.equal(partial.daily[0].change, 0);
  assert.deepEqual(partial.daily, full.daily);
  assert.deepEqual(partial.dataQuality, full.dataQuality);
  assert.deepEqual(partial.overview, full.overview);
  assert.deepEqual(field(partial.dataIssues, 'type').sort(), field(full.dataIssues, 'type').sort());
  assert.ok(partial.dataIssues.some(i => i.type === 'negative-balance'));
  assert.ok(partial.dataIssues.some(i => i.type === 'zero-review'));
  roundTrip(partial);
});

test('archive validation rejects duplicate years, nested archives, bad samples, and malformed history', () => {
  const old = parse(dec, [{values: [20, 18]}]);
  const next = ledger.applyImport(old, parse(jan, [{values: [17, 16], capacity: 60}], old));
  for (const corrupt of [
    data => data.archives.push(data.archives[0]),
    data => { data.archives[0].year = '2025'; },
    data => { data.archives[0].archives = []; },
    data => { data.archives[0].daily = []; },
    data => { data.archives[0].calculationInputs[0].samples[1].value = -1; },
    data => { data.gases[0].configHistory[0].capacity = 99; },
    data => {
      for (const gas of [data.gases[0], data.calculationInputs[0].gas]) {
        gas.configHistory[1].effectiveDate = gas.configHistory[0].effectiveDate;
      }
    },
  ]) {
    const copy = roundTrip(next);
    corrupt(copy);
    assert.throws(() => contract.validate(copy), /字段无效/);
  }
  assert.equal(ledger.viewYear(roundTrip(next), '2026').daily[0].consumption, 2);
});

test('a stale table, truncated opening and overlapping year are refused without modifying the source', () => {
  const old = parse(['2026-12-29', ...dec], [{values: [20, 18, 17]}]);
  const snapshot = JSON.stringify(old);
  for (const days of [['2026-12-29', dec[0]], dec, [...dec, jan[0]]]) {
    const parsed = parse(days, [{values: days.map((_, i) => 20 - i)}]);
    assert.throws(() => ledger.applyImport(old, parsed), /旧表|期初|重叠/);
  }
  assert.equal(JSON.stringify(old), snapshot);
});

test('year-end trends follow the new cabinet numbers and remain outside persisted totals', () => {
  const old = parse(dec, [{values:[30, 26]}, {id:'TEST-B',values:[38,35]}]);
  const parsed = parse(jan, [{id:'TEST-B',values:[33,32]}, {values:[25,21]}],old);
  const next = ledger.applyImport(old,parsed);
  assert.deepEqual(field(ledger.previousWeek(next),'consumption'), [3,4]);
  assert.equal(next.daily.length,4);
  const reloaded = ledger.recalculate(roundTrip(next));
  const partial = ledger.recalculate(reloaded,{},2);
  assert.deepEqual(field(ledger.previousWeek(partial),'consumption'), [3,4]);
  assert.equal(ledger.previousWeek(partial)[0].no,1);
  assert.equal(ledger.previousWeek(partial)[0].date,dec[1]);
  assert.equal(partial.overview.latestTotalsByUnit.kg,5);
});

test('a same-year update without opening columns keeps the previous opening operation', () => {
  const old = parse([dec[1],jan[0]],[{values:[10,48],operations:{[dec[1]]:2}}]);
  const parsed = parse(jan,[{values:[48,47]}],old);
  assert.equal(ledger.compare(old,parsed).operations,0);
  const newBook = ledger.applyImport(old,parsed);
  assert.equal(newBook.daily[0].consumption,62);
  assert.equal(newBook.daily[0].change,2);
  const explicit = parse([dec[1],...jan],[{values:[10,48,47]}],newBook);
  assert.equal(ledger.compare(newBook,explicit).operations,1);
});

test('capacity drift history starts at the new configuration date', () => {
  const dates = Array.from({length:14},(_,i)=>'2026-03-'+String(i+1).padStart(2,'0'));
  const old = parse(dates.slice(0,-1),[{values:dates.slice(0,-1).map(()=>48)}]);
  const incoming = parse(dates,[{values:dates.map(()=>48),capacity:44}],old);
  assert.ok(incoming.dataIssues.some(item=>item.type==='capacity-drift'));
  const next = ledger.applyImport(old,incoming);
  assert.equal(next.gases[0].observedFullLevel,44);
  assert.ok(!next.dataIssues.some(item=>item.type==='capacity-drift'));
});

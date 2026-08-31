const test = require('node:test');
const assert = require('node:assert/strict');

test('privacy guard rejects embedded corrections but accepts synthetic fixtures', async () => {
  const {inspectFile} = await import('../scripts/check_release_safety.mjs');
  const literal = JSON.stringify({id: 'TEST-01', date: '2026-01-02', recorded: 49, corrected: 39});
  assert.ok(inspectFile('src/settings.js', literal).length);
  assert.equal(inspectFile('tests/synthetic.cjs', literal).length, 0);
  const registry = JSON.stringify({'TEST-01|2026-01-02': {recorded: 49, corrected: 39}});
  assert.ok(inspectFile('src/registry.js', registry).length);
});

test('privacy guard rejects business snapshots and private configuration files', async () => {
  const {inspectFile} = await import('../scripts/check_release_safety.mjs');
  const fixture = require('./fixtures/snapshot.json');
  assert.ok(inspectFile('assets/snapshot.json', JSON.stringify(fixture)).length);
  assert.equal(inspectFile('tests/fixtures/snapshot.json', JSON.stringify(fixture)).length, 0);
  for (const name of ['.gasreport/state.json', 'reading-corrections.json', 'book.xlsx', '.env', 'state.backup.json']) {
    assert.ok(inspectFile(name, '{}').length, name);
  }
});

test('privacy guard rejects enterprise identifiers without storing real ones', async () => {
  const {inspectFile} = await import('../scripts/check_release_safety.mjs');
  const parameter = ['space', 'Id=', '123456789'].join('');
  assert.ok(inspectFile('src/config.js', parameter).length);
  assert.equal(inspectFile('src/config.js', 'const source = process.env.DINGTALK_URL;').length, 0);
});

test('an empty data entry cannot hide corrections beside empty gas arrays', async () => {
  const {isEmptyTemplate} = await import('../scripts/check_release_safety.mjs');
  const empty = {sourceWorkbook: '', gases: [], daily: [], inventory: []};
  const wrap = data => 'window.GAS_REPORT_DATA = ' + JSON.stringify(data) + ';';
  assert.equal(isEmptyTemplate(wrap(empty)), true);
  assert.equal(isEmptyTemplate(wrap({...empty, dataCorrections: [require('./fixtures/correction.json')]})), false);
  assert.equal(isEmptyTemplate(wrap({...empty, sourceWorkbook: 'private-workbook.xlsx'})), false);
});

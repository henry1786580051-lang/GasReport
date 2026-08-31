const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {GasDataContract} = require('./run_ledger.cjs');
const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/snapshot.json'), 'utf8'));
test('valid synthetic snapshot satisfies the data contract', () => {
  GasDataContract.validate(fixture);
});
for (const item of JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/invalid-snapshots.json'), 'utf8'))) {
  test(`rejects ${item.name}`, () => {
    const data = structuredClone(fixture);
    let parent = data;
    for (const key of item.path.slice(0, -1)) parent = parent[key];
    parent[item.path.at(-1)] = item.value;
    assert.throws(() => GasDataContract.validate(data));
  });
}

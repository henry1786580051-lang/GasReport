const test = require('node:test');
const assert = require('node:assert/strict');
const {GasConsumptionEngine: engine, GasDataContract: contract, GasYearLedger: ledger} = require('./run_ledger.cjs');
const fixture = require('./fixtures/snapshot.json');
const day = '2026-01-02';
const key = 'test-01|' + day;

function legacy() {
  const data = structuredClone(fixture);
  data.algorithmVersion = 5;
  const input = data.calculationInputs[0];
  data.gases[0].latestReading = input.gas.latestReading = 10;
  Object.assign(input.samples[0], {value: 15, rawValue: 15});
  Object.assign(input.samples[1], {value: 10, rawValue: 10});
  Object.assign(data.daily[0], {previousReading: 15, reading: 10, rawReading: 10, consumption: 0});
  data.dataCorrections = [{id: 'TEST-01', date: day, unit: 'kg', recorded: 14.95, corrected: 10}];
  data.calculationOverrides = {[key]: {action: 'baseline-reset', rawReading: 10}};
  return contract.validate(data, {allowLegacy: true});
}

test('v5 migrates a corrected reading and the matching calibration together, exactly once', () => {
  const data = legacy();
  const before = JSON.stringify(data);
  const migrated = contract.validate(ledger.recalculate(data, engine.bindLegacyOverrides(data)));
  assert.equal(JSON.stringify(data), before);
  assert.equal(migrated.algorithmVersion, contract.VERSION);
  const decision = migrated.calculationOverrides[key];
  assert.equal(decision.rawReading, 14.95);
  assert.deepEqual(Array.from(decision.context.samples[1]), [day, 10, 14.95]);
  const saved = JSON.parse(JSON.stringify(migrated));
  for (const result of [migrated, ledger.recalculate(saved, engine.bindLegacyOverrides(saved))]) {
    assert.equal(result.daily[0].confirmation, 'baseline-reset');
    assert.equal(result.daily[0].consumption, 0);
    assert.equal(result.daily[0].baselineAdjustment, -5);
    assert.equal(result.daily[0].rawReading, 14.95);
    assert.equal(result.overview.latestTotalsByUnit.kg, 0);
    assert.equal(result.dataIssues.some(i => i.type === 'stale-confirmation'), false);
  }
});

test('v5 cannot revive a stale decision or rewrite unrelated samples', () => {
  const data = legacy();
  data.calculationOverrides[key].rawReading = 11;
  const result = ledger.recalculate(data, engine.bindLegacyOverrides(data));
  assert.equal(result.daily[0].confirmation, null);
  assert.ok(result.dataIssues.some(i => i.type === 'stale-confirmation'));
  for (const change of [{unit: 'psi'}, {id: 'TEST-02'}, {corrected: 12}]) {
    const other = legacy();
    Object.assign(other.dataCorrections[0], change);
    assert.equal(engine.restoreLegacySamples(other, other.calculationInputs[0])[1].rawValue, 10);
  }
});

test('v6 keeps its saved inputs and decision context even if the correction also matches', () => {
  const data = legacy();
  data.algorithmVersion = 6;
  const input = data.calculationInputs[0];
  const decision = data.calculationOverrides[key];
  decision.context = engine.decisionContext(input.gas, input.samples, input.changes, day, decision);
  const result = ledger.recalculate(data, engine.bindLegacyOverrides(data));
  assert.equal(result.daily[0].rawReading, 10);
  assert.equal(result.daily[0].confirmation, 'baseline-reset');
  assert.equal(result.daily[0].consumption, 0);
  assert.equal(JSON.stringify(result.calculationOverrides), JSON.stringify(data.calculationOverrides));
});

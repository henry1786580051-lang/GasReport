const test = require('node:test');
const assert = require('node:assert/strict');
const {IDBFactory} = require('fake-indexeddb');
const app = require('./run_ledger.cjs');
const fixture = require('./fixtures/snapshot.json');

function environment() {
  return {location: {protocol: 'file:'}, indexedDB: new IDBFactory()};
}

async function corruptCurrent(env) {
  const database = await new Promise((resolve, reject) => {
    const open = env.indexedDB.open('gasreport-private-data', 1);
    open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error);
  });
  await new Promise((resolve, reject) => {
    const transaction = database.transaction('snapshots', 'readwrite');
    transaction.objectStore('snapshots').put({storageVersion: 1, revision: 2, data: {units: null}}, 'current');
    transaction.oncomplete = resolve; transaction.onerror = () => reject(transaction.error);
  });
  database.close();
}

test('file-mode imports survive reopening and reject stale writers', async () => {
  const env = environment();
  const first = app.GasDataStore.createClient(env), second = app.GasDataStore.createClient(env);
  assert.equal((await first.load()).revision, 0);
  assert.equal((await second.load()).revision, 0);
  assert.equal((await first.save(fixture, 0)).revision, 1);
  assert.equal((await second.save({...fixture, sourceWorkbook: 'synthetic-stale.xlsx'}, 0)).conflict, true);
  assert.equal((await second.load()).data.sourceWorkbook, fixture.sourceWorkbook);
});

test('concurrent IndexedDB transactions cannot lose a successful save', async () => {
  const env = environment();
  const first = app.GasDataStore.createClient(env), second = app.GasDataStore.createClient(env);
  const pending = first.save(fixture, 0);
  const other = second.save(fixture, 0);
  const results = [await pending, await other];
  assert.equal(results.filter(result => result.ok).length, 1);
  assert.equal(results.filter(result => result.conflict).length, 1);
  assert.equal((await first.load()).revision, 1);
});

test('IndexedDB recovery restores a validated backup under a new revision', async () => {
  const env = environment(), store = app.GasDataStore.createClient(env);
  await store.save(fixture, 0); await store.save(fixture, 1);
  await corruptCurrent(env);
  const recovered = await store.load();
  assert.ok(recovered.revision > 2);
  assert.equal(recovered.data.sourceWorkbook, fixture.sourceWorkbook);
  assert.ok(recovered.warning);
  assert.equal((await store.save(fixture, recovered.revision)).ok, true);
});

test('IndexedDB recovery without backup still permits import', async () => {
  const env = environment(), store = app.GasDataStore.createClient(env);
  await store.load(); await corruptCurrent(env);
  const recovered = await store.load();
  assert.equal(recovered.data, null);
  assert.equal((await store.save(fixture, recovered.revision)).ok, true);
});

test('native save supplies expected revision and does not mask conflicts', async () => {
  let supplied;
  const store = app.GasDataStore.createClient({__TAURI__: {core: {async invoke(command, args) {
    supplied = {command, args}; throw new Error('REVISION_CONFLICT: changed');
  }}}});
  const result = await store.save(fixture, 4);
  assert.equal(supplied.command, 'save_parsed_data');
  assert.equal(supplied.args.expectedRevision, 4);
  assert.equal(result.conflict, true);
});

test('HTTP store protects JSON reads and never silently retries stale saves', async () => {
  const calls = [];
  const store = app.GasDataStore.createClient({location: {protocol: 'http:'}, async fetch(url, options) {
    calls.push({url, options});
    if (url === '/api/status') return {ok: true, json: async () => ({ok: true, csrfToken: 'synthetic-token'})};
    if (url === '/api/data') return {ok: true, json: async () => ({storageVersion: 1, revision: 4, data: fixture})};
    return {ok: false, status: 409, json: async () => ({ok: false, conflict: true, error: 'changed'})};
  }});
  await store.load();
  const result = await store.save(fixture, 4);
  assert.equal(result.conflict, true);
  assert.equal(calls[0].options.headers['X-GasReport-Request'], '1');
  const saves = calls.filter(call => call.url === '/api/save-data');
  assert.equal(saves.length, 1);
  assert.equal(saves[0].options.headers['X-GasReport-CSRF'], 'synthetic-token');
  assert.equal(JSON.parse(saves[0].options.body).expectedRevision, 4);
});

test('late startup data cannot replace a newly activated snapshot', async () => {
  let resolve;
  app.testUI.setStore({load: () => new Promise(done => { resolve = done; })});
  const pending = app.testUI.loadSavedData();
  app.testUI.activateData({...fixture, sourceWorkbook: 'synthetic-newer.xlsx'});
  resolve({storageVersion: 1, revision: 1, data: fixture});
  assert.equal(await pending, false);
  assert.equal(app.testUI.getState().data.sourceWorkbook, 'synthetic-newer.xlsx');
});

test('malformed loaded data never poisons the live view', async () => {
  app.testUI.activateData(fixture);
  app.testUI.setStore({load: async () => ({storageVersion: 1, revision: 7, data: {...fixture, overview: null}})});
  assert.equal(await app.testUI.loadSavedData(), false);
  assert.equal(app.testUI.getState().data.overview.latestDailyDate, fixture.overview.latestDailyDate);
  app.testUI.activateData(fixture);
});

test('a startup migration conflict loads the winning snapshot, not the stale one', async () => {
  let loads = 0;
  const winner = {...fixture, sourceWorkbook: 'synthetic-winner.xlsx'};
  app.testUI.setStore({
    load: async () => ({storageVersion: 1, revision: ++loads, data: loads === 1 ? {...fixture, algorithmVersion: 5} : winner}),
    save: async () => ({ok: false, conflict: true, error: 'changed'}),
  });
  assert.equal(await app.testUI.loadSavedData(), true);
  assert.equal(loads, 2);
  assert.equal(app.testUI.getState().data.sourceWorkbook, winner.sourceWorkbook);
  assert.equal(app.testUI.getState().revision, 2);
});

test('import waits for initialization before reading a file and always unlocks after failure', async () => {
  let finish, reads = 0;
  app.testUI.setInitialization(new Promise(resolve => { finish = resolve; }));
  const pending = app.testUI.handleExcelFile({name: 'synthetic.xlsx', size: 1, async arrayBuffer() { reads++; throw new Error('injected read failure'); }});
  await Promise.resolve();
  assert.equal(reads, 0);
  finish(); await pending;
  assert.equal(reads, 1);
  assert.equal(app.testUI.getState().busy, false);
  for (const id of ['importButton', 'folderButton', 'refreshButton']) assert.equal(app.testElements.get(id).disabled, false);
  app.testUI.setInitialization(Promise.resolve());
});

test('refresh locks data before fetching and reports source failures accurately', async () => {
  app.location = {protocol: 'http:'};
  let reject;
  app.testUI.setStore({request: () => new Promise((_, fail) => { reject = fail; })});
  const pending = app.testUI.updateFromDownloadDirectory();
  for (let i = 0; i < 8 && !reject; i++) await Promise.resolve();
  assert.equal(app.testUI.getState().busy, true);
  let read = false;
  await app.testUI.handleExcelFile({name: 'synthetic.xlsx', size: 1, async arrayBuffer() { read = true; }});
  assert.equal(read, false);
  reject(new Error('selected source is unavailable'));
  await pending;
  assert.equal(app.testUI.getState().busy, false);
  assert.match(app.testElements.get('sourceMeta').textContent, /selected source is unavailable/);
});

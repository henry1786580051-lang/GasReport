const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const elements = new Map();
const element = () => ({value: '', textContent: '', dataset: {}, disabled: false, hidden: false,
  classList: {toggle() {}, add() {}, remove() {}}, addEventListener() {}, removeAttribute() {},
  setAttribute() {}, append() {}, showModal() {}, close() {}, focus() {}, select() {}});
const document = {getElementById(id) { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); },
  querySelectorAll: () => [], createElement: element, body: element()};
const errors = [];
const context = vm.createContext({window: {setTimeout, clearTimeout}, document, console: {...console, error: (...args) => errors.push(args)}, structuredClone,
  AbortController, TextEncoder, setTimeout, clearTimeout});
for (const name of ['src/vendor/xlsx.full.min.js', 'src/data-contract.js', 'src/data-store.js', 'src/consumption-engine.js', 'src/workbook-import.js', 'src/year-ledger.js', 'src/dashboard.js']) {
  vm.runInContext(fs.readFileSync(path.join(root, name), 'utf8'), context);
}
context.window.XLSX = context.XLSX;
// Git can check out CRLF on Windows; entry-point instrumentation uses LF.
const source = fs.readFileSync(path.join(root, 'src/app.js'), 'utf8').replace(/\r\n/g, '\n');
if (!source.includes('  init();\n})();')) throw new Error('Application entry point changed; update the test harness');
vm.runInContext(source.replace('  init();\n})();', `
  window.testHelpers = [inferredCylinderChange, recordedCylinderChange, adaptiveReadingTolerance];
  window.recalculateLedger = recalculateLedger;
  window.testUI = {newestWorkbook, settlement, averageAvailable, expiryBadge, reviewGroups, confirmedTotal, trendPoint, formatNumber, formatValue, renderUnitCards, renderDailyTable,
    renderAggregateTable, renderYearSummaryTable, readingStatus, statusBadge, gasStatusForDate, gasReadingBadge, renderCylinderStatusTable,
    baselineEpisodesThrough, dataHealthAlerts, crossesConsumptionMonth, crossMonthSummary, openLedgerReview, saveLedgerReview,
    activateData, loadSavedData, handleExcelFile, updateFromDownloadDirectory,
    getState() { return {data: DATA, revision: dataRevision, generation: dataGeneration, busy: dataBusy}; },
    setStore(methods) { Object.assign(dataStore, methods); },
    setInitialization(promise) { initialization = promise; },
    setData(data) { DATA = {...createEmptyData(), ...data}; updateDerivedState(); state.unit = DATA.units[0]; }
  };
})();`), context);
module.exports = context.window;
module.exports.testElements = elements;
module.exports.testErrors = errors;
if (require.main === module) {
const request = JSON.parse(fs.readFileSync(0, 'utf8'));
if (request.sheets) {
  const workbook = context.XLSX.utils.book_new();
  for (const [name, rows] of Object.entries(request.sheets)) context.XLSX.utils.book_append_sheet(workbook, context.XLSX.utils.aoa_to_sheet(rows), name);
  try {
    process.stdout.write(JSON.stringify(context.window.GasReportParser.buildDataFromWorkbook(workbook, 'synthetic.xlsx', request.overrides || {}, request.corrections || [])));
  } catch (error) { process.stdout.write(JSON.stringify({error: error.message})); }
} else if (request.workbook) {
  const workbook = context.XLSX.read(fs.readFileSync(request.workbook), {type: 'buffer', cellDates: true});
  const data = context.window.GasReportParser.buildDataFromWorkbook(workbook, path.basename(request.workbook), request.overrides || {}, request.corrections || []);
  process.stdout.write(JSON.stringify(data));
} else {
  const output = request.cases.map(item => context.window.GasConsumptionEngine.reconcileSeries(
    item.gas, item.samples, item.changes || {}, context.window.testHelpers, item.overrides || {}));
  process.stdout.write(JSON.stringify(output));
}
}

(function (root) {
  "use strict";
  const parser = root.GasReportParser;
  const {normalizedId, GAS_MONITORING_RULES, readingStatus, confirmedTotal} = parser;
  const {VERSION, isDate} = root.GasDataContract;
  const {decisionContext, reconcileSeries} = root.GasConsumptionEngine;
  const helpers = [parser.inferredCylinderChange, parser.recordedCylinderChange, parser.adaptiveReadingTolerance];
  // Derive the opening trend from the same replay as the balance. Never persist
  // old daily rows, or include them in the current year's totals.
  const tails = new WeakMap();
  const previousWeek = data => tails.get(data) || [];
  const yearOf = data => data?.readingDateRange?.end?.slice(0, 4);
  const key = gas => normalizedId(gas.id);
  const byGas = data => new Map((data?.calculationInputs || []).map(input => [key(input.gas),input]));
  const compatible = (a,b) => a && a.unit === b.unit && a.measurementMode === b.measurementMode;
  const sameOpening = (first,last) => first.rawValue == null || first.rawValue === last.rawValue ||
    (first.value != null && first.value === last.value);
  const fields = ["capacity","remains","capacityUnit","switchUnit","unit","measurementMode","monitoringMode"];
  const config = (gas,effectiveDate,sourceWorkbook) => ({effectiveDate,...(sourceWorkbook ? {sourceWorkbook} : {}),...Object.fromEntries(fields.map(k=>[k,gas[k]]))});
  const different = (a,b) => fields.some(k=>a[k] !== b[k]);
  const versions = (gas,day,source) => gas.configHistory || [config(gas,day,source)];
  const after = day => new Date(Date.parse(day) + 86400000).toISOString().slice(0,10);
  const atDate = (gas,day) => gas.configHistory?.filter(v=>v.effectiveDate <= day).at(-1) || gas.configHistory?.[0] || gas;

  function archive(data) {
    // Store raw inputs once per year. Daily rows and engine diagnostics are rebuildable.
    const {archives, daily, dataIssues, ...raw} = data;
    return {...raw,year:yearOf(data)};
  }

  function compare(previous, next) {
    const end = previous?.readingDateRange?.end;
    if (!end) return null;
    const span = next.readingDateRange;
    const rollover = yearOf(previous) !== yearOf(next);
    if (span.end < end) throw new Error("旧表截止 " + span.end + "，已保留 " + end + " 数据");
    if (!rollover && span.start > previous.readingDateRange.start) throw new Error("新表缺少期初记录，请导入完整年度表");
    if (rollover && span.start < end) throw new Error("新表与旧年重叠，请以旧年末日为期初");
    const before = byGas(previous), changes = [], added = [], disconnected = [], openingOperations = [];
    let readings = 0, operations = 0, carry = 0;
    for (const input of next.calculationInputs) {
      const {gas,samples} = input;
      const old = before.get(key(gas));
      before.delete(key(gas));
      if (!old) { added.push(gas.id); continue; }
      if (!compatible(old.gas,gas)) { disconnected.push(gas.id); continue; }
      if (different(old.gas,gas)) changes.push({id:gas.id, from:old.gas, to:gas});
      if (rollover) {
        const first = samples[0], last = old.samples.at(-1);
        if (input.changes[first.date] && input.changes[first.date] !== old.changes[first.date]) openingOperations.push(gas.id);
        if (first.date === end && sameOpening(first,last)) carry++;
        else disconnected.push(gas.id);
      } else {
        const raw = new Map(samples.map(s=>[s.date,s.rawValue]));
        readings += old.samples.filter(s=>raw.get(s.date)!==s.rawValue).length;
        operations += [...new Set([...Object.keys(old.changes),...Object.keys(input.changes)])]
          .filter(day=>day<=end && old.changes[day] !== input.changes[day]).length;
      }
    }
    const start = rollover || previous.archives?.some(entry=>entry.readingDateRange.end===span.start) ? span.dailyStart : span.start;
    const suggested = rollover ? span.dailyStart : end < span.end ? after(end) : "";
    const removed = [...before.values()].map(v=>v.gas.id);
    return {rollover,carry,openingOperations,changes,added,removed,readings,operations,disconnected,start,suggested,
      review: Boolean(rollover || changes.length || added.length || removed.length || disconnected.length || readings || operations)};
  }

  function impact(previous,next) {
    const before = new Map(previous.daily.map(row=>[key(row)+"|"+row.date,row]));
    let changed = 0;
    for (const row of next.daily) {
      const old = before.get(key(row)+"|"+row.date);
      if (old && (old.unit !== row.unit || old.consumption !== row.consumption ||
          old.processConsumption !== row.processConsumption || old.change !== row.change ||
          old.confirmation !== row.confirmation)) changed++;
    }
    return changed;
  }

  // Rebuild a contiguous series without ever adding archived daily amounts to this year.
  function seriesFor(data, input, overrides = data.calculationOverrides) {
    let {gas,samples,changes} = input;
    let history = versions(gas, data.readingDateRange.dailyStart || samples[0].date);
    for (const past of [...(data.archives || [])].sort((a,b)=>b.year.localeCompare(a.year))) {
      if (past.readingDateRange.end !== samples[0].date) break;
      const older = past.calculationInputs.find(entry=>key(entry.gas)===key(gas));
      if (!compatible(older?.gas,gas) || older.samples.at(-1).value !== samples[0].value ||
          !sameOpening(samples[0],older.samples.at(-1))) break;
      const boundary = samples[0].date;
      samples = [...older.samples,...samples.slice(1)];
      changes = {...Object.fromEntries(Object.entries(older.changes).filter(([day])=>day<=boundary)),...Object.fromEntries(Object.entries(changes).filter(([day])=>day>boundary))};
      overrides = {...Object.fromEntries(Object.entries(past.calculationOverrides).filter(([k])=>k.split("|")[1]<=boundary)),...Object.fromEntries(Object.entries(overrides || {}).filter(([k])=>k.split("|")[1]>boundary))};
      const active = history.filter(v=>v.effectiveDate>boundary);
      // An older snapshot may describe the new model as effective on the opening
      // day. Preserve the archived model there and apply the new one after it.
      const openingModel = history.filter(v=>v.effectiveDate<=boundary).at(-1);
      if (openingModel && different(older.gas,openingModel) && active[0]?.effectiveDate!==after(boundary)) {
        active.unshift({...openingModel,effectiveDate:after(boundary)});
      }
      history = [...versions(older.gas,older.samples[0].date),...active];
      history = history.filter((entry,i)=>!i || different(history[i-1],entry));
      gas = {...gas,configHistory:history};
    }
    return {gas,samples,changes,overrides};
  }

  function contextFor(data,input,day,decision,overrides) {
    const series = seriesFor(data,input,overrides);
    return decisionContext(series.gas,series.samples,series.changes,day,decision,series.overrides);
  }

  function recalculate(data, overrides = data.calculationOverrides, changedNo = null) {
    if (!Array.isArray(data.calculationInputs)) throw new Error("缺少核对依据，请重新导入");
    const partial = changedNo !== null && data.algorithmVersion === VERSION && data.daily?.length;
    const next = {...data,algorithmVersion:VERSION,calculationOverrides:overrides,daily:[],
      overview:{...data.overview},dataQuality:{...data.dataQuality},gases:data.gases.map(g=>({...g})),
      calculationInputs:data.calculationInputs.slice(),dataIssues:[...(data.sourceIssues || [])]};
    const tail = partial ? previousWeek(data).filter(row=>row.no!==changedNo) : [];
    const unchanged = new Map();
    if (partial) {
      for (const row of data.daily) {
        if (!unchanged.has(row.no)) unchanged.set(row.no,[]);
        unchanged.get(row.no).push(row);
      }
      const derived = new Set(["negative-balance","zero-review","reading-spike","baseline-review","fill-review",
        "meter-reset","stale-confirmation","unmatched-change-record"]);
      next.dataIssues.push(...data.dataIssues.filter(item=>item.no!==changedNo && derived.has(item.type)));
    }
    for (const [index,entry] of data.calculationInputs.entries()) {
      if (partial && entry.gas.no!==changedNo) {
        next.daily.push(...unchanged.get(entry.gas.no));
        continue;
      }
      const input = {...entry,gas:{...entry.gas}};
      next.calculationInputs[index] = input;
      const gas = next.gases.find(g=>g.no===input.gas.no);
      const rule = GAS_MONITORING_RULES[key(input.gas)] || null;
      if (rule) {
        Object.assign(input.gas,{monitoringMode:rule.mode,remains:rule.switchThreshold,capacityUnit:rule.capacityUnit,switchUnit:rule.switchUnit});
        Object.assign(gas,input.gas);
      }
      input.samples = root.GasConsumptionEngine.restoreLegacySamples(data,input);
      const series = seriesFor(next,input,overrides);
      const ledger = reconcileSeries(series.gas,series.samples,series.changes,helpers,series.overrides);
      const first = input.samples[1].date;
      const cutoff = new Date(Date.parse(first) - 6 * 86400000).toISOString().slice(0,10);
      for (const row of ledger.rows) {
        if (row.date>=first) next.daily.push(row);
        else if (row.date>=cutoff) tail.push(row);
      }
      next.dataIssues.push(...ledger.issues.filter(item=>item.date>=first));
      gas.noiseTolerance = ledger.noiseTolerance;
      gas.latestStatus = readingStatus(gas.latestReading,gas.capacity,gas.remains,rule,gas);
    }
    const latest = next.daily.filter(row=>row.date===next.readingDateRange.end);
    next.overview.latestTotalsByUnit = Object.fromEntries(next.units.map(unit=>[unit,confirmedTotal(latest.filter(row=>row.unit===unit))]));
    next.overview.switchWatchCount = next.gases.filter(gas=>["critical","warning"].includes(gas.latestStatus.status)).length;
    Object.assign(next.dataQuality,{
      dailyRows:next.daily.length,
      negativeConsumptionRows:next.daily.filter(row=>row.consumption<0).length,
      missingConsumptionRows:next.daily.filter(row=>row.consumption===null).length,
      reboundAdjustedRows:next.daily.filter(row=>row.reboundAdjustment>0).length,
      significantReboundRows:next.daily.filter(row=>row.reboundAdjustment>=row.noiseTolerance && row.reboundAdjustment>0).length,
      fluctuationHeldRows:next.daily.filter(row=>["rebound-held","depletion-held"].includes(row.riseStatus)).length,
      unmatchedChangeRecords:next.dataIssues.filter(item=>item.type==="unmatched-change-record").length,
      schemaMismatchRows:next.dataIssues.filter(item=>item.type==="schema-mismatch").length,
      hardInvalidReadings:next.dataIssues.filter(item=>item.type==="invalid-reading").length,
      missingStatusRows:next.gases.filter(gas=>gas.latestStatus.status==="none").length,
    });
    tails.set(next,tail);
    return next;
  }

  function applyImport(previous,parsed,dates={}) {
    const plan = compare(previous,parsed);
    if (!plan) return parsed;
    const {rollover} = plan;
    const archives = [...(previous.archives || [])];
    if (rollover) archives.push(archive(previous));
    const next = {...parsed,archives,gases:parsed.gases.map(g=>({...g})),
      sourceIssues:parsed.sourceIssues.slice(),calculationOverrides:rollover ? {} : parsed.calculationOverrides};
    const old = byGas(previous);
    const prior = archives.find(item=>item.readingDateRange.end === next.readingDateRange.start);
    const closing = byGas(prior);
    next.calculationInputs = parsed.calculationInputs.map(item=>{
      const gas = next.gases.find(g=>g.no===item.gas.no);
      const input = {...item,gas:{...item.gas},samples:item.samples.slice()};
      const before = old.get(key(gas))?.gas;
      const last = closing.get(key(gas));
      if (compatible(last?.gas,gas)) {
        const opening = input.samples[0], close = last.samples.at(-1);
        if (sameOpening(opening,close)) {
          input.samples[0] = {...close};
          next.sourceIssues = next.sourceIssues.filter(x=>!(x.no===gas.no && x.date===opening.date && x.type==="invalid-reading"));
        } else {
          next.sourceIssues.push({type:"schema-mismatch",severity:"warning",id:gas.id,no:gas.no,unit:gas.unit,
            date:next.readingDateRange.dailyStart,message:"期初与上年末不符，按新表建立基准"});
        }
      }
      if (last && item.changes[input.samples[0].date] && item.changes[input.samples[0].date] !== last.changes[input.samples[0].date]) {
        next.sourceIssues.push({type:"schema-mismatch",severity:"warning",id:gas.id,no:gas.no,unit:gas.unit,
          date:next.readingDateRange.dailyStart,message:"期初操作与归档不符，沿用上年登记"});
      }
      if (compatible(before,gas)) {
        let history = rollover ? undefined : before.configHistory;
        if (different(before,gas)) {
          const day = dates[key(gas)] || plan.suggested;
          if (!isDate(day) || day<plan.start || day>parsed.readingDateRange.end) throw new Error(gas.id+" 生效日无效");
          const earlier = rollover ? [config(before,parsed.readingDateRange.start,previous.sourceWorkbook)] : versions(before,previous.readingDateRange.start,previous.sourceWorkbook);
          history = [...earlier.filter(entry=>entry.effectiveDate<day),config(gas,day,parsed.sourceWorkbook)];
        }
        if (history && history.length) {
          gas.configHistory = input.gas.configHistory = history;
          // Hard limits must be evaluated against the model in force on each reading day.
          next.sourceIssues = next.sourceIssues.filter(x=>!(x.no===gas.no && x.type==="invalid-reading"));
          const corrections = new Map(next.dataCorrections.filter(c=>key(c)===key(gas)).map(c=>[c.date,c]));
          input.samples = input.samples.map(s=>{
            if (compatible(last?.gas,gas) && s.date===next.readingDateRange.start) return s;
            const cfg = atDate(gas,s.date), correction = corrections.get(s.date);
            const reading = correction?.applied ? correction.corrected : s.rawValue;
            const reason = parser.hardReadingIssue(reading,gas.unit,cfg.capacity,cfg.capacityUnit,GAS_MONITORING_RULES[key(gas)]);
            if (reason) next.sourceIssues.push({type:"invalid-reading",severity:"critical",id:gas.id,no:gas.no,unit:gas.unit,
              date:s.date,reading,message:reason});
            return {...s,value:reason ? null : reading};
          });
          // A change in nominal size ends the preceding high-reading sample set.
          const activeValues = input.samples.filter(s=>s.date>=history.at(-1).effectiveDate).map(s=>s.value);
          next.sourceIssues = next.sourceIssues.filter(x=>!(x.no===gas.no && x.type==="capacity-drift"));
          gas.observedFullLevel = input.gas.observedFullLevel = parser.fullLevel(gas,activeValues,next.sourceIssues);
        }
      }
      return input;
    });
    const result = recalculate(next);
    root.GasDataContract.validate(result);
    return result;
  }

  function viewYear(data,year) {
    if (year===yearOf(data)) return data;
    const saved = data.archives?.find(entry=>entry.year===year);
    if (!saved) throw new Error("年度未归档");
    const result = recalculate({...saved, archives:data.archives.filter(item=>item.year<year)});
    root.GasDataContract.validate(result);
    return result;
  }

  root.GasYearLedger = {yearOf,previousWeek,impact,compare,applyImport,viewYear,atDate,recalculate,contextFor,seriesFor};
})(window);

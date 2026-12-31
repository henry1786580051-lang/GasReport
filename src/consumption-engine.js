(function (root) {
  "use strict";
  const q = (value) => value === null || value === undefined ? null : Math.round(value * 1e6) / 1e6;
  function insertPositive(sorted, value) {
    let low = 0, high = sorted.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (sorted[mid] <= value) low = mid + 1;
      else high = mid;
    }
    sorted.splice(low, 0, value);
  }

  const canonicalId = value => String(value).toUpperCase().replace(/％/g, "%").replace(/\s+/g, "");
  const calendarDays = (end, start) => (Date.parse(end) - Date.parse(start)) / 86400000;
  function configurationAt(gas, day) {
    const versions = gas.configHistory || [];
    let config = versions[0] || gas;
    for (const version of versions) {
      if (version.effectiveDate > day) break;
      config = version;
    }
    return config;
  }
  function modelValues(config) {
    return [config.unit.toLowerCase(), (config.capacityUnit || config.unit).toLowerCase(),
      (config.switchUnit || config.unit).toLowerCase(), config.capacity ?? null, config.remains ?? null,
      config.monitoringMode || "standard", config.measurementMode || "depleting-inventory"];
  }
  function modelThrough(gas, first, through) {
    // Retain the v1 representation for a single configuration. Future versions
    // must not invalidate a decision about an earlier, unchanged interval.
    let active = modelValues(configurationAt(gas, first));
    const model = [canonicalId(gas.id), ...active];
    for (const version of gas.configHistory || []) {
      if (version.effectiveDate <= first || version.effectiveDate > through) continue;
      const next = modelValues(version);
      if (next.some((v, i) => v !== active[i])) model.push([version.effectiveDate, ...next]);
      active = next;
    }
    return model;
  }
  function decisionContext(gas, samples, changes, day, decision = {}, overrides = {}) {
    if (decision.eventDate != null && typeof decision.eventDate !== "string") return null;
    const through = decision.eventDate && decision.eventDate > day ? decision.eventDate : day;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(through) || !Number.isFinite(Date.parse(`${through}T00:00:00Z`))) return null;
    const horizon = through.endsWith("-12-31") ? through : new Date(Date.parse(`${through}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
    return {
      version: 1,
      model: modelThrough(gas, samples[0]?.date || through, through),
      samples: samples.filter(sample => sample.date <= through).map(sample => [sample.date, q(sample.value), q(sample.rawValue === undefined ? sample.value : sample.rawValue)]),
      changes: Object.entries(changes).filter(([date]) => date <= horizon).sort(([a], [b]) => a.localeCompare(b)),
      decisions: Object.entries(overrides).filter(([key]) => {
        const [id, date] = key.split("|"); return canonicalId(id) === canonicalId(gas.id) && date < day;
      }).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => [key.split("|")[1], value.action,
        value.rawReading ?? null, value.removedResidual ?? null, value.eventDate ?? null, value.quantity ?? null]),
    };
  }
  const sameContext = (a, b) => Boolean(a && b && a.version === b.version &&
    ["model", "samples", "changes", "decisions"].every(key => JSON.stringify(a[key]) === JSON.stringify(b[key])));

  function restoreLegacySamples(data, input) {
    if (data.algorithmVersion !== 5) return input.samples;
    const corrections = new Map();
    for (const correction of data.dataCorrections || []) {
      if (canonicalId(correction.id) === canonicalId(input.gas.id) && correction.unit === input.gas.unit &&
          !corrections.has(correction.date)) corrections.set(correction.date, correction);
    }
    return input.samples.map(sample => {
      const correction = corrections.get(sample.date);
      return correction && sample.value === correction.corrected && sample.rawValue === correction.corrected
        ? {...sample, rawValue: correction.recorded} : sample;
    });
  }

  function bindLegacyOverrides(data) {
    const overrides = structuredClone(data.calculationOverrides || {});
    if (data.algorithmVersion !== 5) return overrides;
    const byKey = new Map(Object.entries(overrides).map(([key, decision]) => [canonicalId(key), decision]));
    for (const input of data.calculationInputs || []) {
      const samples = restoreLegacySamples(data, input);
      // Only decisions matching the saved v5 inputs may migrate. Walk in date
      // order so later contexts also contain the restored earlier decisions.
      for (const [index, old] of input.samples.entries()) {
        const decision = byKey.get(`${canonicalId(input.gas.id)}|${old.date}`);
        if (!decision || decision.context || decision.rawReading !== (old.rawValue === undefined ? old.value : old.rawValue)) continue;
        const restored = samples[index];
        decision.rawReading = restored.rawValue === undefined ? restored.value : restored.rawValue;
        decision.context = decisionContext(input.gas, samples, input.changes, old.date, decision, overrides);
      }
    }
    return overrides;
  }

  function reconcileSeries(gas, samples, changes, helpers, overrides = {}) {
    const [inferred, recorded, tolerance] = helpers;
    const configs = samples.map(sample => configurationAt(gas, sample.date));
    const byDate = new Map(samples.map((sample, index) => [sample.date, index]));
    const rows = [], issues = [], history = [], usedRecords = new Set();
    let baseline = null, baselineDate = null, lastValid = null, pendingSpike = null, driftDays = 0, lastNoise = 0;
    let pendingFillDate = null;
    const rapidDrops = [], positive = [];
    const issue = (type, date, message, reading = null, extra = {}) => {
      issues.push({ type, severity: "warning", no: gas.no, id: gas.id, date, unit: configurationAt(gas, date).unit, message, reading, ...extra });
    };

    const validOverrides = new Map(), manualChanges = new Map(), reservedRecords = new Set();
    const decisionsByDay = new Map(Object.entries(overrides).filter(([key]) => canonicalId(key.split("|")[0]) === canonicalId(gas.id)).map(([key, value]) => [key.split("|")[1], value]));
    for (const sample of samples) {
      const decision = decisionsByDay.get(sample.date);
      if (!decision) continue;
      const raw = sample.rawValue === undefined ? sample.value : sample.rawValue;
      const context = decisionContext(gas, samples, changes, sample.date, decision, overrides);
      if (decision.rawReading !== raw || !sameContext(decision.context, context)) {
        issue("stale-confirmation", sample.date, "源读数、单位或计算依据已变化，旧核对未应用，请重新核对。", raw);
        continue;
      }
      validOverrides.set(sample.date, decision);
      if (!["confirm-change", "reject-change"].includes(decision.action)) continue;
      if (!changes[sample.date]) {
        validOverrides.delete(sample.date);
        issue("stale-confirmation", sample.date, "原操作记录已不存在，旧操作核对未应用。", raw);
      } else if (decision.action === "reject-change") {
        usedRecords.add(sample.date); reservedRecords.add(sample.date);
      } else if (Number.isInteger(decision.quantity) && decision.quantity > 0 && byDate.get(decision.eventDate) > 0) {
        if (manualChanges.has(decision.eventDate)) {
          validOverrides.delete(sample.date);
          issue("stale-confirmation", sample.date, "同日存在重复的换瓶核对，请先撤销重复记录。", raw);
          continue;
        }
        const eventIndex = byDate.get(decision.eventDate), recordIndex = byDate.get(sample.date);
        const resetAt = i => {
          if (i <= 0 || i >= samples.length || Math.abs(calendarDays(samples[i].date, sample.date)) > 1 ||
              samples[i].date.slice(0, 4) > sample.date.slice(0, 4)) return false;
          const [unit, capacityUnit, switchUnit, capacity, remains, monitoring] = modelValues(configs[i]);
          return monitoring !== "pressure-meter" && unit === capacityUnit && inferred(samples[i - 1].value, samples[i].value, capacity, unit === switchUnit ? remains : null);
        };
        // A moved record must not add a cylinder beside the same observed reset.
        if ((configs[eventIndex].measurementMode || "depleting-inventory") === "depleting-inventory" && !resetAt(eventIndex) && [recordIndex - 1, recordIndex, recordIndex + 1].some(i => i !== eventIndex && resetAt(i))) {
          validOverrides.delete(sample.date);
          issue("stale-confirmation", sample.date, "确认的换瓶日期与附近的读数重置不一致，未另计一次换瓶，请核对实际发生日期。", raw);
          continue;
        }
        manualChanges.set(decision.eventDate, {...decision, recordDate: sample.date});
        reservedRecords.add(sample.date);
      } else {
        validOverrides.delete(sample.date);
        issue("stale-confirmation", sample.date, "换瓶核对的数量或日期无效，请重新核对。", raw);
      }
    }

    for (let index = 0; index < samples.length; index += 1) {
      const sample = samples[index], day = sample.date;
      const config = configs[index], prior = configs[index - 1];
      const {unit, capacity} = config;
      const [dimension, capacityUnit, switchUnit, , threshold, monitoring, mode] = modelValues(config);
      const remains = switchUnit === dimension ? threshold : null;
      const pressureOnly = monitoring === "pressure-meter";
      const toleranceCapacity = capacityUnit === dimension ? capacity : null;
      const rule = pressureOnly ? {mode: "pressure-meter"} : null;
      if (prior && prior !== config) {
        const before = modelValues(prior);
        if (modelValues(config).some((v, i) => v !== before[i])) {
          history.length = 0; positive.length = 0; pendingSpike = null; rapidDrops.length = 0; driftDays = 0;
          if (dimension !== before[0] || monitoring !== before[5] || mode !== before[6]) {
            baseline = null; baselineDate = null; lastValid = null; pendingFillDate = null;
          }
        }
      }
      let current = q(sample.value);
      const raw = sample.rawValue === undefined ? sample.value : sample.rawValue;
      let override = validOverrides.get(day) || {};
      let action = override.action;
      let appliedAction = null;
      const past = history;
      const noise = q(tolerance(unit, toleranceCapacity, baseline, past, new Set(past.filter(s => s.change).map(s => s.date))));
      lastNoise = noise;
      let observed = pressureOnly ? null : toleranceCapacity;
      if (!pressureOnly && toleranceCapacity && positive.length >= 10 && positive.at(-10) > capacity * 1.05) {
        const position = (positive.length - 1) * .95;
        const low = Math.floor(position), high = Math.min(low + 1, positive.length - 1);
        const p95 = positive[low] + (positive[high] - positive[low]) * (position - low);
        if (p95 > capacity && p95 <= capacity * 1.25) observed = q(p95);
      }
      const previous = lastValid, previousDay = index ? samples[index - 1].date : day;
      const directPrevious = index ? samples[index - 1].value : null;
      const consecutive = calendarDays(day, previousDay) === 1;
      if (!consecutive || current === null) { pendingSpike = null; rapidDrops.length = 0; }
      const oldBaseline = baseline, periodStart = baselineDate || previousDay;
      const rawDelta = previous === null || current === null ? null : q(Math.max(mode === "cumulative-meter" ? current - previous : previous - current, 0));
      let consumption = null, change = 0, source = "missing-or-invalid-reading", calcMode = "normal";
      let quality = "confirmed", riseStatus = "none", pending = 0, removed = null;
      let process = null, recordedDay = null, offset = null, manualRecordDate = null;
      let signedBalance = null, relatedFillDate = null;
      const manual = manualChanges.get(day);
      const zeroSuspect = mode === "depleting-inventory" && current === 0 && previous !== null &&
        previous >= (toleranceCapacity && !pressureOnly ? toleranceCapacity * .25 : Math.max(noise * 10, 1));

      if (current === null) {
        quality = "missing";
        if (mode === "liquid-inventory" && changes[day]) {
          change = changes[day]; recordedDay = day; offset = 0; calcMode = "liquid-fill"; usedRecords.add(day);
        }
      } else if (zeroSuspect && action !== "accept-reading") {
        pendingSpike = null; rapidDrops.length = 0;
        quality = "review";
        source = "zero-quarantined";
        issue("zero-review", day, "高余量后出现零值，未计入耗减或作为换瓶依据。请核对停用、仪表或抄表状态。", raw);
      } else if (mode === "liquid-inventory") {
        change = q(changes[day] || 0);
        const intervalFill = Object.entries(changes).reduce((sum, [date, value]) => sum + (periodStart < date && date <= day ? value : 0), 0);
        signedBalance = previous === null ? null : q(previous + intervalFill - current);
        consumption = signedBalance;
        if (previous === null) quality = "missing";
        if (change) { recordedDay = day; offset = 0; usedRecords.add(day); }
        source = "liquid-inventory-balance";
        calcMode = "liquid-fill";
        relatedFillDate = pendingFillDate;
        pendingFillDate = null;
        if (signedBalance !== null && signedBalance < 0) {
          consumption = null;
          quality = "review";
          pendingFillDate = day;
          issue("fill-review", day, "库存平衡为负值，需核对充装量及日期。", raw, {signedBalance, relatedFillDate});
        } else if (relatedFillDate) {
          consumption = null; quality = "review"; source = "fill-followup";
          issue("fill-review", day, "前次库存平衡为负值，本段耗减暂不确认，请一并核对读数和充装记录。", raw, {signedBalance, relatedFillDate});
        }
        process = consumption;
        baseline = current; baselineDate = day;
      } else if (mode === "cumulative-meter") {
        if (previous !== null && current >= previous) {
          consumption = q(current - previous);
          source = "cumulative-meter-delta";
        } else {
          source = "cumulative-meter-reset";
          quality = "review";
          if (index) issue("meter-reset", day, "累计读数回退或基准缺失，需确认清零或回卷。", raw);
        }
        process = consumption;
        baseline = current; baselineDate = day;
      } else {
        const activated = previous === 0 && !positive.length;
        const changeSignal = !activated && inferred(previous, current, observed, remains, rule);
        for (const candidate of [day, previousDay, samples[index + 1]?.date]) {
          if (manual && previous !== null) break;
          const value = changes[candidate] || 0;
          if (!value || usedRecords.has(candidate) || reservedRecords.has(candidate) || value < 0 || !Number.isInteger(value)) continue;
          if (Math.abs(calendarDays(day, candidate)) > 1 || candidate.slice(0, 4) > day.slice(0, 4)) continue;
          const pendingReset = pendingSpike !== null && recorded(pendingSpike, current, observed, remains, rule);
          if ((candidate === day && recorded(previous, current, observed, remains, rule)) || (candidate !== day && changeSignal) || pendingReset) {
            change = value; recordedDay = candidate; offset = calendarDays(day, candidate);
            usedRecords.add(candidate);
            break;
          }
        }
        if (manual && previous !== null) {
          change = manual.quantity; recordedDay = manual.recordDate; manualRecordDate = manual.recordDate;
          offset = calendarDays(day, recordedDay); usedRecords.add(recordedDay);
        } else if (!change && changeSignal && action !== "reject-inference") change = 1;
        const rejected = action === "reject-inference" && !change && changeSignal;
        if (change && action === "baseline-reset") {
          action = null; override = {};
          issue("stale-confirmation", day, "本日存在换瓶证据，旧校准确认未应用，请重新核对。", raw);
        }
        const deltas = [];
        for (let i = 1; i < past.length; i += 1) {
          if (!past[i].change) deltas.push(past[i].dailyDelta);
        }
        deltas.sort((a, b) => a - b);
        const middle = Math.floor(deltas.length / 2);
        const typical = !deltas.length ? 0 : deltas.length % 2 ? deltas[middle] : (deltas[middle - 1] + deltas[middle]) / 2;
        const p90 = deltas.length ? deltas[Math.floor((deltas.length - 1) * .9)] : 0;
        const spikeLimit = Math.max(noise * 4, typical * 6, p90 * 3, unit.toLowerCase() === "psi" ? 25 : .5);
        let spike = !change && previous !== null && past.length >= 10 && Math.abs(current - previous) > q(spikeLimit);
        // A single jump, a rebound, or two arbitrary drops cannot establish a
        // new consumption rate. Require three comparable consecutive declines.
        const drop = directPrevious === null ? null : q(directPrevious - current);
        if (spike && consecutive && !rejected && current > 0 && current < previous &&
            (q(directPrevious) === previous || q(directPrevious) === pendingSpike) &&
            drop > q(spikeLimit) && drop <= (observed || previous) * .25) {
          rapidDrops.push(drop);
          if (rapidDrops.length > 3) rapidDrops.shift();
        } else rapidDrops.length = 0;
        const sustained = rapidDrops.length === 3 && Math.max(...rapidDrops) <= Math.min(...rapidDrops) * 2;
        if (sustained || (pendingSpike !== null && Math.abs(current - pendingSpike) <= q(spikeLimit))) { pendingSpike = null; spike = false; }
        else if (!spike) pendingSpike = null;
        if (rejected) {
          quality = "review"; source = "rejected-inference"; appliedAction = action; pendingSpike = null;
        } else if (action === "baseline-reset" && !change) {
          rapidDrops.length = 0;
          consumption = 0; process = 0; baseline = current; baselineDate = day;
          source = "confirmed-baseline-reset"; driftDays = 0; pendingSpike = null;
          change = 0; recordedDay = null; offset = null;
          appliedAction = "baseline-reset";
        } else if (spike && action !== "accept-reading") {
          quality = "review"; source = "spike-pending"; pendingSpike = current;
          issue("reading-spike", day, "读数偏离该仪表近期变化幅度，暂不改变计算基线；后续读数用于区间确认。", raw);
        } else if (change && !pressureOnly && toleranceCapacity) {
          // P95 can corroborate a reset, but cannot determine the amount added.
          signedBalance = q((baseline ?? previous) + change * toleranceCapacity - current);
          consumption = signedBalance;
          source = recordedDay ? "confirmed-cylinder-balance" : "inferred-cylinder-balance";
          calcMode = recordedDay ? "cylinder-change" : "inferred-cylinder-change";
          if (signedBalance < 0) {
            source = "negative-balance"; quality = "review"; consumption = null;
            issue("negative-balance", day, "换瓶后库存平衡为负值，请核对满瓶值、换瓶数量和读数。", raw, {signedBalance});
          }
          const suppliedResidual = override.removedResidual;
          if (consumption !== null && action === "residual" && Number.isFinite(suppliedResidual) && suppliedResidual >= 0 && suppliedResidual <= consumption) {
            removed = q(suppliedResidual); process = q(consumption - removed);
            appliedAction = "residual";
          }
          if (manual && consumption !== null) {
            appliedAction = "confirm-change";
            if (Number.isFinite(manual.removedResidual) && manual.removedResidual >= 0 && manual.removedResidual <= consumption) {
              removed = q(manual.removedResidual); process = q(consumption - removed);
            } else if (manual.removedResidual !== undefined && manual.removedResidual !== null) {
              appliedAction = null;
              issue("stale-confirmation", day, "实际退瓶余量不适用于当前库存耗减，请重新核对。", raw);
            }
          }
          baseline = current; baselineDate = day; driftDays = 0;
        } else if (change) {
          quality = "review"; source = "change-capacity-review";
          issue("unmatched-change-record", day, "换瓶事实已记录，但缺少同单位满瓶量，无法确认本次耗减。", raw);
          baseline = current; baselineDate = day;
        } else if (baseline === null || activated) {
          consumption = activated ? 0 : null; process = consumption;
          quality = activated ? "confirmed" : "missing";
          baseline = current; baselineDate = day;
          source = activated ? "activation-baseline" : "initial-baseline-missing"; driftDays = 0;
        } else {
          const depletion = q(baseline - current);
          driftDays = depletion < -3 * noise ? driftDays + 1 : 0;
          const recentPeak = Math.max(...past.slice(-14).map(s => s.value), current);
          const slowDrift = baselineDate !== null && (Date.parse(day) - Date.parse(baselineDate)) / 86400000 >= 21 &&
            depletion <= noise && q(recentPeak - baseline) > noise && q(recentPeak - current) > noise;
          if (driftDays >= 7 || slowDrift) {
            quality = "review"; source = "baseline-review";
            issue("baseline-review", day, "读数持续偏离历史基线，无法确认真实耗减。请核对仪表校准后确认新的基准。", raw, {baseline, baselineDate});
          } else if (depletion > noise) {
            consumption = depletion; process = depletion; baseline = current; baselineDate = day;
            source = sustained ? "sustained-depletion" : "conservation-baseline-rule";
          } else {
            consumption = 0; process = 0; pending = Math.max(depletion, 0);
            source = depletion > 0 ? "depletion-within-tolerance" : depletion < -noise ? "rebound-held-rule" : "within-tolerance-rule";
            riseStatus = depletion > 0 ? "depletion-held" : depletion < -noise ? "rebound-held" : "none";
            if (depletion === 0) baselineDate = day;
          }
        }
      }
      if (action === "accept-reading" && quality === "confirmed") appliedAction = "accept-reading";
      if (action === "reject-change" && quality === "confirmed") appliedAction = "reject-change";
      if (action === "reject-inference" && !appliedAction) issue("stale-confirmation", day, "该日已无可否决的推断换瓶，请重新核对。", raw);
      if (action === "residual" && appliedAction !== "residual") issue("stale-confirmation", day, "退瓶余量未能应用于当前换瓶耗减，请重新核对。", raw);
      if (!["missing", "review"].includes(quality) || ["baseline-review", "cumulative-meter-reset", "liquid-inventory-balance", "fill-followup", "negative-balance", "initial-baseline-missing", "change-capacity-review"].includes(source)) {
        lastValid = current;
        const priorReading = history.at(-1);
        const dailyDelta = priorReading ? Math.abs(current - priorReading.value) / calendarDays(day, priorReading.date) : 0;
        history.push({date: day, value: current, change: Boolean(change), dailyDelta});
        if (history.length > 60) history.shift();
        if (current > 0) insertPositive(positive, current);
      }
      if (index === 0) continue;
      const interval = Boolean(consumption && (Date.parse(day) - Date.parse(periodStart)) / 86400000 > 1);
      rows.push({date: day, previousDate: previousDay, no: gas.no, id: gas.id, unit,
        previousReading: q(directPrevious), reading: current, rawReading: raw,
        calculationBaseline: oldBaseline, rawDeltaConsumption: rawDelta,
        consumption, processConsumption: process, removedResidual: removed, signedBalance, relatedFillDate,
        consumptionBasis: change && mode === "depleting-inventory" ? "inventory-depletion" : "reading-depletion",
        periodStart, periodEnd: day, isInterval: interval, quality,
        reboundAdjustment: consumption !== null && !change ? q(Math.max((rawDelta || 0) - (consumption || 0), 0)) : 0,
        pendingRise: current !== null && oldBaseline !== null ? q(Math.max(current - oldBaseline, 0)) : 0,
        pendingDepletion: pending, noiseTolerance: noise, riseStatus,
        change, changeRecordedDate: recordedDay, changeRecordOffset: offset,
        capacity, remains, calcMode, calculationSource: source,
        stability: quality === "review" ? "review" : interval ? "interval" : "stable",
        manualChangeRecordDate: manualRecordDate,
        confirmation: appliedAction,
        baselineAdjustment: appliedAction === "baseline-reset" && oldBaseline !== null ? q(current - oldBaseline) : null});
    }
    for (const [day, value] of Object.entries(changes)) {
      if (value && !usedRecords.has(day) && day > samples[0]?.date && day <= samples.at(-1)?.date) {
        const missingColumn = !byDate.has(day);
        const target = missingColumn ? samples.find(s => s.date > day).date : day;
        const message = missingColumn ? `操作日期 ${day} 缺少对应抄表列，请补齐读数或核对操作日期。` :
          "操作记录未与可信读数重置匹配，受影响区间暂不计入确认耗减。请核对换瓶数量和日期。";
        issue("unmatched-change-record", target, message, null, {recordedQuantity: value, recordedDate: day});
        for (const row of rows) {
          if (row.date === target || (row.periodStart < day && day < row.date)) {
            row.consumption = null; row.processConsumption = null; row.removedResidual = null;
            row.quality = row.reading === null ? "missing" : "review";
            row.calculationSource = "operation-review"; row.stability = "review"; row.confirmation = null;
            row.baselineAdjustment = null;
            row.reboundAdjustment = 0; row.isInterval = false;
            row.unresolvedChangeDates = [...(row.unresolvedChangeDates || []), day];
          }
        }
      }
    }
    return {rows, issues, noiseTolerance: lastNoise};
  }
  root.GasConsumptionEngine = {reconcileSeries, quantize: q, decisionContext, bindLegacyOverrides, restoreLegacySamples};
})(typeof window === "undefined" ? globalThis : window);

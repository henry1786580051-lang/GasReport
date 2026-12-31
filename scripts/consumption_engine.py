"""Causal consumption ledger. Unknown readings never become zero consumption."""

from bisect import insort
from copy import deepcopy
from datetime import date, timedelta
from math import floor, isfinite


def quantize(value):
    """Match Math.round(value * 1e6), including ties on negative balances."""
    if value is None:
        return None
    scaled = float(value) * 1e6
    low = floor(scaled)
    return (low + (scaled - low >= .5)) / 1e6


def canonical_id(value):
    return ''.join(str(value).upper().replace('％', '%').split())


def calendar_days(end, start):
    return (date.fromisoformat(end) - date.fromisoformat(start)).days


def configuration_at(gas, day):
    versions = gas.get('configHistory') or []
    config = versions[0] if versions else gas
    for version in versions:
        if version['effectiveDate'] > day:
            break
        config = version
    return config


def model_values(config):
    return [config['unit'].lower(), (config.get('capacityUnit') or config['unit']).lower(),
            (config.get('switchUnit') or config['unit']).lower(), config.get('capacity'), config.get('remains'),
            config.get('monitoringMode') or 'standard', config.get('measurementMode') or 'depleting-inventory']


def model_through(gas, first, through):
    # Preserve v1 contexts for unmodified historical models.
    active = model_values(configuration_at(gas, first))
    model = [canonical_id(gas['id']), *active]
    for version in gas.get('configHistory') or []:
        if first < version['effectiveDate'] <= through:
            next_values = model_values(version)
            if next_values != active:
                model.append([version['effectiveDate'], *next_values])
            active = next_values
    return model


def decision_context(gas, samples, changes, day, decision=None, overrides=None):
    decision, overrides = decision or {}, overrides or {}
    if decision.get('eventDate') is not None and not isinstance(decision['eventDate'], str):
        return None
    through = max(day, decision.get('eventDate') or day)
    try:
        horizon = through if through.endswith('-12-31') else (date.fromisoformat(through) + timedelta(days=1)).isoformat()
    except (ValueError, TypeError):
        return None
    return dict(version=1,
                model=model_through(gas, samples[0]['date'] if samples else through, through),
                samples=[[s['date'], quantize(s['value']), quantize(s.get('rawValue', s['value']))] for s in samples if s['date'] <= through],
                changes=[[key, value] for key, value in sorted(changes.items()) if key <= horizon],
                decisions=[[key.split('|')[1], value.get('action'), value.get('rawReading'), value.get('removedResidual'),
                            value.get('eventDate'), value.get('quantity')] for key, value in sorted(overrides.items())
                           if canonical_id(key.split('|')[0]) == canonical_id(gas['id']) and key.split('|')[1] < day])


def restore_legacy_samples(data, item):
    """Restore original readings only where v5 saved the correction in both fields."""
    if data.get('algorithmVersion') != 5:
        return item['samples']
    gas = item['gas']
    corrections = {}
    for correction in data.get('dataCorrections', []):
        if canonical_id(correction['id']) == canonical_id(gas['id']) and correction['unit'] == gas['unit']:
            corrections.setdefault(correction['date'], correction)
    samples = []
    for sample in item['samples']:
        correction = corrections.get(sample['date'])
        if correction and sample['value'] == sample.get('rawValue') == correction['corrected']:
            sample = dict(sample, rawValue=correction['recorded'])
        samples.append(sample)
    return samples


def bind_legacy_overrides(data):
    overrides = deepcopy(data.get('calculationOverrides', {}))
    if data.get('algorithmVersion') != 5:
        return overrides
    by_key = {canonical_id(key): decision for key, decision in overrides.items()}
    for item in data.get('calculationInputs', []):
        samples = restore_legacy_samples(data, item)
        for old, restored in zip(item['samples'], samples):
            decision = by_key.get(f"{canonical_id(item['gas']['id'])}|{old['date']}")
            if not decision or decision.get('context') is not None or 'rawReading' not in decision:
                continue
            if decision['rawReading'] != old.get('rawValue', old['value']):
                continue
            decision['rawReading'] = restored.get('rawValue', restored['value'])
            decision['context'] = decision_context(item['gas'], samples, item['changes'], old['date'], decision, overrides)
    return overrides


def reconcile_series(gas, samples, changes, helpers, overrides=None):
    """Use only past observations for thresholds; confirmations are explicit events.

    Inventory depletion includes gas removed with a cylinder. Process consumption
    is only known when the operator supplies that removed residual separately.
    """
    overrides = overrides or {}
    inferred, recorded, tolerance = helpers
    configs = [configuration_at(gas, sample['date']) for sample in samples]
    by_date = {s['date']: i for i, s in enumerate(samples)}
    rows, issues, history, used_records = [], [], [], set()
    baseline = None
    baseline_date = None
    last_valid = None
    pending_spike = None
    drift_days = 0
    last_noise = 0
    pending_fill_date = None
    rapid_drops, positive = [], []

    def issue(kind, day, message, reading=None, **extra):
        issues.append(dict(type=kind, severity='warning', no=gas['no'], id=gas['id'],
                           date=day, unit=configuration_at(gas, day)['unit'], message=message, reading=reading, **extra))

    valid_overrides, manual_changes, reserved_records = {}, {}, set()
    decisions_by_day = {key.split('|')[1]: value for key, value in overrides.items() if canonical_id(key.split('|')[0]) == canonical_id(gas['id'])}
    for sample in samples:
        decision = decisions_by_day.get(sample['date'])
        if not decision:
            continue
        raw = sample.get('rawValue', sample['value'])
        context = decision_context(gas, samples, changes, sample['date'], decision, overrides)
        if decision.get('rawReading') != raw or context is None or decision.get('context') != context:
            issue('stale-confirmation', sample['date'], '源读数、单位或计算依据已变化，旧核对未应用，请重新核对。', raw)
            continue
        valid_overrides[sample['date']] = decision
        if decision.get('action') not in ['confirm-change', 'reject-change']:
            continue
        if not changes.get(sample['date']):
            valid_overrides.pop(sample['date'], None)
            issue('stale-confirmation', sample['date'], '原操作记录已不存在，旧操作核对未应用。', raw)
        elif decision['action'] == 'reject-change':
            used_records.add(sample['date'])
            reserved_records.add(sample['date'])
        elif (type(decision.get('quantity')) in (int, float) and decision['quantity'] > 0
              and int(decision['quantity']) == decision['quantity'] and by_date.get(decision.get('eventDate'), 0) > 0):
            if decision['eventDate'] in manual_changes:
                valid_overrides.pop(sample['date'], None)
                issue('stale-confirmation', sample['date'], '同日存在重复的换瓶核对，请先撤销重复记录。', raw)
                continue
            event_index, record_index = by_date[decision['eventDate']], by_date[sample['date']]

            def reset_at(i):
                if (not 0 < i < len(samples) or abs(calendar_days(samples[i]['date'], sample['date'])) > 1 or
                        samples[i]['date'][:4] > sample['date'][:4]):
                    return False
                unit, capacity_unit, switch_unit, capacity, remains, monitoring, _ = model_values(configs[i])
                return (monitoring != 'pressure-meter' and unit == capacity_unit and
                        inferred(samples[i - 1]['value'], samples[i]['value'], capacity, remains if unit == switch_unit else None))

            # Moving an operation must not count the same observed reset twice.
            if configs[event_index].get('measurementMode', 'depleting-inventory') == 'depleting-inventory' and not reset_at(event_index) and any(i != event_index and reset_at(i) for i in [record_index - 1, record_index, record_index + 1]):
                valid_overrides.pop(sample['date'], None)
                issue('stale-confirmation', sample['date'], '确认的换瓶日期与附近的读数重置不一致，未另计一次换瓶，请核对实际发生日期。', raw)
                continue
            manual_changes[decision['eventDate']] = dict(decision, recordDate=sample['date'])
            reserved_records.add(sample['date'])
        else:
            valid_overrides.pop(sample['date'], None)
            issue('stale-confirmation', sample['date'], '换瓶核对的数量或日期无效，请重新核对。', raw)

    for index, sample in enumerate(samples):
        day, current = sample['date'], quantize(sample['value'])
        config = configs[index]
        unit = config['unit']
        dimension, capacity_unit, switch_unit, capacity, threshold, monitoring, mode = model_values(config)
        remains = threshold if switch_unit == dimension else None
        pressure_only = monitoring == 'pressure-meter'
        tolerance_capacity = capacity if capacity_unit == dimension else None
        rule = {'mode': 'pressure-meter'} if pressure_only else None
        if index and configs[index - 1] is not config:
            before = model_values(configs[index - 1])
            if model_values(config) != before:
                history.clear()
                positive.clear()
                rapid_drops.clear()
                pending_spike, drift_days = None, 0
                if dimension != before[0] or monitoring != before[5] or mode != before[6]:
                    baseline = baseline_date = last_valid = pending_fill_date = None
        raw = sample.get('rawValue', sample['value'])
        override = valid_overrides.get(day, {})
        action = override.get('action')
        applied_action = None
        past = history
        noise = quantize(tolerance(unit, tolerance_capacity, baseline,
                                   [(s['date'], s['value']) for s in past],
                                   {s['date'] for s in past if s.get('change')}))
        last_noise = noise
        observed = tolerance_capacity if not pressure_only else None
        if not pressure_only and tolerance_capacity and len(positive) >= 10 and positive[-10] > capacity * 1.05:
            pos = (len(positive) - 1) * .95
            low = int(pos)
            high = min(low + 1, len(positive) - 1)
            p95 = positive[low] + (positive[high] - positive[low]) * (pos - low)
            if capacity < p95 <= capacity * 1.25:
                observed = quantize(p95)
        previous = last_valid
        previous_day = samples[index - 1]['date'] if index else day
        direct_previous = samples[index - 1]['value'] if index else None
        consecutive = calendar_days(day, previous_day) == 1
        if not consecutive or current is None:
            pending_spike = None
            rapid_drops.clear()
        old_baseline, period_start = baseline, baseline_date or previous_day
        raw_delta = None if previous is None or current is None else quantize(
            max(current - previous if mode == 'cumulative-meter' else previous - current, 0))
        consumption, change, source, calc_mode = None, 0, 'missing-or-invalid-reading', 'normal'
        quality, rise_status, pending, removed = 'confirmed', 'none', 0, None
        process, recorded_day, offset, manual_record_date = None, None, None, None
        signed_balance = related_fill_date = None
        manual = manual_changes.get(day)
        zero_suspect = (mode == 'depleting-inventory' and current == 0 and previous is not None
                        and previous >= (tolerance_capacity * .25 if tolerance_capacity and not pressure_only else max(noise * 10, 1)))

        if current is None:
            quality = 'missing'
            if mode == 'liquid-inventory' and changes.get(day):
                change, recorded_day, offset = changes[day], day, 0
                calc_mode = 'liquid-fill'
                used_records.add(day)
        elif zero_suspect and action != 'accept-reading':
            pending_spike = None
            rapid_drops.clear()
            quality, source = 'review', 'zero-quarantined'
            issue('zero-review', day, '高余量后出现零值，未计入耗减或作为换瓶依据。请核对停用、仪表或抄表状态。', raw)
        elif mode == 'liquid-inventory':
            change = quantize(changes.get(day, 0))
            interval_fill = sum(value for fill_day, value in changes.items() if period_start < fill_day <= day)
            signed_balance = consumption = quantize(previous + interval_fill - current) if previous is not None else None
            if previous is None:
                quality = 'missing'
            if change:
                recorded_day, offset = day, 0
                used_records.add(day)
            source, calc_mode = 'liquid-inventory-balance', 'liquid-fill'
            related_fill_date, pending_fill_date = pending_fill_date, None
            if signed_balance is not None and signed_balance < 0:
                consumption, quality = None, 'review'
                pending_fill_date = day
                issue('fill-review', day, '库存平衡为负值，需核对充装量及日期。', raw,
                      signedBalance=signed_balance, relatedFillDate=related_fill_date)
            elif related_fill_date:
                consumption, quality, source = None, 'review', 'fill-followup'
                issue('fill-review', day, '前次库存平衡为负值，本段耗减暂不确认，请一并核对读数和充装记录。', raw,
                      signedBalance=signed_balance, relatedFillDate=related_fill_date)
            process = consumption
            baseline, baseline_date = current, day
        elif mode == 'cumulative-meter':
            if previous is not None and current >= previous:
                consumption = quantize(current - previous)
                source = 'cumulative-meter-delta'
            else:
                source = 'cumulative-meter-reset'
                quality = 'review'
                if index:
                    issue('meter-reset', day, '累计读数回退或基准缺失，需确认清零或回卷。', raw)
            process = consumption
            baseline, baseline_date = current, day
        else:
            activated = previous == 0 and not positive
            change_signal = not activated and inferred(previous, current, observed, remains, rule)
            for candidate in [day, previous_day, samples[index + 1]['date'] if index + 1 < len(samples) else None]:
                if manual and previous is not None:
                    break
                value = changes.get(candidate, 0)
                if not value or candidate in used_records or candidate in reserved_records or value < 0 or int(value) != value:
                    continue
                if abs(calendar_days(day, candidate)) > 1 or candidate[:4] > day[:4]:
                    continue
                # An adjacent record corroborates a strong reset, never a recovery
                # from quarantined zeros. Each source record is consumed once.
                pending_reset = (pending_spike is not None and recorded(pending_spike, current, observed, remains, rule))
                if (candidate == day and recorded(previous, current, observed, remains, rule)) or (candidate != day and change_signal) or pending_reset:
                    change, recorded_day = value, candidate
                    offset = calendar_days(day, candidate)
                    used_records.add(candidate)
                    break
            if manual and previous is not None:
                change, recorded_day, manual_record_date = manual['quantity'], manual['recordDate'], manual['recordDate']
                offset = calendar_days(day, recorded_day)
                used_records.add(recorded_day)
            elif not change and change_signal and action != 'reject-inference':
                change = 1
            rejected = action == 'reject-inference' and not change and change_signal
            if change and action == 'baseline-reset':
                action, override = None, {}
                issue('stale-confirmation', day, '本日存在换瓶证据，旧校准确认未应用，请重新核对。', raw)
            ordered_deltas = sorted(s['dailyDelta'] for s in past[1:] if not s['change'])
            middle = len(ordered_deltas) // 2
            typical = 0 if not ordered_deltas else (ordered_deltas[middle] + ordered_deltas[(len(ordered_deltas) - 1) // 2]) / 2
            p90 = ordered_deltas[int((len(ordered_deltas) - 1) * .9)] if ordered_deltas else 0
            spike_limit = max(noise * 4, typical * 6, p90 * 3, 25 if unit.lower() == 'psi' else .5)
            spike = (not change and previous is not None and len(past) >= 10
                     and abs(current - previous) > quantize(spike_limit))
            # Three comparable consecutive drops distinguish a sustained change
            # in rate from unrelated outliers. A gap breaks the chain.
            drop = quantize(direct_previous - current) if direct_previous is not None else None
            if (spike and consecutive and not rejected and 0 < current < previous and
                    drop is not None and quantize(direct_previous) in (previous, pending_spike) and
                    quantize(spike_limit) < drop <= (observed or previous) * .25):
                rapid_drops.append(drop)
                rapid_drops = rapid_drops[-3:]
            else:
                rapid_drops.clear()
            sustained = len(rapid_drops) == 3 and max(rapid_drops) <= min(rapid_drops) * 2
            if sustained or (pending_spike is not None and abs(current - pending_spike) <= quantize(spike_limit)):
                pending_spike = None
                spike = False
            elif not spike:
                pending_spike = None
            if rejected:
                quality, source, applied_action, pending_spike = 'review', 'rejected-inference', action, None
            elif action == 'baseline-reset' and not change:
                rapid_drops.clear()
                consumption, process = 0, 0
                baseline, baseline_date = current, day
                source, drift_days, pending_spike = 'confirmed-baseline-reset', 0, None
                change, recorded_day, offset = 0, None, None
                applied_action = 'baseline-reset'
            elif spike and action != 'accept-reading':
                quality, source = 'review', 'spike-pending'
                pending_spike = current
                issue('reading-spike', day, '读数偏离该仪表近期变化幅度，暂不改变计算基线；后续读数用于区间确认。', raw)
            elif change and not pressure_only and tolerance_capacity:
                # P95 corroborates the reset; only nominal capacity enters the balance.
                signed_balance = consumption = quantize((baseline if baseline is not None else previous) + change * tolerance_capacity - current)
                source = 'confirmed-cylinder-balance' if recorded_day else 'inferred-cylinder-balance'
                calc_mode = 'cylinder-change' if recorded_day else 'inferred-cylinder-change'
                if signed_balance < 0:
                    source, quality, consumption = 'negative-balance', 'review', None
                    issue('negative-balance', day, '换瓶后库存平衡为负值，请核对满瓶值、换瓶数量和读数。', raw, signedBalance=signed_balance)
                supplied_residual = override.get('removedResidual')
                if (consumption is not None and action == 'residual' and isinstance(supplied_residual, (int, float)) and not isinstance(supplied_residual, bool)
                        and isfinite(supplied_residual) and 0 <= supplied_residual <= consumption):
                    removed = quantize(supplied_residual)
                    process = quantize(consumption - removed)
                    applied_action = 'residual'
                if manual and consumption is not None:
                    applied_action = 'confirm-change'
                    residual = manual.get('removedResidual')
                    if type(residual) in (int, float) and isfinite(residual) and 0 <= residual <= consumption:
                        removed, process = quantize(residual), quantize(consumption - residual)
                    elif residual is not None:
                        applied_action = None
                        issue('stale-confirmation', day, '实际退瓶余量不适用于当前库存耗减，请重新核对。', raw)
                baseline, baseline_date, drift_days = current, day, 0
            elif change:
                quality, source = 'review', 'change-capacity-review'
                issue('unmatched-change-record', day, '换瓶事实已记录，但缺少同单位满瓶量，无法确认本次耗减。', raw)
                baseline, baseline_date = current, day
            elif baseline is None or activated:
                consumption = 0 if activated else None
                process = consumption
                quality = 'confirmed' if activated else 'missing'
                baseline, baseline_date = current, day
                source, drift_days = 'activation-baseline' if activated else 'initial-baseline-missing', 0
            else:
                depletion = quantize(baseline - current)
                drift_days = drift_days + 1 if depletion < -3 * noise else 0
                recent_peak = max([s['value'] for s in past[-14:]] + [current])
                # A long-lived baseline can hide a slow decline after gauge
                # drift. Request calibration evidence instead of inventing use.
                slow_drift = (baseline_date is not None and (date.fromisoformat(day) - date.fromisoformat(baseline_date)).days >= 21
                              and depletion <= noise and quantize(recent_peak - baseline) > noise
                              and quantize(recent_peak - current) > noise)
                if drift_days >= 7 or slow_drift:
                    quality, source = 'review', 'baseline-review'
                    issue('baseline-review', day, '读数持续偏离历史基线，无法确认真实耗减。请核对仪表校准后确认新的基准。', raw,
                          baseline=baseline, baselineDate=baseline_date)
                elif depletion > noise:
                    consumption, process = depletion, depletion
                    baseline, baseline_date = current, day
                    source = 'sustained-depletion' if sustained else 'conservation-baseline-rule'
                else:
                    consumption, process = 0, 0
                    pending = max(depletion, 0)
                    source = 'depletion-within-tolerance' if depletion > 0 else 'rebound-held-rule' if depletion < -noise else 'within-tolerance-rule'
                    rise_status = 'depletion-held' if depletion > 0 else 'rebound-held' if depletion < -noise else 'none'
                    if depletion == 0:
                        baseline_date = day
        if action == 'accept-reading' and quality == 'confirmed':
            applied_action = 'accept-reading'
        if action == 'reject-change' and quality == 'confirmed':
            applied_action = 'reject-change'
        if action == 'reject-inference' and not applied_action:
            issue('stale-confirmation', day, '该日已无可否决的推断换瓶，请重新核对。', raw)
        if action == 'residual' and applied_action != 'residual':
            issue('stale-confirmation', day, '退瓶余量未能应用于当前换瓶耗减，请重新核对。', raw)
        if quality not in ['missing', 'review'] or source in ['baseline-review', 'cumulative-meter-reset', 'liquid-inventory-balance', 'fill-followup', 'negative-balance', 'initial-baseline-missing', 'change-capacity-review']:
            last_valid = current
            daily_delta = abs(current - history[-1]['value']) / calendar_days(day, history[-1]['date']) if history else 0
            history.append(dict(date=day, value=current, change=bool(change), dailyDelta=daily_delta))
            if len(history) > 60:
                history.pop(0)
            if current > 0:
                insort(positive, current)
        # Baseline drift observations are useful for instrument statistics, while
        # isolated spikes and zeros must not inflate the learned noise band.
        if index == 0:
            continue
        interval = bool(consumption and (date.fromisoformat(day) - date.fromisoformat(period_start)).days > 1)
        rows.append(dict(date=day, previousDate=previous_day, no=gas['no'], id=gas['id'], unit=unit,
                         previousReading=quantize(direct_previous), reading=current, rawReading=raw,
                         calculationBaseline=old_baseline, rawDeltaConsumption=raw_delta,
                         consumption=consumption, processConsumption=process, removedResidual=removed,
                         signedBalance=signed_balance, relatedFillDate=related_fill_date,
                         consumptionBasis='inventory-depletion' if change and mode == 'depleting-inventory' else 'reading-depletion',
                         periodStart=period_start, periodEnd=day, isInterval=interval, quality=quality,
                         reboundAdjustment=quantize(max((raw_delta or 0) - (consumption or 0), 0)) if consumption is not None and not change else 0,
                         pendingRise=quantize(max(current - old_baseline, 0)) if current is not None and old_baseline is not None else 0,
                         pendingDepletion=pending, noiseTolerance=noise, riseStatus=rise_status,
                         change=change, changeRecordedDate=recorded_day, changeRecordOffset=offset,
                         capacity=capacity, remains=remains, calcMode=calc_mode, calculationSource=source,
                         stability='review' if quality == 'review' else 'interval' if interval else 'stable',
                         manualChangeRecordDate=manual_record_date,
                         confirmation=applied_action,
                         baselineAdjustment=quantize(current - old_baseline) if applied_action == 'baseline-reset' and old_baseline is not None else None))
    for day, value in changes.items():
        if value and day not in used_records and samples and samples[0]['date'] < day <= samples[-1]['date']:
            missing_column = day not in by_date
            target = next(s['date'] for s in samples if s['date'] > day) if missing_column else day
            message = (f'操作日期 {day} 缺少对应抄表列，请补齐读数或核对操作日期。' if missing_column else
                       '操作记录未与可信读数重置匹配，受影响区间暂不计入确认耗减。请核对换瓶数量和日期。')
            issue('unmatched-change-record', target, message, recordedQuantity=value, recordedDate=day)
            for row in rows:
                if row['date'] == target or row['periodStart'] < day < row['date']:
                    row.update(consumption=None, processConsumption=None, removedResidual=None,
                               quality='missing' if row['reading'] is None else 'review',
                               calculationSource='operation-review', stability='review', confirmation=None,
                               baselineAdjustment=None, reboundAdjustment=0, isInterval=False,
                               unresolvedChangeDates=row.get('unresolvedChangeDates', []) + [day])
    return rows, issues, last_noise

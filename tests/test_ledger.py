import json
from datetime import date, timedelta
from pathlib import Path
import subprocess
import unittest

from scripts.consumption_engine import reconcile_series, decision_context, bind_legacy_overrides
from scripts.generate_data import adaptive_reading_tolerance, inferred_cylinder_change, recorded_cylinder_change


ROOT = Path(__file__).resolve().parents[1]
HELPERS = (inferred_cylinder_change, recorded_cylinder_change, adaptive_reading_tolerance)


def fixture(values, unit='kg', capacity=50, mode='depleting-inventory', changes=None, overrides=None):
    case = dict(gas=dict(no=1, id='TEST-01', unit=unit, capacity=capacity, capacityUnit=unit,
                         remains=5, monitoringMode='standard', measurementMode=mode),
                samples=[dict(date=(date(2026, 1, 1) + timedelta(days=i)).isoformat(), value=v, rawValue=v)
                         for i, v in enumerate(values)], changes=changes or {}, overrides=overrides or {})
    for key, value in case['overrides'].items():
        value['context'] = decision_context(case['gas'], case['samples'], case['changes'], key.split('|')[1], value, case['overrides'])
    return case


def confirm(case, day, **decision):
    decision['rawReading'] = next(sample['rawValue'] for sample in case['samples'] if sample['date'] == day)
    decision['context'] = decision_context(case['gas'], case['samples'], case['changes'], day, decision, case['overrides'])
    case['overrides'][f"{case['gas']['id']}|{day}"] = decision


def calculate(case):
    rows, issues, noise = reconcile_series(case['gas'], case['samples'], case['changes'], HELPERS, case['overrides'])
    return dict(rows=rows, issues=issues, noiseTolerance=noise)


class LedgerTests(unittest.TestCase):
    def test_zero_gap_never_infers_replacement(self):
        result = calculate(fixture([40.6, 40.6, 0, 0, 0, 40.4]))
        self.assertEqual([r['consumption'] for r in result['rows']], [0, None, None, None, .2])
        self.assertEqual(sum(r['change'] for r in result['rows']), 0)
        self.assertTrue(result['rows'][-1]['isInterval'])

    def test_activation_is_not_a_replacement(self):
        self.assertEqual(calculate(fixture([0, 0, 40]))['rows'][-1]['change'], 0)

    def test_small_depletion_has_an_explicit_period(self):
        result = calculate(fixture([10, 9.94, 9.88]))
        self.assertEqual([r['consumption'] for r in result['rows']], [0, .12])
        self.assertEqual(result['rows'][-1]['periodStart'], '2026-01-01')

    def test_decimal_boundary_is_consistent(self):
        for start in [27.1, 39.3, 50.1]:
            self.assertEqual(calculate(fixture([start, round(start - .1, 1)]))['rows'][0]['consumption'], 0)

    def test_spike_does_not_poison_baseline(self):
        result = calculate(fixture([1000]*12+[900, 998, 990], 'psi', 2000))
        self.assertEqual(result['rows'][11]['consumption'], None)
        self.assertEqual(sum(r['consumption'] or 0 for r in result['rows']), 10)
        self.assertEqual(result['issues'][0]['type'], 'reading-spike')

    def test_sustained_large_drop_is_confirmed_as_an_interval(self):
        result = calculate(fixture([1000]*12+[900, 898], 'psi', 2000))
        self.assertEqual(result['rows'][-1]['consumption'], 102)
        self.assertTrue(result['rows'][-1]['isInterval'])

    def test_baseline_drift_is_unknown_not_zero(self):
        result = calculate(fixture([1000]*8+[1060]*10, 'psi', 2000))
        self.assertIsNone(result['rows'][-1]['consumption'])
        self.assertEqual(result['rows'][-1]['calculationSource'], 'baseline-review')

    def test_confirmed_calibration_is_not_consumption(self):
        case = fixture([1000]*8+[1060]*10+[1040], 'psi', 2000,
                       overrides={'TEST-01|2026-01-18':dict(action='baseline-reset',rawReading=1060)})
        rows = calculate(case)['rows']
        self.assertEqual(rows[-2]['baselineAdjustment'], 60)
        self.assertEqual(rows[-2]['consumption'], 0)
        self.assertEqual(rows[-1]['consumption'], 20)

    def test_changed_source_invalidates_confirmation(self):
        case = fixture([1000]*8+[1060]*10, 'psi', 2000,
                       overrides={'TEST-01|2026-01-18':dict(action='baseline-reset',rawReading=1050)})
        result = calculate(case)
        self.assertIsNone(result['rows'][-1]['consumption'])
        self.assertTrue(any(i['type']=='stale-confirmation' for i in result['issues']))

    def test_confirmation_cannot_bypass_hard_invalid_reading(self):
        case = fixture([40, 80], overrides={'TEST-01|2026-01-02': dict(action='accept-reading', rawReading=80)})
        case['samples'][1]['value'] = None
        self.assertIsNone(calculate(case)['rows'][0]['consumption'])

    def test_two_unrelated_spikes_are_not_auto_confirmed(self):
        rows = calculate(fixture([1000]*12+[900, 500, 998], 'psi', 2000))['rows']
        self.assertEqual([r['consumption'] for r in rows[-3:]], [None, None, 0])

    def test_slow_decline_above_old_baseline_requires_review(self):
        rows = calculate(fixture([16.5]+[16.65]*23+[16.62, 16.60, 16.57, 16.54, 16.51, 16.47]))['rows']
        self.assertEqual(rows[-1]['calculationSource'], 'baseline-review')
        self.assertIsNone(rows[-1]['consumption'])

    def test_regular_high_usage_is_not_flagged_against_zero_median(self):
        values = [50]
        for index in range(30):
            values.append(values[-1] - (2 if index % 5 == 0 else .1))
        values.append(values[-1] - 3)
        self.assertEqual(calculate(fixture(values))['rows'][-1]['consumption'], 3)

    def test_different_capacity_unit_cannot_imply_cylinder_change(self):
        case = fixture([10, 45], unit='psi')
        case['gas']['capacityUnit'] = 'kg'
        self.assertEqual(calculate(case)['rows'][-1]['change'], 0)

    def test_new_change_evidence_overrides_old_calibration(self):
        case = fixture([10, 48], changes={'2026-01-02':1},
                       overrides={'TEST-01|2026-01-02':dict(action='baseline-reset', rawReading=48)})
        row = calculate(case)['rows'][0]
        self.assertEqual(row['change'], 1)
        self.assertIsNone(row['baselineAdjustment'])

    def test_confirmation_can_be_revoked(self):
        case = fixture([40, 0], overrides={'TEST-01|2026-01-02': dict(action='accept-reading', rawReading=0)})
        self.assertEqual(calculate(case)['rows'][0]['consumption'], 40)
        case['overrides'] = {}
        self.assertIsNone(calculate(case)['rows'][0]['consumption'])

    def test_invalid_residual_is_not_deducted(self):
        for residual in [-1, 13, True]:
            case = fixture([10, 48], changes={'2026-01-02':1},
                           overrides={'TEST-01|2026-01-02':dict(action='residual', rawReading=48, removedResidual=residual)})
            self.assertIsNone(calculate(case)['rows'][0]['processConsumption'])

    def test_normal_daily_usage_and_change_are_preserved(self):
        case = fixture([1500, 1200, 900, 600, 300, 2500, 2200], 'psi', 2900, changes={'2026-01-06':1})
        self.assertEqual([r['consumption'] for r in calculate(case)['rows']], [300,300,300,300,700,300])

    def test_startup_usage_does_not_freeze_learning_or_lose_changes(self):
        case = fixture([200,198,195,2500,2250,1750,1320,1040,740,420,2600], 'psi', 2900)
        rows = calculate(case)['rows']
        self.assertEqual(sum(r['change'] for r in rows), 2)
        self.assertEqual(sum(r['consumption'] or 0 for r in rows), 3400)

    def test_recorded_change_can_corroborate_a_pending_drop(self):
        case = fixture([45]*12+[10,48], changes={'2026-01-14':1})
        row = calculate(case)['rows'][-1]
        self.assertEqual(row['change'], 1)
        self.assertEqual(row['consumption'], 47)
        self.assertTrue(row['isInterval'])
        case['changes'] = {}
        self.assertEqual(calculate(case)['rows'][-1]['change'], 0)

    def test_cylinder_residual_is_never_guessed_from_switch_setting(self):
        case = fixture([10, 48], changes={'2026-01-02':1})
        row = calculate(case)['rows'][0]
        self.assertEqual(row['consumption'],12)
        self.assertIsNone(row['processConsumption'])
        confirm(case, '2026-01-02', action='residual', removedResidual=5)
        row = calculate(case)['rows'][0]
        self.assertEqual(row['consumption'],12)
        self.assertEqual(row['processConsumption'],7)

    def test_missing_initial_reading_does_not_create_a_confirmed_zero(self):
        rows = calculate(fixture([None, 40, 39]))['rows']
        self.assertEqual([row['consumption'] for row in rows], [None, 1])
        self.assertEqual(rows[0]['quality'], 'missing')

    def test_unmatched_change_is_unknown_until_operator_confirms(self):
        case = fixture([1500, 1400, 1300], 'psi', 2900, changes={'2026-01-02': 1})
        self.assertEqual([row['consumption'] for row in calculate(case)['rows']], [None, 100])
        confirm(case, '2026-01-02', action='confirm-change', eventDate='2026-01-02', quantity=1)
        rows = calculate(case)['rows']
        self.assertEqual([row['consumption'] for row in rows], [3000, 100])
        self.assertEqual(rows[0]['confirmation'], 'confirm-change')
        self.assertIsNone(rows[0]['removedResidual'])

    def test_rejecting_wrong_operation_restores_plain_depletion(self):
        case = fixture([1500, 1400], 'psi', 2900, changes={'2026-01-02': 1})
        confirm(case, '2026-01-02', action='reject-change')
        self.assertEqual(calculate(case)['rows'][0]['consumption'], 100)
        self.assertFalse(calculate(case)['issues'])

    def test_unmatched_change_propagates_to_affected_interval(self):
        case = fixture([40, 40.2, 40.1, 39.8, 39.5], changes={'2026-01-02': 1})
        rows = calculate(case)['rows']
        self.assertEqual([row['consumption'] for row in rows], [None, None, None, .3])

    def test_confirmed_change_can_move_to_correct_date_without_double_counting(self):
        case = fixture([1500, 1400, 1300, 1200], 'psi', 2900, changes={'2026-01-02': 1})
        confirm(case, '2026-01-02', action='confirm-change', eventDate='2026-01-03', quantity=2, removedResidual=25)
        rows = calculate(case)['rows']
        self.assertEqual([row['consumption'] for row in rows], [100, 5900, 100])
        self.assertEqual(sum(row['change'] for row in rows), 2)
        self.assertEqual(rows[1]['processConsumption'], 5875)
        self.assertEqual(rows[1]['manualChangeRecordDate'], '2026-01-02')

    def test_dependencies_and_units_invalidate_prior_confirmation(self):
        for change in ['previous', 'unit', 'capacity']:
            case = fixture([10, 48], changes={'2026-01-02': 1})
            confirm(case, '2026-01-02', action='residual', removedResidual=10)
            if change == 'previous':
                case['samples'][0].update(value=5, rawValue=5)
            elif change == 'unit':
                case['gas'].update(unit='psi', capacityUnit='psi')
            else:
                case['gas']['capacity'] = 49
            result = calculate(case)
            self.assertIsNone(result['rows'][0]['confirmation'])
            self.assertIsNone(result['rows'][0]['removedResidual'])
            self.assertTrue(any(issue['type'] == 'stale-confirmation' for issue in result['issues']))

    def test_moved_operation_does_not_duplicate_an_adjacent_reading_reset(self):
        case = fixture([500, 400, 2800, 2700], 'psi', 2900, changes={'2026-01-02': 1})
        confirm(case, '2026-01-02', action='confirm-change', eventDate='2026-01-02', quantity=1)
        result = calculate(case)
        self.assertEqual(sum(row['change'] for row in result['rows']), 1)
        self.assertEqual([row['consumption'] for row in result['rows']], [100, 500, 100])
        self.assertTrue(any(issue['type'] == 'stale-confirmation' for issue in result['issues']))

    def test_manual_record_does_not_silently_consume_another_record(self):
        case = fixture([500, 2800, 2700], 'psi', 2900, changes={'2026-01-02': 1, '2026-01-03': 1})
        confirm(case, '2026-01-03', action='confirm-change', eventDate='2026-01-02', quantity=1)
        result = calculate(case)
        self.assertTrue(any(issue['type'] == 'unmatched-change-record' and issue['date'] == '2026-01-02' for issue in result['issues']))
        self.assertIsNone(result['rows'][0]['consumption'])

    def test_next_normal_day_does_not_invalidate_a_confirmed_operation(self):
        case = fixture([1500, 1400], 'psi', 2900, changes={'2026-01-02': 1})
        confirm(case, '2026-01-02', action='confirm-change', eventDate='2026-01-02', quantity=1)
        before = calculate(case)['rows'][0]
        case['samples'].append(dict(date='2026-01-03', value=1300, rawValue=1300))
        after = calculate(case)
        self.assertEqual(after['rows'][0], before)
        self.assertFalse(after['issues'])

    def test_invalid_residual_never_shows_confirmed(self):
        case = fixture([10, 48], changes={'2026-01-02': 1})
        confirm(case, '2026-01-02', action='residual', removedResidual=13)
        result = calculate(case)
        self.assertIsNone(result['rows'][0]['confirmation'])
        self.assertTrue(any(issue['type'] == 'stale-confirmation' for issue in result['issues']))

    def test_contextless_confirmation_is_only_migrated_from_its_old_snapshot(self):
        case = fixture([40, 0])
        old = {'TEST-01|2026-01-02': dict(action='accept-reading', rawReading=0)}
        case['overrides'] = old
        self.assertIsNone(calculate(case)['rows'][0]['consumption'])
        case['overrides'] = bind_legacy_overrides(dict(algorithmVersion=5, calculationOverrides=old, calculationInputs=[case]))
        self.assertEqual(calculate(case)['rows'][0]['consumption'], 40)

    def test_liquid_fill_and_missing_reading_balance(self):
        case=fixture([10, None, 12], 't', None, 'liquid-inventory', {'2026-01-02':12})
        rows=calculate(case)['rows']
        self.assertEqual(rows[0]['change'],12)
        self.assertIsNone(rows[0]['consumption'])
        self.assertEqual(rows[1]['consumption'],10)

    def test_meter_reset_does_not_block_following_days(self):
        rows=calculate(fixture([100, 105, 0, 8], 'm3', None, 'cumulative-meter'))['rows']
        self.assertEqual([r['consumption'] for r in rows],[5,None,8])

    def test_appending_readings_does_not_change_confirmed_history(self):
        case=fixture([1000+(i%2)*8-i//3 for i in range(80)], 'psi', 2000)
        full=calculate(case)['rows']
        for end in range(10,80):
            prefix={**case,'samples':case['samples'][:end]}
            self.assertEqual(calculate(prefix)['rows'],full[:end-1])

    def test_javascript_and_python_engines_match(self):
        cases=[fixture([40.6,0,0,40.4]), fixture([27.1,27,26.9]),
               fixture([1000]*8+[1060]*10+[1040], 'psi', 2000),
               fixture([1000]*12+[900,998,990], 'psi', 2000),
               fixture([100,105,0,8], 'm3', None, 'cumulative-meter'),
               fixture([10,None,12], 't', None, 'liquid-inventory', {'2026-01-02':12}),
               fixture([16.5]+[16.65]*23+[16.62, 16.60, 16.57, 16.54, 16.51, 16.47]),
               fixture([1000]*12+[900,500,998], 'psi', 2000),
               fixture([45]*12+[10,48], changes={'2026-01-14':1}),
               fixture([10,48], changes={'2026-01-02':1})]
        manual = fixture([1500, 1400, 1300], 'psi', 2900, changes={'2026-01-02': 1})
        confirm(manual, '2026-01-02', action='confirm-change', eventDate='2026-01-03', quantity=2, removedResidual=25)
        conflict = fixture([500, 400, 2800], 'psi', 2900, changes={'2026-01-02': 1})
        confirm(conflict, '2026-01-02', action='confirm-change', eventDate='2026-01-02', quantity=1)
        cases.extend([manual, conflict])
        process=subprocess.run(['node',str(ROOT/'tests/run_ledger.cjs')],input=json.dumps(dict(cases=cases)),text=True,capture_output=True,check=True,cwd=ROOT)
        self.assertEqual(json.loads(process.stdout),[calculate(case) for case in cases])


if __name__=='__main__':
    unittest.main()

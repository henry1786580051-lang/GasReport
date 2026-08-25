import unittest

from scripts.generate_data import (
    adaptive_reading_tolerance,
    hard_reading_issue,
    inferred_cylinder_change,
    inventory_depletion_step,
    measurement_mode,
    reconciled_daily_consumption,
    recorded_cylinder_change,
)


class AlgorithmV4Tests(unittest.TestCase):
    def test_impossible_weight_is_quarantined(self):
        self.assertIsNotNone(hard_reading_issue(97, "kg", 10, "kg", None))

    def test_repeated_pressure_above_nominal_capacity_is_not_hard_invalid(self):
        self.assertIsNone(hard_reading_issue(2118, "psi", 1900, "psi", None))

    def test_confirmed_hydrogen_reset_is_detected(self):
        self.assertTrue(inferred_cylinder_change(187, 1899, 2900, 150))

    def test_recorded_early_ammonia_change_uses_relaxed_evidence(self):
        self.assertFalse(inferred_cylinder_change(13.6, 20.8, 22.7, 2))
        self.assertTrue(recorded_cylinder_change(13.6, 20.8, 22.7, 2))

    def test_inventory_balance_matches_current_excel_convention(self):
        self.assertEqual(reconciled_daily_consumption(187, 1899, 187, 1, 2900, False), 1188)
        self.assertAlmostEqual(reconciled_daily_consumption(7.66, 17.11, 7.66, 12.5, None, True), 3.05)

    def test_change_day_settles_carried_depletion(self):
        self.assertEqual(reconciled_daily_consumption(95, 1045, 100, 1, 1000, False), 55)

    def test_cumulative_meter_has_its_own_measurement_model(self):
        self.assertEqual(measurement_mode("Nm³", "1F-GN2-FT01"), "cumulative-meter")

    def test_rebound_never_raises_inventory_baseline(self):
        consumption, baseline, source, status, pending = inventory_depletion_step(1000, 1025, 10)
        self.assertEqual(consumption, 0)
        self.assertEqual(baseline, 1000)
        self.assertEqual(source, "rebound-held-rule")
        self.assertEqual(status, "rebound-held")
        self.assertEqual(pending, 0)

    def test_small_depletion_is_carried_until_it_exceeds_noise(self):
        first = inventory_depletion_step(1000, 994, 10)
        second = inventory_depletion_step(first[1], 988, 10)
        self.assertEqual(first[0], 0)
        self.assertEqual(first[1], 1000)
        self.assertEqual(first[4], 6)
        self.assertEqual(second[0], 12)
        self.assertEqual(second[1], 988)

    def test_adaptive_tolerance_uses_observed_reversible_rises(self):
        readings = [
            (f"2026-01-{day:02d}", 1000 + value)
            for day, value in enumerate([0, 8, 1, 9, 2, 10, 3, 11, 4, 12, 5, 13], start=1)
        ]
        tolerance = adaptive_reading_tolerance("psi", 2000, 1000, readings)
        self.assertGreater(tolerance, 5)
        self.assertLessEqual(tolerance, 60)


if __name__ == "__main__":
    unittest.main()

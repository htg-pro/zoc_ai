import os
import sys
import unittest

sys.path.insert(0, os.environ["FIXTURE_SOURCE_ROOT"])
from estimate import estimate
from inventory import Inventory


class InventoryTests(unittest.TestCase):
    def test_duplicate_overbooking_is_atomic(self):
        inventory = Inventory({"A": 5})
        with self.assertRaises(ValueError):
            inventory.reserve([("A", 3), ("A", 3)])
        self.assertEqual(inventory.stock, {"A": 5})

    def test_duplicate_requests_are_aggregated(self):
        inventory = Inventory({"A": 5})
        self.assertEqual(inventory.reserve([("A", 2), ("A", 3)]), {"A": 5})
        self.assertEqual(inventory.stock, {"A": 0})

    def test_unknown_item_leaves_all_stock_unchanged(self):
        inventory = Inventory({"A": 5})
        with self.assertRaises(ValueError):
            inventory.reserve([("A", 1), ("missing", 1)])
        self.assertEqual(inventory.stock, {"A": 5})

    def test_insufficient_stock_is_atomic(self):
        inventory = Inventory({"A": 5, "B": 1})
        with self.assertRaises(ValueError):
            inventory.reserve([("A", 1), ("B", 2)])
        self.assertEqual(inventory.stock, {"A": 5, "B": 1})

    def test_invalid_quantities(self):
        for quantity in [0, -1, 1.5, True]:
            with self.subTest(quantity=quantity), self.assertRaises(ValueError):
                Inventory({"A": 5}).reserve([("A", quantity)])

    def test_empty_reservation(self):
        inventory = Inventory({"A": 5})
        self.assertEqual(inventory.reserve([]), {})
        self.assertEqual(inventory.stock, {"A": 5})

    def test_estimate_aggregates_duplicates(self):
        self.assertEqual(estimate([("A", 2), ("A", 3)], {"A": 101}), 505)

    def test_one_shot_request_iterator(self):
        self.assertEqual(Inventory({"A": 5}).reserve(iter([("A", 2), ("A", 3)])), {"A": 5})

    def test_shared_policy_is_used_by_both_callers(self):
        from unittest.mock import patch

        import policy

        with patch.object(policy, "aggregate_requests", wraps=policy.aggregate_requests) as shared:
            Inventory({"A": 5}).reserve([("A", 1)])
            estimate([("A", 1)], {"A": 101})
            self.assertEqual(shared.call_count, 2)

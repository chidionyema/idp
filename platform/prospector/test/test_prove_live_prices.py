import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("prove_live_prices", Path(__file__).resolve().parents[1] / "modal/prove_live_prices.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class TestLivePrices(unittest.TestCase):
    def test_accepts_exact_active_live_price(self):
        pack = {"id": "one", "providerPriceId": "price_abc", "pricePence": 1999}
        price = {"id": "price_abc", "livemode": True, "active": True, "type": "one_time", "currency": "gbp", "unit_amount": 1999}
        self.assertEqual(module.prove([pack], lambda _: price, {"listed": 1}), {"listed": 1, "live_price_pass": 1, "live_price_fail": 0})
        for change in ({"active": False}, {"livemode": False}, {"unit_amount": 1}, {"id": "price_other"}, {"currency": "usd"}, {"type": "recurring"}):
            self.assertEqual(module.prove([pack], lambda _: {**price, **change}, {"listed": 1})["live_price_fail"], 1)
        self.assertEqual(module.prove([{**pack, "providerPriceId": "price_stub"}], lambda _: price, {"listed": 1})["live_price_fail"], 1)
        with self.assertRaises(ValueError):
            module.prove([pack], lambda _: price, {"listed": 2})
        with self.assertRaises(ValueError):
            module.prove([pack, pack], lambda _: price, {"listed": 2})


if __name__ == "__main__":
    unittest.main()

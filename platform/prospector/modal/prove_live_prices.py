"""Read-only live catalogue-to-Stripe price witness. No checkout, purchase or refund."""
import concurrent.futures
import json
import re
import subprocess
import sys
import urllib.parse
import urllib.request
from pathlib import Path

PRICE = re.compile(r"price_[A-Za-z0-9]+")
LIVE_KEY = re.compile(r"(?:sk|rk)_live_[A-Za-z0-9]+")


def read_json(url, key=None):
    req = urllib.request.Request(url, headers={"Accept": "application/json", **({"Authorization": "Bearer " + key} if key else {})}, method="GET")
    with urllib.request.urlopen(req, timeout=20) as response:
        return json.load(response)


def prove(catalogue, price_read, stats):
    if not isinstance(catalogue, list) or not 0 < len(catalogue) <= 500:
        raise ValueError("empty, malformed or excessive catalogue")
    ids = set()
    for pack in catalogue:
        if not isinstance(pack, dict) or not isinstance(pack.get("id"), str) or not pack["id"] or pack["id"] in ids:
            raise ValueError("invalid or duplicate catalogue identity")
        ids.add(pack["id"])
    if not isinstance(stats, dict) or type(stats.get("listed")) is not int or stats["listed"] != len(catalogue):
        raise ValueError("listed count disagrees with catalogue")
    def check(pack):
        price_id = pack.get("providerPriceId")
        if not isinstance(price_id, str) or not PRICE.fullmatch(price_id) or price_id.startswith("price_stub"):
            return False
        try:
            price = price_read(price_id)
            amount = price.get("unit_amount")
            expected = pack.get("pricePence")
            return (
                price.get("id") == price_id and price.get("livemode") is True
                and price.get("active") is True and price.get("type") == "one_time"
                and price.get("currency") == "gbp" and type(amount) is int and amount > 0
                and (expected is None or (type(expected) is int and expected == amount))
            )
        except Exception:
            return False
    with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool:
        verdicts = list(pool.map(check, catalogue))
    return {"listed": len(catalogue), "live_price_pass": sum(verdicts), "live_price_fail": len(catalogue)-sum(verdicts)}


def main():
    import modal
    root = Path(__file__).resolve().parents[3]
    try:
        raw = subprocess.run([str(root / "bin/idp-cloud"), "secret", "get", "prospector-store-api-env"], capture_output=True, text=True, timeout=60, check=True)
        vault = json.loads(raw.stdout)
        key = vault.get("Stripe__ApiKey") or vault.get("Stripe:ApiKey")
        if not isinstance(key, str) or not LIVE_KEY.fullmatch(key):
            raise ValueError("live Stripe read authority not configured")
        origin = modal.Function.from_name("mumchimp-store", "store_api").get_web_url()
        if not origin or urllib.parse.urlparse(origin).scheme != "https":
            raise ValueError("live origin unavailable")
        origin = origin.rstrip("/")
        rows = read_json(origin + "/catalog")
        stats = read_json(origin + "/catalog/stats")
        result = prove(rows, lambda pid: read_json("https://api.stripe.com/v1/prices/" + pid, key), stats)
        print(json.dumps(result), flush=True)
        return 1 if result["live_price_fail"] else 0
    except Exception as exc:
        # Never print raw exceptions, URLs with credentials, response bodies or vault data.
        print("FAIL Mumchimp read-only commercial proof: " + type(exc).__name__, flush=True)
        return 1


if __name__ == "__main__":
    sys.exit(main())

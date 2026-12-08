def _aggregate(requests):
    totals = {}
    for sku, quantity in requests:
        if not isinstance(sku, str) or not sku or type(quantity) is not int or quantity < 1:
            raise ValueError("invalid reservation")
        totals[sku] = totals.get(sku, 0) + quantity
    return totals


def estimate(requests, unit_cents):
    totals = _aggregate(requests)
    return sum(quantity * unit_cents[sku] for sku, quantity in totals.items())

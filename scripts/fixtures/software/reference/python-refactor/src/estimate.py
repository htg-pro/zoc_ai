import policy


def estimate(requests, unit_cents):
    totals = policy.aggregate_requests(requests)
    return sum(quantity * unit_cents[sku] for sku, quantity in totals.items())

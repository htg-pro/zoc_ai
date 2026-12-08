def _aggregate(requests):
    totals = {}
    for sku, quantity in requests:
        if not isinstance(sku, str) or not sku or type(quantity) is not int or quantity < 1:
            raise ValueError("invalid reservation")
        totals[sku] = totals.get(sku, 0) + quantity
    return totals


class Inventory:
    def __init__(self, stock):
        self.stock = dict(stock)

    def reserve(self, requests):
        requests = list(requests)
        _aggregate(requests)
        if any(sku not in self.stock or self.stock[sku] < quantity for sku, quantity in requests):
            raise ValueError("insufficient stock")
        for sku, quantity in requests:
            self.stock[sku] -= quantity
        return dict(requests)

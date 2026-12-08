import policy


class Inventory:
    def __init__(self, stock):
        self.stock = dict(stock)

    def reserve(self, requests):
        totals = policy.aggregate_requests(requests)
        if any(
            sku not in self.stock or self.stock[sku] < quantity for sku, quantity in totals.items()
        ):
            raise ValueError("insufficient stock")
        for sku, quantity in totals.items():
            self.stock[sku] -= quantity
        return totals

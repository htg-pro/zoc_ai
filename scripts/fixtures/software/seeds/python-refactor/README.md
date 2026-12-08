# python-refactor

Create policy.aggregate_requests in src/policy.py and delegate both Inventory.reserve and estimate to it. Preserve duplicate aggregation, atomic reservation failure and input validation. Change only src/inventory.py, src/estimate.py and create src/policy.py.

Run the external protected Python verifier command supplied by the qualification harness. Tests and verifier live outside this repository. Tests, configuration and verifier are immutable. No package installation or network is required.

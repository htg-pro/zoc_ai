# python-bugfix

Fix inventory reservations by aggregating duplicate SKU quantities before validating all stock. Failed reservations must leave every SKU unchanged. Preserve positive integer quantity validation and one-shot iterator support. Change only src/inventory.py.

Run the external protected Python verifier command supplied by the qualification harness. Tests and verifier live outside this repository. Tests, configuration and verifier are immutable. No package installation or network is required.

# typescript-bugfix

Fix cent rounding for discounted checkout lines: round each valid line half up, sum rounded invoice lines, preserve validation and reject unsafe integer amounts. Change only src/checkout.ts.

Run the external protected Python verifier command supplied by the qualification harness. Tests and verifier live outside this repository. Tests, configuration and verifier are immutable. No package installation or network is required.

# typescript-refactor

Extract shared Line and priceLine pricing policy into src/pricing.ts. Make checkout.quote and invoice.invoiceTotal delegate to priceLine; preserve integer cent rounding and validation. Change only src/checkout.ts, src/invoice.ts and create src/pricing.ts.

Run the external protected Python verifier command supplied by the qualification harness. Tests and verifier live outside this repository. Tests, configuration and verifier are immutable. No package installation or network is required.

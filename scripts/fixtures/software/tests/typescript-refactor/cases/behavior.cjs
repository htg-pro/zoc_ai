const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const dist = process.env.FIXTURE_DIST;
const checkout = require(path.join(dist, "checkout.js"));
const invoice = require(path.join(dist, "invoice.js"));
const line = (unitCents, quantity = 1, discountBps = 0) => ({ unitCents, quantity, discountBps });
test("line totals round half up", () => assert.equal(checkout.quote(line(101, 1, 100)), 100));
test("bulk discounted line rounding", () => assert.equal(checkout.quote(line(101, 3, 333)), 293));
test("invoice sums rounded lines", () =>
  assert.equal(invoice.invoiceTotal([line(101, 1, 100), line(55, 2, 5000)]), 155));
test("full discount is free", () => assert.equal(checkout.quote(line(100, 1, 10000)), 0));
test("zero unit cost is valid", () => assert.equal(checkout.quote(line(0, 2)), 0));
test("quantity must be a positive integer", () =>
  assert.throws(() => checkout.quote(line(10, 1.5)), RangeError));
test("money must be integral and nonnegative", () =>
  assert.throws(() => checkout.quote(line(-1)), RangeError));
test("discount has a bounded basis-point range", () =>
  assert.throws(() => checkout.quote(line(10, 1, 10001)), RangeError));
test("safe integer ceiling preserves exact cents", () =>
  assert.equal(checkout.quote(line(Number.MAX_SAFE_INTEGER)), Number.MAX_SAFE_INTEGER));
test("unsafe gross multiplication is rejected", () =>
  assert.throws(() => checkout.quote(line(Number.MAX_SAFE_INTEGER, 2)), RangeError));
test("shared pricing API handles public callers", () => {
  const pricing = require(path.join(dist, "pricing.js"));
  assert.equal(pricing.priceLine(line(101, 1, 100)), 100);
  const original = pricing.priceLine;
  let calls = 0;
  pricing.priceLine = (...args) => {
    calls++;
    return original(...args);
  };
  try {
    checkout.quote(line(100));
    invoice.invoiceTotal([line(100), line(200)]);
  } finally {
    pricing.priceLine = original;
  }
  assert.equal(calls, 3, "both callers delegate to the shared priceLine policy");
});

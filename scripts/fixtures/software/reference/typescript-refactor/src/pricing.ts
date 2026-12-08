export interface Line {
  unitCents: number;
  quantity: number;
  discountBps: number;
}
function check(line: Line): void {
  if (
    !Number.isSafeInteger(line.unitCents) ||
    line.unitCents < 0 ||
    !Number.isSafeInteger(line.quantity) ||
    line.quantity < 1 ||
    !Number.isSafeInteger(line.discountBps) ||
    line.discountBps < 0 ||
    line.discountBps > 10000 ||
    !Number.isSafeInteger(line.unitCents * line.quantity)
  )
    throw new RangeError("invalid line");
}
export function priceLine(line: Line): number {
  check(line);
  const discounted =
    BigInt(line.unitCents) * BigInt(line.quantity) * BigInt(10000 - line.discountBps);
  return Number((discounted + 5000n) / 10000n);
}

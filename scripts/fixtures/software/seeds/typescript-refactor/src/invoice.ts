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
export function invoiceLine(line: Line): number {
  check(line);
  return Math.round((line.unitCents * line.quantity * (10000 - line.discountBps)) / 10000);
}
export function invoiceTotal(lines: readonly Line[]): number {
  return lines.reduce((n, line) => n + invoiceLine(line), 0);
}

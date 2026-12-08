import { priceLine, type Line } from "./pricing";
export function invoiceTotal(lines: readonly Line[]): number {
  return lines.reduce((n, line) => n + priceLine(line), 0);
}

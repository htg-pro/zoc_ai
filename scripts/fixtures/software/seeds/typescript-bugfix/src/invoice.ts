import { quote, type Line } from "./checkout";
export function invoiceTotal(lines: readonly Line[]): number {
  return lines.reduce((n, line) => n + quote(line), 0);
}

import { priceLine, type Line } from "./pricing";
export type { Line } from "./pricing";
export function quote(line: Line): number {
  return priceLine(line);
}

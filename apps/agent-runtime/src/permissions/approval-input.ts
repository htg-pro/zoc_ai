/** Detached, immutable JSON inputs for the server-held approval boundary. */
/** Feature: zoc-agent-chat-rebuild, R11.7, R11.8 — preserve exact approved input. */

/**
 * Capture values before any approval or hook awaits. Reject values JSON cannot
 * describe rather than allowing serialization to hide part of an action.
 */
export function captureApprovalInput<A>(input: A): { args: A; canonical: string } {
  const ancestors = new Set<object>();

  const copy = (value: unknown): unknown => {
    if (value === null || typeof value === "string" || typeof value === "boolean") return value;
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value !== "object" || value === null || ancestors.has(value)) {
      throw new TypeError("Tool inputs must contain only finite JSON values.");
    }
    const prototype = Object.getPrototypeOf(value);
    if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) {
      throw new TypeError("Tool inputs must contain only plain JSON objects.");
    }

    ancestors.add(value);
    const keys = Reflect.ownKeys(value);
    const result: unknown[] | Record<string, unknown> = Array.isArray(value)
      ? []
      : Object.create(null);
    for (const key of keys) {
      if (Array.isArray(value) && key === "length") continue;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (
        typeof key !== "string" ||
        descriptor === undefined ||
        !("value" in descriptor) ||
        !descriptor.enumerable ||
        (Array.isArray(value) && (!/^(0|[1-9]\d*)$/u.test(key) || Number(key) >= value.length))
      ) {
        throw new TypeError("Tool inputs must contain only plain JSON data properties.");
      }
      Object.defineProperty(result, key, {
        value: copy(descriptor.value),
        enumerable: true,
        writable: false,
        configurable: false,
      });
    }
    if (Array.isArray(value) && keys.length !== value.length + 1) {
      throw new TypeError("Tool input arrays must not contain holes.");
    }
    ancestors.delete(value);
    return Object.freeze(result);
  };

  const args = copy(input) as A;
  const canonical = (value: unknown): string => {
    if (typeof value === "number" && Object.is(value, -0)) return "-0";
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
    if (value !== null && typeof value === "object") {
      return `{${Object.keys(value)
        .sort()
        .map(
          (key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`,
        )
        .join(",")}}`;
    }
    return JSON.stringify(value) as string;
  };
  return { args, canonical: canonical(args) };
}

/** Feature: zoc-agent-chat-rebuild, R15.6, R16.1, R16.3, task 21. */
import { createHash } from "node:crypto";
import type { RuntimeAdmission, RuntimeRunOptions } from "@zoc-studio/shared-types";

import { ErrorCode, HttpError, envelope } from "./errors.ts";

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonical(item)]),
    );
  }
  return value;
}

function digest(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
}

export function runFingerprint(request: RuntimeRunOptions & Record<string, unknown>): string {
  const { idempotencyKey: _key, ...content } = request;
  void _key;
  return digest(content);
}

interface Entry {
  readonly fingerprint: string;
  readonly result: Promise<RuntimeAdmission>;
  readonly keys: Set<string>;
}

/**
 * Coalesces retries before asynchronous planning. Successful keys are tombstones
 * for this runtime launch, including after replay expiry: eviction must never
 * silently repeat a tool effect. At the bound, new keys fail before admission.
 */
export class RunAdmissionRegistry {
  private readonly aliases = new Map<string, Entry>();
  private readonly revoked = new Map<string, string>();
  private readonly entries = new Set<Entry>();
  private readonly capacity: number;

  constructor(capacity = 4096) {
    this.capacity = capacity;
  }

  admit(
    request: RuntimeRunOptions & Record<string, unknown>,
    workspace: string,
    submit: () => Promise<RuntimeAdmission>,
  ): Promise<RuntimeAdmission> {
    const keys = this.keys(request, workspace);
    if (keys.length === 0) return submit(); // Legacy clients did not supply retry identity.
    const fingerprint = runFingerprint(request);
    if (keys.some((key) => this.revoked.has(key))) {
      if (keys.some((key) => this.revoked.has(key) && this.revoked.get(key) !== fingerprint))
        throw HttpError.conflict(
          ErrorCode.IDEMPOTENCY_CONFLICT,
          "That invocation was cancelled with different content.",
        );
      throw HttpError.conflict(
        ErrorCode.RUN_CANCELLED,
        "That invocation was cancelled before execution. Start a new invocation to continue.",
      );
    }
    const matches = keys.flatMap((key) => {
      const entry = this.aliases.get(key);
      return entry === undefined ? [] : [entry];
    });
    const prior = matches[0];
    if (prior !== undefined) {
      if (matches.some((entry) => entry !== prior) || prior.fingerprint !== fingerprint) {
        throw HttpError.conflict(
          ErrorCode.IDEMPOTENCY_CONFLICT,
          "That turn was already submitted with different content or settings.",
        );
      }
      const fresh = keys.filter((key) => !this.aliases.has(key));
      this.checkCapacity(0, fresh.length);
      for (const key of fresh) {
        this.aliases.set(key, prior);
        prior.keys.add(key);
      }
      return prior.result;
    }
    this.checkCapacity(1, keys.length);
    // Defer the factory until aliases exist. A concurrent request never reaches plan twice.
    const result = Promise.resolve().then(submit);
    const entry: Entry = { fingerprint, result, keys: new Set(keys) };
    this.entries.add(entry);
    for (const key of keys) this.aliases.set(key, entry);
    void result.catch(() => {
      this.entries.delete(entry);
      for (const key of entry.keys) if (this.aliases.get(key) === entry) this.aliases.delete(key);
    });
    return result;
  }

  /** Revocation is registered before awaiting an uncertain admission; late arrivals cannot execute. */
  async cancel(
    request: RuntimeRunOptions & Record<string, unknown>,
    workspace: string,
    cancel: (admission: RuntimeAdmission) => void,
  ): Promise<void> {
    const keys = this.keys(request, workspace);
    const fingerprint = runFingerprint(request);
    const matching = keys.flatMap((key) => this.aliases.get(key) ?? []);
    if (
      matching.some((entry) => entry.fingerprint !== fingerprint) ||
      keys.some((key) => this.revoked.has(key) && this.revoked.get(key) !== fingerprint)
    )
      throw HttpError.conflict(
        ErrorCode.IDEMPOTENCY_CONFLICT,
        "The cancelled invocation differs from its original request.",
      );
    const fresh = keys.filter((key) => !this.revoked.has(key));
    if (this.revoked.size + fresh.length > this.capacity * 2)
      this.checkCapacity(this.capacity + 1, 0);
    for (const key of fresh) this.revoked.set(key, fingerprint);
    const prior = matching[0];
    if (prior !== undefined) {
      let admitted: RuntimeAdmission;
      try {
        admitted = await prior.result;
      } catch {
        return;
      }
      cancel(admitted);
    }
  }

  private keys(request: RuntimeRunOptions, workspace: string): string[] {
    const scope = [workspace, request.sessionId, request.workspaceGeneration ?? "legacy"];
    return [
      ...(request.idempotencyKey == null ? [] : [digest([scope, "key", request.idempotencyKey])]),
      ...(request.userMessageId == null ? [] : [digest([scope, "message", request.userMessageId])]),
    ];
  }

  private checkCapacity(newEntries: number, newAliases: number): void {
    if (
      this.entries.size + newEntries <= this.capacity &&
      this.aliases.size + newAliases <= this.capacity * 2
    )
      return;
    throw new HttpError(
      503,
      envelope(
        ErrorCode.ADMISSION_CAPACITY,
        "This runtime has reached its retained admission limit. Restart it before starting another turn.",
        { retryable: false },
      ),
    );
  }
}

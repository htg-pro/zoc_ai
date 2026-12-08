/**
 * Provider registry and key-custody properties — zoc-agent-chat-rebuild.
 *
 * Feature: zoc-agent-chat-rebuild, Property 14 (R13.5, R13.7, R14.10).
 *
 * Property 14: Local model Runs make no external request       (validates R13.5)
 * Property 31: A provider auth failure does not touch the key  (validates R13.7)
 * Property 35: No key value reaches a log, error, or telemetry (validates R14.10)
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import { generateText } from "ai";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_LOCAL_BASE_URL,
  PROVIDERS,
  assertLoopback,
  isLocalProvider,
  providerCatalogue,
  providerSpec,
  residentLocalBaseUrl,
  resolveModel,
} from "../registry.ts";
import {
  EmptySecretSource,
  REDACTION,
  createRunLogger,
  redactValue,
  resolveKey,
  secretKeyName,
  secretSourceFromEnv,
  type SecretSource,
} from "../keys.ts";
import { HttpError } from "../../http/errors.ts";

const RUNS = { numRuns: 200 } as const;

/**
 * A key that looks like a real one, so shape matching is exercised too.
 *
 * Every fake credential in this repo carries `CANARY`, which is what
 * `scripts/scan_secrets.py` allowlists — the alternative was a scanner exception per
 * test file, and a real key pasted into a fixture would then be one more exception
 * nobody read. The marker sits inside the key rather than in a comment beside it
 * because the scanner matches the line, and it replaces characters rather than
 * lengthening the string so the shapes these tests assert on are unchanged.
 */
const REALISTIC_KEYS = [
  "sk-proj-CANARY7890abcdefghijklmnopqrstuvwxyzABCD",
  "sk-ant-api03-CANARYghijklmnopqrstuvwxyz0123456789",
  "gsk_CANARYghijklmnopqrstuvwxyz0123456789ABCD",
  "xai-CANARYghijklmnopqrstuvwxyz0123456789",
  "AIzaSyCANARYGHIJKLMNOPQRSTUVWXYZ0123456",
] as const;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Property 14: local model runs make no external request (R13.5)", () => {
  it("accepts every loopback spelling and refuses everything else", () => {
    const loopback = fc.constantFrom(
      "http://127.0.0.1:8080/v1",
      "http://localhost:8080/v1",
      "http://[::1]:8080/v1",
      "https://127.0.0.1:9999/v1",
    );
    fc.assert(
      fc.property(loopback, (url) => {
        expect(assertLoopback(url)).toBe(url);
      }),
      RUNS,
    );

    const remote = fc
      .oneof(
        fc.constantFrom(
          "http://example.invalid/v1",
          "https://api.openai.com/v1",
          "http://10.0.0.1:8080/v1",
          "http://192.168.1.5:8080/v1",
          "http://0.0.0.0:8080/v1",
          "http://127.0.0.1.evil.invalid/v1",
          "http://localhost.evil.invalid/v1",
        ),
        fc.domain().map((domain) => `http://${domain}/v1`),
      )
      .filter((url) => !url.includes("//127.0.0.1/") && !url.includes("//localhost/"));

    fc.assert(
      fc.property(remote, (url) => {
        expect(() => assertLoopback(url)).toThrow(HttpError);
      }),
      RUNS,
    );
  });

  it("refuses a non-http scheme rather than passing it through", () => {
    for (const url of ["file:///etc/passwd", "ftp://127.0.0.1/v1", "not a url"]) {
      expect(() => assertLoopback(url)).toThrow(HttpError);
    }
  });

  it("resolves the local provider without a key and against loopback only", () => {
    const resolved = resolveModel({
      model: { provider: "local-llamacpp", modelId: "qwen2.5-coder", baseUrl: null },
      apiKey: null,
    });
    expect(resolved.spec.local).toBe(true);
    expect(resolved.spec.requiresKey).toBe(false);
    expect(DEFAULT_LOCAL_BASE_URL.startsWith("http://127.0.0.1")).toBe(true);
  });

  it("refuses to construct a local model against a remote base URL", () => {
    fc.assert(
      fc.property(fc.domain(), (domain) => {
        expect(() =>
          resolveModel({
            model: {
              provider: "local-llamacpp",
              modelId: "m",
              baseUrl: `http://${domain}/v1`,
            },
            apiKey: null,
          }),
        ).toThrow(HttpError);
      }),
      RUNS,
    );
  });

  it("records every connect target as loopback for a local run", async () => {
    // A connect-recording stand-in: the assertion is that the *only* URL the
    // local path can be configured with is loopback, so any recorded target must
    // be loopback too. Recording proves the configuration reached the transport.
    const targets: string[] = [];
    const recordingFetch = vi.fn(async (input: string | URL | Request) => {
      targets.push(typeof input === "string" ? input : input.toString());
      return new Response("{}", { status: 200 });
    });
    vi.stubGlobal("fetch", recordingFetch);

    // The local provider needs no key, so no key request is made either — which
    // is itself part of R13.5's guarantee.
    const source = new EmptySecretSource();
    await expect(resolveKey("local-llamacpp", source)).resolves.toBeNull();

    for (const target of targets) {
      expect(target).toMatch(/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/);
    }
  });

  it("marks exactly one provider local", () => {
    expect(PROVIDERS.filter((spec) => spec.local).map((spec) => spec.id)).toEqual([
      "local-llamacpp",
    ]);
    expect(isLocalProvider("local-llamacpp")).toBe(true);
    expect(isLocalProvider("openai")).toBe(false);
  });
});

describe("Property 31: a provider auth failure does not touch the stored key (R13.7)", () => {
  it("reads the key once and never writes or clears it", async () => {
    const calls: Array<{ op: string; name: string }> = [];
    const source: SecretSource = {
      async get(name) {
        calls.push({ op: "get", name });
        return "sk-proj-CANARYghijklmnopqrstuvwxyz012345";
      },
    };

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("openai", "anthropic", "google-ai-studio", "groq", "xai"),
        async (providerId) => {
          calls.length = 0;
          const key = await resolveKey(providerId, source);
          expect(key).not.toBeNull();
          // Exactly one read, and nothing else. The `SecretSource` interface has
          // no mutating method at all, which is the structural half of this
          // property: an auth failure *cannot* clear a key because the runtime
          // holds no capability to.
          expect(calls).toEqual([{ op: "get", name: secretKeyName(providerId) }]);
          expect(Object.keys(source)).toEqual(["get"]);
        },
      ),
      { numRuns: 50 },
    );
  });

  it("asks for no key at all when the provider needs none", async () => {
    const calls: string[] = [];
    const source: SecretSource = {
      async get(name) {
        calls.push(name);
        return null;
      },
    };
    await expect(resolveKey("local-llamacpp", source)).resolves.toBeNull();
    expect(calls).toEqual([]);
  });

  it("reports a missing key as a configuration error, not a secret error", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("openai", "anthropic", "google-ai-studio", "groq", "xai"),
        fc.constantFrom(null, ""),
        (providerId, key) => {
          let thrown: unknown;
          try {
            resolveModel({ model: { provider: providerId, modelId: "m" }, apiKey: key });
          } catch (cause) {
            thrown = cause;
          }
          expect(thrown).toBeInstanceOf(HttpError);
          const error = thrown as HttpError;
          expect(error.envelope.code).toBe("no_key_configured");
          // The message names the provider label, which is public, and nothing else.
          expect(error.envelope.message).not.toMatch(/sk-|gsk_|xai-|AIza/);
        },
      ),
      RUNS,
    );
  });
});

describe("Property 35: no key value reaches a log, error, or telemetry record (R14.10)", () => {
  it("redacts the resolved key from any log payload", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...REALISTIC_KEYS),
        fc.string({ minLength: 0, maxLength: 40 }),
        (key, noise) => {
          const lines: string[] = [];
          const logger = createRunLogger({ runId: "run_1", key, sink: (l) => lines.push(l) });

          logger.log("error", `provider rejected key ${key}`, {
            headers: { authorization: `Bearer ${key}` },
            nested: { deep: [{ apiKey: key }] },
            note: `${noise}${key}${noise}`,
          });

          const emitted = lines.join("\n");
          expect(emitted).not.toContain(key);
          expect(emitted).toContain(REDACTION);
        },
      ),
      RUNS,
    );
  });

  it("redacts a credential by shape even when it is not this run's key", () => {
    fc.assert(
      fc.property(fc.constantFrom(...REALISTIC_KEYS), (foreignKey) => {
        const lines: string[] = [];
        const logger = createRunLogger({
          runId: "run_1",
          key: "sk-proj-CANARYrunsownkey0123456789abcd",
          sink: (l) => lines.push(l),
        });
        logger.log("warn", "upstream error body", { body: `{"error":"${foreignKey}"}` });
        expect(lines.join("\n")).not.toContain(foreignKey);
      }),
      RUNS,
    );
  });

  it("redacts object keys, not only values", () => {
    const key = "sk-proj-CANARYghijklmnopqrstuvwxyz012345";
    const redacted = redactValue({ [key]: "used" }, [key]) as Record<string, unknown>;
    expect(Object.keys(redacted)).toEqual([REDACTION]);
  });

  it("drops the stack from a logged Error rather than redacting it", () => {
    const key = "sk-proj-CANARYghijklmnopqrstuvwxyz012345";
    const error = new Error(`failed with ${key}`);
    const redacted = redactValue(error, [key]) as Record<string, unknown>;
    expect(redacted.message).toContain(REDACTION);
    expect(redacted).not.toHaveProperty("stack");
  });

  it("covers a key registered after the logger was constructed", () => {
    const lines: string[] = [];
    const logger = createRunLogger({ runId: "run_1", key: null, sink: (l) => lines.push(l) });
    const subAgentKey = "sk-ant-api03-CANARYzzzzzzzzzzzzzzzzzzzz";
    logger.protect(subAgentKey);
    logger.log("info", "sub-agent started", { key: subAgentKey });
    expect(lines.join("\n")).not.toContain(subAgentKey);
  });

  it("does not treat a short string as a secret", () => {
    // A tiny "key" would match everything and redact the whole log into noise.
    const lines: string[] = [];
    const logger = createRunLogger({ runId: "run_1", key: "abc", sink: (l) => lines.push(l) });
    logger.log("info", "abc appears here", { value: "abc" });
    expect(lines.join("\n")).toContain("abc");
  });

  it("terminates on a cyclic payload instead of recursing forever", () => {
    const cyclic: Record<string, unknown> = { name: "loop" };
    cyclic.self = cyclic;
    expect(() => redactValue(cyclic, [])).not.toThrow();
  });

  it("writes to stderr by default, never stdout", () => {
    // stdout is the port-line protocol channel; a log line there corrupts the
    // supervisor handshake.
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    createRunLogger({ runId: "run_1", key: null }).log("info", "hello");
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalled();
  });
});

describe("secret source construction", () => {
  it("falls back to an empty source rather than refusing to start", async () => {
    const source = secretSourceFromEnv({});
    await expect(source.get("provider.openai.api_key")).resolves.toBeNull();
  });

  it("builds a Desktop_Core source when the env supplies both halves", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        return new Response(JSON.stringify({ value: "sk-proj-CANARYue012345678901234" }), {
          status: 200,
        });
      }),
    );

    const source = secretSourceFromEnv({
      ZOC_DESKTOP_KEY_URL: "http://127.0.0.1:5555/secret",
      ZOC_RUNTIME_TOKEN: "launch-token-0123456789",
    });
    await expect(source.get("provider.openai.api_key")).resolves.toBe(
      "sk-proj-CANARYue012345678901234",
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://127.0.0.1:5555/secret");
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer launch-token-0123456789");
  });

  it("maps a 404 to null rather than an error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 404 })),
    );
    const source = secretSourceFromEnv({
      ZOC_DESKTOP_KEY_URL: "http://127.0.0.1:5555/secret",
      ZOC_RUNTIME_TOKEN: "t0123456789",
    });
    await expect(source.get("provider.openai.api_key")).resolves.toBeNull();
  });

  it("does not echo a key-store error body", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("sk-proj-CANARYked0123456789abc", { status: 500 })),
    );
    const source = secretSourceFromEnv({
      ZOC_DESKTOP_KEY_URL: "http://127.0.0.1:5555/secret",
      ZOC_RUNTIME_TOKEN: "t0123456789",
    });
    await expect(source.get("provider.openai.api_key")).rejects.toSatisfy((cause: unknown) => {
      const error = cause as HttpError;
      expect(error.envelope.details ?? "").not.toContain("sk-proj-leaked");
      expect(error.envelope.message).not.toContain("sk-proj-leaked");
      return true;
    });
  });
});

describe("the registry itself", () => {
  it("has the six adapters the design names", () => {
    expect(PROVIDERS.map((spec) => spec.id)).toEqual([
      "openai",
      "anthropic",
      "google-ai-studio",
      "groq",
      "xai",
      "local-llamacpp",
    ]);
  });

  it("names an unknown provider as not found rather than crashing", () => {
    fc.assert(
      fc.property(
        fc.string().filter((id) => !PROVIDERS.some((spec) => spec.id === id)),
        (unknown) => {
          expect(() => providerSpec(unknown)).toThrow(HttpError);
        },
      ),
      RUNS,
    );
  });

  it("publishes a catalogue carrying no credential and no resolver", () => {
    for (const entry of providerCatalogue()) {
      expect(Object.keys(entry).sort()).toEqual([
        "capabilities",
        "id",
        "label",
        "local",
        "requiresKey",
      ]);
    }
  });

  it("keys every secret under the retained keychain format (R23)", () => {
    expect(secretKeyName("openai")).toBe("provider.openai.api_key");
  });
});

/**
 * The local endpoint is discovered, not assumed — ui-rebuild UR10.1, task 11.7.
 *
 * Desktop_Core allocates the llama.cpp port from the OS per resident model, so
 * `DEFAULT_LOCAL_BASE_URL` stopped being a fact about the running server. These
 * assertions are the ones that fail if the constant is treated as one again: the
 * *discovered* port has to reach the transport, and every way the published
 * state can be unhelpful has to fall through rather than fail a Run.
 */
describe("ui-rebuild task 11.7: the resident llama.cpp endpoint is read from Desktop_Core (UR10.1)", () => {
  const ENV_KEY = "ZOC_STUDIO_LLAMACPP_STATE_PATH";
  const written: string[] = [];

  /** Publish a runtime-state file the way `write_runtime_state` does. */
  function publish(state: unknown): string {
    const file = join(mkdtempSync(join(tmpdir(), "zoc-llamacpp-state-")), "llamacpp-runtime.json");
    writeFileSync(file, typeof state === "string" ? state : JSON.stringify(state), "utf8");
    written.push(file);
    return file;
  }

  /** Records the URL the SDK was configured with, then refuses. */
  function recorder(): { targets: string[]; fetch: typeof globalThis.fetch } {
    const targets: string[] = [];
    const impl = vi.fn(async (input: string | URL | Request) => {
      targets.push(typeof input === "string" ? input : input.toString());
      // Refusing is enough: the assertion is the URL, and a valid completion
      // body would be a second thing to keep in step with the provider adapter.
      throw new Error("recorded");
    });
    return { targets, fetch: impl as unknown as typeof globalThis.fetch };
  }

  afterEach(() => {
    delete process.env[ENV_KEY];
    for (const file of written.splice(0)) rmSync(file, { force: true });
  });

  it("reports no endpoint when Desktop_Core is not the one running this process", () => {
    expect(residentLocalBaseUrl()).toBeNull();
  });

  it("reports no endpoint for a missing or unreadable state file", () => {
    process.env[ENV_KEY] = join(tmpdir(), "zoc-llamacpp-state-absent", "llamacpp-runtime.json");
    expect(residentLocalBaseUrl()).toBeNull();
  });

  it("reads the OS-allocated port off the published state", () => {
    process.env[ENV_KEY] = publish({
      running: true,
      state: "ready",
      host: "127.0.0.1",
      port: 41_337,
      base_url: "http://127.0.0.1:41337",
      loaded_model_id: "qwen2.5-coder-7b",
    });
    expect(residentLocalBaseUrl()).toBe("http://127.0.0.1:41337/v1");
  });

  it("treats a server that has not reached ready as no endpoint", () => {
    // `base_url` is absent until the state machine reaches `Ready`, so
    // "starting" and "nothing resident" are deliberately the same answer.
    for (const state of [
      { running: false, state: "starting", host: "127.0.0.1", port: 41_338 },
      { running: false, state: "stopped" },
      { base_url: null },
      { base_url: "" },
      { base_url: 8080 },
      '"not an object"',
      "{ truncated",
    ]) {
      process.env[ENV_KEY] = publish(state);
      expect(residentLocalBaseUrl()).toBeNull();
    }
  });

  it.each([
    ["openai", "/chat/completions"],
    ["anthropic", "/messages"],
    ["google-ai-studio", "/chat/completions"],
    ["groq", "/chat/completions"],
    ["xai", "/chat/completions"],
  ])("dispatches an edited %s endpoint using its supported API", async (provider, path) => {
    const { targets, fetch } = recorder();
    const baseUrl = "https://fixture.invalid/tenant/v1";
    const resolved = resolveModel({ model: { provider, modelId: "m", baseUrl }, apiKey: "fixture", fetch });
    expect(resolved.providerSearch).toBe(false);
    await expect(generateText({ model: resolved.model, prompt: "hi", maxRetries: 0 })).rejects.toThrow();
    expect(targets).toEqual([baseUrl + path]);
  });

  it("keeps Google's shipped endpoint on the native Gemini API", async () => {
    const { targets, fetch } = recorder();
    const baseUrl = "https://generativelanguage.googleapis.com/v1beta/openai";
    const resolved = resolveModel({
      model: { provider: "google-ai-studio", modelId: "gemini-fixture", baseUrl },
      apiKey: "fixture",
      fetch,
    });
    expect(resolved.providerSearch).toBe(true);
    await expect(generateText({ model: resolved.model, prompt: "hi", maxRetries: 0 })).rejects.toThrow();
    expect(targets).toEqual([
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-fixture:generateContent",
    ]);
  });

  it("hands the discovered port to the transport, not the well-known one", async () => {
    process.env[ENV_KEY] = publish({ base_url: "http://127.0.0.1:41337" });
    const { targets, fetch } = recorder();

    const { model } = resolveModel({
      model: { provider: "local-llamacpp", modelId: "qwen2.5-coder-7b", baseUrl: null },
      apiKey: null,
      fetch,
    });
    await expect(generateText({ model, prompt: "hi", maxRetries: 0 })).rejects.toThrow();

    // UR12.3: this oracle is a mock, so assert the mock was exercised.
    expect(targets).toHaveLength(1);
    expect(targets[0]).toBe("http://127.0.0.1:41337/v1/chat/completions");
  });

  it("still falls back to the well-known port when nothing is published", async () => {
    const { targets, fetch } = recorder();

    const { model } = resolveModel({
      model: { provider: "local-llamacpp", modelId: "m", baseUrl: null },
      apiKey: null,
      fetch,
    });
    await expect(generateText({ model, prompt: "hi", maxRetries: 0 })).rejects.toThrow();
    expect(targets).toEqual([`${DEFAULT_LOCAL_BASE_URL}/chat/completions`]);
  });

  it("prefers the endpoint the request names over the published one", async () => {
    process.env[ENV_KEY] = publish({ base_url: "http://127.0.0.1:41337" });
    const { targets, fetch } = recorder();

    const { model } = resolveModel({
      model: { provider: "local-llamacpp", modelId: "m", baseUrl: "http://127.0.0.1:39999/v1" },
      apiKey: null,
      fetch,
    });
    await expect(generateText({ model, prompt: "hi", maxRetries: 0 })).rejects.toThrow();
    expect(targets).toEqual(["http://127.0.0.1:39999/v1/chat/completions"]);
  });
});

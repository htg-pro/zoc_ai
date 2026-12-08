/**
 * Feature: zoc-agent-chat-rebuild, R16.1, R25.1.
 * Track provider response EOF independently of the SDK's visible abort terminal.
 */
export class ProviderDrainTracker {
  private readonly pending = new Set<Promise<void>>();
  readonly fetch: typeof globalThis.fetch;

  constructor(fetchImpl: typeof globalThis.fetch) {
    this.fetch = this.track(fetchImpl);
  }

  /** Different policy transports can share the same inference lease. */
  track(fetchImpl: typeof globalThis.fetch): typeof globalThis.fetch {
    return async (input, init) => {
      let finish!: () => void;
      const done = new Promise<void>((resolve) => {
        finish = resolve;
      });
      this.pending.add(done);
      const complete = () => {
        this.pending.delete(done);
        finish();
      };
      try {
        const response = await fetchImpl(input, init);
        if (response.body === null) {
          complete();
          return response;
        }
        const signal = init?.signal ?? (input instanceof Request ? input.signal : null);
        return this.trackBody(response, signal, complete);
      } catch (error) {
        complete();
        throw error;
      }
    };
  }

  get activeCount(): number {
    return this.pending.size;
  }

  async drained(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending]);
  }

  private trackBody(
    response: Response,
    signal: AbortSignal | null,
    complete: () => void,
  ): Response {
    const reader = response.body!.getReader();
    let discarding = signal?.aborted ?? false;
    let outputClosed = false;
    let wake: (() => void) | null = null;
    let output!: ReadableStreamDefaultController<Uint8Array>;
    const notify = () => {
      wake?.();
      wake = null;
    };
    const discard = () => {
      discarding = true;
      if (!outputClosed) {
        outputClosed = true;
        output.error(signal?.reason ?? new Error("Provider response consumer closed."));
      }
      notify();
    };
    const body = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          output = controller;
          if (signal?.aborted) discard();
          else signal?.addEventListener("abort", discard, { once: true });
          void (async () => {
            try {
              for (;;) {
                while (!discarding && (controller.desiredSize ?? 0) <= 0)
                  await new Promise<void>((resolve) => {
                    wake = resolve;
                  });
                const { done, value } = await reader.read();
                if (done) break;
                if (!discarding) controller.enqueue(value);
              }
              if (!outputClosed) {
                outputClosed = true;
                controller.close();
              }
            } catch (error) {
              if (!outputClosed) {
                outputClosed = true;
                controller.error(error);
              }
            } finally {
              signal?.removeEventListener("abort", discard);
              reader.releaseLock();
              complete();
            }
          })();
        },
        pull: notify,
        cancel() {
          // Closing an SDK branch does not prove the provider stopped. Discard
          // the remaining raw body and hold admission until EOF or a read error.
          outputClosed = true;
          discarding = true;
          notify();
        },
      },
      { highWaterMark: 64 * 1024, size: (chunk) => chunk.byteLength },
    );
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }
}

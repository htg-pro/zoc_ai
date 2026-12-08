import { waitForLanguageServerTrust } from "@/lib/lsp-trust";
import type { ServerName } from "./lsp-registry";

type NativeRead = { kind: "heartbeat" | "closed" } | { kind: "message"; data: string };
const INPUT_LIMIT = 4 * 1024 * 1024;

/** Adapt bounded Tauri stdio IPC to the event surface used by the JSON-RPC reader. */
export class NativeLanguageSocket extends EventTarget {
  private readonly id = crypto.randomUUID();
  private closed = false;
  private starting = false;
  private open = false;
  private queued = 0;
  private writing: Promise<void> = Promise.resolve();
  private invoke?: typeof import("@tauri-apps/api/core").invoke;

  constructor(server: ServerName, root: string | undefined) {
    super();
    // Attach callers' listeners before any setup error is reported.
    queueMicrotask(() => void this.connect(server, root));
  }

  private async connect(server: ServerName, root?: string) {
    try {
      if (!root || !("__TAURI_INTERNALS__" in window))
        throw new Error("Language services require the installed Linux desktop.");
      this.invoke = (await import("@tauri-apps/api/core")).invoke;
      await waitForLanguageServerTrust();
      if (this.closed) return;
      this.starting = true;
      await this.invoke("lsp_open", { server, expectedRoot: root, id: this.id });
      if (this.closed) {
        await this.invoke("lsp_close", { id: this.id });
        return;
      }
      this.open = true;
      this.dispatchEvent(new Event("open"));
      while (!this.closed) {
        const frame = await this.invoke<NativeRead>("lsp_read", { id: this.id });
        if (this.closed) return;
        if (frame.kind === "closed") {
          this.finish(4050, "Language server exited.");
          return;
        }
        if (frame.kind === "message")
          this.dispatchEvent(new MessageEvent("message", { data: frame.data }));
      }
    } catch (error) {
      this.finish(1008, error instanceof Error ? error.message : String(error));
    }
  }

  send(data: string) {
    if (!this.open || this.closed || !this.invoke) throw new Error("Language server is closed.");
    const bytes = new TextEncoder().encode(data).byteLength;
    if (this.queued + bytes > INPUT_LIMIT) {
      this.finish(1008, "Language-server input exceeds the 4 MiB queue limit.");
      throw new Error("Language-server input is too large.");
    }
    this.queued += bytes;
    const invoke = this.invoke;
    this.writing = this.writing
      .then(async () => {
        if (!this.closed) await invoke("lsp_write", { id: this.id, message: data });
      })
      .catch((error) => this.finish(1008, String(error)))
      .finally(() => {
        this.queued -= bytes;
      });
  }

  close() {
    this.finish(1000, "Editor closed.");
  }

  private finish(code: number, reason: string) {
    if (this.closed) return;
    this.closed = true;
    if (this.starting) void this.invoke?.("lsp_close", { id: this.id }).catch(() => {});
    this.dispatchEvent(new CloseEvent("close", { code, reason }));
  }
}

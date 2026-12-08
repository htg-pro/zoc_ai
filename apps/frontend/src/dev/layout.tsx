import type { ReactNode } from "react";

/* Shared furniture for the two dev routes.
 *
 * `/dev/primitives` and `/dev/states` are the same kind of page — a scroll of
 * titled cards you hold against `new_disgn/png/` — so the frame is here rather
 * than copied into both. Nothing else imports this: it ships in no screen, and
 * the lazy import in `App.tsx` keeps it out of the initial chunk.
 */
export function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="font-ui text-[16px] text-text-0">{title}</h2>
      <div className="flex flex-col gap-3 rounded-card border border-border bg-bg-2 p-4">
        {children}
      </div>
    </section>
  );
}

export function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center gap-4">
      <span className="w-[168px] shrink-0 font-mono text-[10.5px] uppercase tracking-[0.06em] text-text-3">
        {label}
      </span>
      <div className="flex flex-wrap items-center gap-2">{children}</div>
    </div>
  );
}

/**
 * A fixed-height framed region, so the four states of one surface are the same
 * size on screen.
 *
 * That is the whole point of `/dev/states`: a loading state that is 40px taller
 * than the loaded one is a layout shift, and the only way to see it is to put
 * them in identical boxes and look.
 */
export function Stage({
  label,
  height = 232,
  children,
}: {
  label: string;
  height?: number;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
      <span className="font-mono text-[10px] uppercase tracking-[0.06em] text-text-3">{label}</span>
      <div
        className="flex min-w-0 flex-col overflow-hidden rounded-card border border-border bg-bg-1"
        style={{ height }}
      >
        {children}
      </div>
    </div>
  );
}

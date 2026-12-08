import { useSyncExternalStore } from "react";
import { X } from "lucide-react";
import { IconButton } from "@/components/ui/IconButton";
import { currentNotices, dismissNotice, subscribeToNotices } from "@/lib/notify";

/** Shared host outcomes remain visible even when their original panel has closed. */
export function NoticeRegion() {
  const notices = useSyncExternalStore(subscribeToNotices, currentNotices);
  const notice = notices.at(-1);
  if (!notice) return null;
  return (
    <div
      role={notice.level === "error" ? "alert" : "status"}
      className="flex shrink-0 items-center gap-2 border-b border-border bg-bg-1 px-3 py-1 font-ui text-[11.5px] text-text-1"
    >
      <div className="min-w-0 flex-1 break-words">
        <span>{notice.title}</span>
        {notice.description ? <span className="ml-2 text-text-2">{notice.description}</span> : null}
      </div>
      <IconButton icon={X} label="Dismiss notification" onClick={() => dismissNotice(notice.id)} />
    </div>
  );
}

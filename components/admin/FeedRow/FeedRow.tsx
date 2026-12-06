import { AppEventLog } from "~/types";
import { LogAppEventType } from "~/utils/events/appEvents.server";
import { FeedBadge } from "../FeedBadge/FeedBadge";
import { FeedChip } from "../FeedChip/FeedChip";
import { Pencil } from "lucide-react";

export type FeedRowProps = {
  appEventLog: AppEventLog;
  onNotesClick?: (appEventLog: AppEventLog) => void;
};

export function FeedRow({ appEventLog, onNotesClick }: FeedRowProps) {
  function formatDate(dateStr: string) {
    return new Date(dateStr).toLocaleString("en-US", {
      month: "2-digit",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
    });
  }

  const details =
    appEventLog?.event_details && typeof appEventLog.event_details == "object"
      ? appEventLog.event_details
      : {};

  const borderMap: Record<LogAppEventType, string> = {
    user_log_in: "",
    user_new: "",
    error: "",
    warning: "",
    info: "",
    log: "",
    conversation_started: "border-l-4 border-l-green-400",
    conversation_ended: "",
    user_spoke: "",
    agent_spoke: "",
    agent_log: "",
    agent_webhook: "",
    agent_webhook_rag: "",
    purchase: "border-l-4 border-l-green-400",
    funnel: "",
    clip_played: "",
  };

  const eventType = appEventLog?.event_type as LogAppEventType | undefined;

  const borderClass = eventType ? borderMap[eventType] : "";

  return (
    <div
      className={`grow flex flex-row gap-3 justify-start items-center p-2 rounded-sm bg-white border border-slate-200 ${borderClass}`}
    >
      <FeedBadge
        className="shrink-0"
        appEventType={appEventLog.event_type as LogAppEventType}
      />
      <div className="flex flex-col gap-2 grow">
        <span className="text-xs text-slate-700 text-left">
          {formatDate(appEventLog.created_at)}
        </span>
        <div className="flex flex-col gap-3 text-left">
          <span>{appEventLog.event_message}</span>
          {/* chip row */}
          <div className="flex flex-row gap-1 justify-start items-center">
            {Object.entries(details).map(([key, value]) => (
              <FeedChip key={key} objKey={key} value={value?.toString()} />
            ))}
          </div>
        </div>
      </div>
      <div className="shrink-0 flex-col gap-2 justify-center items-center">
        <button
          className="flex flex-row gap-1 justify-center items-center border border-slate-500 bg-slate-100 rounded p-2 text-sm"
          onClick={() => onNotesClick?.(appEventLog)}
        >
          <Pencil strokeWidth={1} size={16} />
          <span>{appEventLog.qa ? "View Notes" : "Notes"}</span>
        </button>
      </div>
    </div>
  );
}

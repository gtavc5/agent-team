import type { ProjectLink } from "../domain/client";

// Whether a project session reports to the lead, as the user switches it.
// The lead itself has no switch.
export function ReportSwitch({
  link,
  onSet,
  className = "ws-report-btn",
}: {
  link?: ProjectLink;
  onSet: (reports: boolean) => void;
  className?: string;
}) {
  if (link?.role !== "worker") return null;
  const reports = !link.unreported;
  return (
    <button
      className={`${className ? `${className} ` : ""}report-switch${reports ? " on" : ""}`}
      aria-pressed={reports}
      title={
        reports
          ? "Reports to the project's lead, which may send it work. Click to stop: it keeps reading the board and history"
          : "Your own session: the lead neither hears from it nor sends it work. Click to report to the lead"
      }
      onClick={() => onSet(!reports)}
    >
      {reports ? "Reports to lead" : "Not reporting"}
    </button>
  );
}

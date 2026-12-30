import { useWorkspaceT } from "../ui/i18n/workspace";
import type { ProjectLink } from "../domain/client";
import { ActionMenu } from "../ui/ActionMenu";
import { Icon } from "../ui/Icon";

type ReportingProps = {
  link?: ProjectLink;
  onSet: (reports: boolean) => void;
  className?: string;
};

export function ReportingAction({ link, onSet }: ReportingProps) {
  if (link?.role !== "worker") return null;
  const enable = !!link.unreported;
  const action = enable ? "Report to lead" : "Stop reporting";
  return (
    <button type="button" className="reporting-action" onClick={() => onSet(enable)}>
      <span>
        {action}
        <small>
          {enable
            ? link.isolated
              ? "Reporting limits access to the assigned task"
              : "Enables board and issue edits"
            : "Cancels pending lead assignments, retries and reviews"}
        </small>
      </span>
    </button>
  );
}

export function ReportingMenu({ link, onSet }: ReportingProps) {
  if (link?.role !== "worker") return null;
  const label = link.unreported ? "Not reporting" : "Reports to lead";
  return (
    <ActionMenu
      label={label}
      triggerClass={`btn-inline btn-quiet ws-report-btn${link.unreported ? "" : " is-reporting"}`}
      triggerContent={
        <>
          {label}
          <Icon name="chevronDown" />
        </>
      }
      listClass="reporting-menu"
    >
      <ReportingAction link={link} onSet={onSet} />
    </ActionMenu>
  );
}

export function ReportSwitch({ link, onSet }: ReportingProps) {
  const tr = useWorkspaceT();
  if (link?.role !== "worker") return null;
  const reports = !link.unreported;
  return (
    <button
      className="report-switch"
      aria-pressed={reports}
      title={reports ? tr("reportsToLeadTitle") : tr("notReportingTitle")}
      onClick={() => onSet(!reports)}
    >
      {reports ? tr("reportsToLead") : tr("notReporting")}
    </button>
  );
}

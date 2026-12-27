import { useMedia } from "../ui/useMedia";
import { usePanelT } from "../ui/i18n/panels";
import { PHONE } from "../ui/viewportFacts";
import { ActionMenu } from "../ui/ActionMenu";
import { Icon, type IconName } from "../ui/Icon";
import { telemetryTarget } from "../ui/telemetryEvents";

export interface RailItem {
  id: string;
  label: string;
  icon: IconName;
  active: boolean;
  // Opens a page over everything rather than a panel beside the chat.
  page?: boolean;
  quiet?: boolean;
  telemetry?: Parameters<typeof telemetryTarget>[0];
  onClick: () => void;
}

function panelButton(item: RailItem, showLabel: boolean) {
  const props = {
    "aria-pressed": item.active,
    onClick: item.onClick,
    ...telemetryTarget(item.telemetry),
  };
  return showLabel ? (
    <button
      key={item.id}
      type="button"
      className="btn-inline btn-quiet"
      aria-label={item.label}
      title={item.label}
      {...props}
    >
      <Icon name={item.icon} />
      <span className="clip">{item.label}</span>
    </button>
  ) : (
    <button
      key={item.id}
      type="button"
      className={`rail-btn${item.page ? " rail-page" : ""}${item.quiet ? " rail-btn-quiet" : ""}`}
      aria-label={item.label}
      title={item.label}
      {...props}
    >
      <Icon name={item.icon} />
    </button>
  );
}

export function Rail({
  items,
  className,
  compact,
}: {
  items: RailItem[];
  className: "side-rail" | "header-rail";
  compact?: boolean;
}) {
  const t = usePanelT();
  const phone = useMedia(PHONE);
  // Unmount the phone menu on rotation, even if its popover was open.
  if (phone !== (className === "header-rail")) return null;
  const primary = (item: RailItem) => !phone || (!compact && (item.page || item.id === "files"));
  return (
    <nav className={className} aria-label={t("panelsNavLabel")} data-compact={compact || undefined}>
      {items.filter(primary).map((item) => panelButton(item, false))}
      {phone && (
        <ActionMenu label="More panels" triggerClass="rail-btn" listClass="rail-actions">
          {items.filter((item) => !primary(item)).map((item) => panelButton(item, true))}
        </ActionMenu>
      )}
    </nav>
  );
}

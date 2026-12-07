import type { MessageOrigin } from "../domain/client";
import { t } from "../ui/i18n/chat";
export function originLabel(from: MessageOrigin): string {
  if (from.role === "lead") return t("originLead");
  if (from.role === "panel") return t("originPanel", { name: from.name });
  return from.role === "peer" ? t("originPeer", { name: from.name }) : from.name;
}

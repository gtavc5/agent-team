import type { AgentInfo } from "../domain/client";
import { formatPicksMessage, recipientFor, type PickItem } from "./multiSelect";
import { uploadRegionSnapshot } from "./regionCapture";
import { uploadOriginalImage } from "./uploadImage";

export async function prepareAnnotations(
  picks: PickItem[],
  note: string,
  agents: AgentInfo[],
  target: string | null,
) {
  const { token } = recipientFor(agents, note, target);
  const [snapshot, images] = await Promise.all([
    picks.some((p) => p.region?.dump) ? uploadRegionSnapshot(picks) : null,
    Promise.all(picks.flatMap((p) => (p.region?.file ? [uploadOriginalImage(p.region.file)] : []))),
  ]);
  return { text: formatPicksMessage(picks, note, token, snapshot), images };
}

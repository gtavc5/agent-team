import { formatPicksMessage, type PickItem } from "./multiSelect";
import { uploadRegionSnapshot } from "./regionCapture";
import { uploadOriginalImage } from "./uploadImage";

export async function prepareAnnotations(picks: PickItem[], note: string, recipient?: string) {
  const [snapshot, images] = await Promise.all([
    picks.some((p) => p.region?.dump) ? uploadRegionSnapshot(picks) : null,
    Promise.all(picks.flatMap((p) => (p.region?.file ? [uploadOriginalImage(p.region.file)] : []))),
  ]);
  return { text: formatPicksMessage(picks, note, recipient, snapshot), images };
}

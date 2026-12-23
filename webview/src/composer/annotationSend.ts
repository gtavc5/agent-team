import { formatPicksMessage, orderedCropFiles, type PickItem } from "./multiSelect";
import { uploadRegionSnapshot } from "./regionCapture";
import { uploadOriginalImage } from "./uploadImage";

export async function prepareAnnotations(picks: PickItem[], note: string, imageOffset = 0) {
  const [snapshot, images] = await Promise.all([
    picks.some((p) => p.region?.dump) ? uploadRegionSnapshot(picks) : null,
    Promise.all(orderedCropFiles(picks).map((file) => uploadOriginalImage(file))),
  ]);
  return { text: formatPicksMessage(picks, note, snapshot, imageOffset), images };
}

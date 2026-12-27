import { formatPicksMessage, orderedCropFiles, type PickItem } from "./multiSelect";
import { uploadRegionSnapshot } from "./regionCapture";
import { uploadImages, type PendingImage } from "./uploadImage";

export async function prepareAnnotations(
  picks: PickItem[],
  note: string,
  attachments: PendingImage[] = [],
  usesPi = () => false,
) {
  const snapshot = picks.some((p) => p.region?.dump) ? await uploadRegionSnapshot(picks) : null;
  const groups = await uploadImages(attachments, orderedCropFiles(picks), usesPi);
  const imageOffset = groups.slice(0, attachments.length).flat().length;
  const counts = groups.slice(attachments.length).map((group) => group.length);
  return {
    text: formatPicksMessage(picks, note, snapshot, imageOffset, counts),
    images: groups.flat(),
  };
}

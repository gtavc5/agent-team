export interface Wallpaper {
  blob: Blob;
  width: number;
  height: number;
  originalSize: number;
}

export async function transcode(file: File): Promise<Wallpaper> {
  if (!file.type.startsWith("image/")) throw new Error("Expected an image");
  const image = await createImageBitmap(file);
  const canvas = document.createElement("canvas");
  try {
    const scale = Math.min(1, 2048 / Math.max(image.width, image.height));
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Cannot draw image");
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
  } finally {
    image.close();
  }
  const encode = (type: string, quality: number) =>
    new Promise<Blob | null>((resolve) => {
      // Browsers can silently encode PNG if the requested format is unsupported.
      canvas.toBlob((blob) => resolve(blob?.type === type ? blob : null), type, quality);
    });
  const blob = (await encode("image/webp", 0.85)) ?? (await encode("image/jpeg", 0.86));
  if (!blob) throw new Error("Cannot encode image");
  return { blob, width: canvas.width, height: canvas.height, originalSize: file.size };
}

// Read on startup, write a transcoded image on selection, delete on explicit clear.
// Wait for commit, since the write request can succeed before a quota abort.
export async function storedWallpaper(value?: Wallpaper | null): Promise<Wallpaper | null> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("yaat-appearance", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("preferences");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(new Error("Cannot open wallpaper storage", { cause: request.error }));
  });
  try {
    return await new Promise<Wallpaper | null>((resolve, reject) => {
      const transaction = db.transaction(
        "preferences",
        value === undefined ? "readonly" : "readwrite",
      );
      const store = transaction.objectStore("preferences");
      const read = value === undefined ? store.get("wallpaper") : null;
      if (value === null) store.delete("wallpaper");
      else if (value) store.put(value, "wallpaper");
      transaction.onabort = () =>
        reject(new Error("Wallpaper transaction failed", { cause: transaction.error }));
      transaction.oncomplete = () => {
        const saved = (read?.result as Wallpaper | undefined) ?? value ?? null;
        if (
          saved !== null &&
          (!(saved.blob instanceof Blob) ||
            !["image/webp", "image/jpeg"].includes(saved.blob.type) ||
            !Number.isFinite(saved.width) ||
            !Number.isFinite(saved.height) ||
            !Number.isFinite(saved.originalSize))
        ) {
          reject(new Error("Invalid wallpaper record"));
        } else resolve(saved);
      };
    });
  } finally {
    db.close();
  }
}

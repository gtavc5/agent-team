import type { MessageAttachment } from "../domain/client";

function compressToBlob(file: File, maxDim = 1600, quality = 0.85): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const src = URL.createObjectURL(file);
    img.onload = () => {
      try {
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          const scale = maxDim / Math.max(width, height);
          width = Math.round(width * scale);
          height = Math.round(height * scale);
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        canvas.getContext("2d")!.drawImage(img, 0, 0, width, height);
        canvas.toBlob(
          (blob) => {
            URL.revokeObjectURL(src);
            if (blob) resolve(blob);
            else reject(new Error("toBlob returned null"));
          },
          "image/jpeg",
          quality,
        );
      } catch (e) {
        URL.revokeObjectURL(src);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(src);
      reject(new Error(`Failed to load image: ${file.name}`));
    };
    img.src = src;
  });
}

export async function uploadImage(file: File): Promise<{ name: string; url: string }> {
  let blob: Blob;
  try {
    blob = await Promise.race([
      compressToBlob(file),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Compression timeout")), 10000),
      ),
    ]);
  } catch {
    blob = file;
  }
  return uploadOriginalImage(file, blob);
}

export async function uploadOriginalImage(file: File, blob: Blob = file) {
  const contentType = blob.type || "image/jpeg";
  const res = await fetch("upload", {
    method: "POST",
    headers: {
      "Content-Type": contentType,
      // Fetch headers require ISO-8859-1; encode non-ASCII names like "截图.png".
      "X-Filename": encodeURIComponent(file.name),
    },
    credentials: "include",
    body: blob,
  });
  if (!res.ok) throw new Error(`Upload failed: ${res.status}`);
  return res.json() as Promise<{ name: string; url: string }>;
}

export async function uploadFile(file: File): Promise<MessageAttachment> {
  const res = await fetch(`api/upload?filename=${encodeURIComponent(file.name)}`, {
    method: "POST",
    credentials: "include",
    body: file,
  });
  if (!res.ok) throw new Error(`Upload failed: ${res.status}`);
  const { url } = (await res.json()) as { url?: unknown };
  if (typeof url !== "string" || !url.startsWith("uploads/file-"))
    throw new Error("Invalid file upload response");
  return { name: file.name, url };
}

// Upload ingestion and backend dispatch must identify the same image from its bytes.
export function detectImageExt(bytes: Buffer): string | null {
  if (bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return ".png";
  if (bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))) return ".jpg";
  if (/^GIF8[79]a$/.test(bytes.toString("ascii", 0, 6))) return ".gif";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP")
    return ".webp";
  return null;
}

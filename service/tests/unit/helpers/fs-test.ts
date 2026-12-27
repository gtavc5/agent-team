import * as fs from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, relative, sep } from "node:path";

// Build scratch instances independently of the production layout and permission helpers.
export const read = (path: string) => fs.readFileSync(path, "utf8");

// A running foreground server may change timestamps, but not files, modes or symlink targets.
export function inventory(root: string, scope: "repo" | "outside-instance" = "repo") {
  const entries = fs.readdirSync(root, { recursive: true, withFileTypes: true });
  const paths = entries.map(({ parentPath, name }) => join(parentPath, name)).sort();
  return [root, ...paths].flatMap((file) => {
    const name = relative(root, file);
    if (scope === "outside-instance" && name.split(sep)[0] === ".yaat") return [];
    const stat = fs.lstatSync(file, { bigint: true });
    const data = stat.isFile()
      ? createHash("sha256").update(fs.readFileSync(file)).digest("hex")
      : null;
    return [[name, stat.mode, stat.isSymbolicLink() ? fs.readlinkSync(file) : data]];
  });
}

export function seedFile(path: string, content: string | Buffer, mode = 0o644) {
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.writeFileSync(path, content, { mode });
  return path;
}

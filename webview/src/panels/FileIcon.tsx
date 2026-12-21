import { useSyncExternalStore } from "react";

type IconTable = typeof import("./vscode-icons.json");
let table: IconTable | null = null;
let loading = false;
const listeners = new Set<() => void>();
const getTable = () => table;

// Opening a file or quoting lines never waits for the optional icon theme.
// Only fetch its filename dictionary once a file/folder icon is visible.
function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!table && !loading) {
    loading = true;
    void import("./vscode-icons.json").then(
      (module) => {
        table = module.default;
        for (const notify of listeners) notify();
      },
      () => {
        loading = false;
      },
    );
  }
  return () => {
    listeners.delete(listener);
  };
}
const lookup = (items: Record<string, number>, key: string) =>
  Object.hasOwn(items, key) ? items[key] : undefined;

// The icon vscode-icons gives a file or folder in VS Code: a file by its
// name, its longest extension, its language (folded into both by
// scripts/dev/vscode-icons.ts), else the default one; a folder by its name.
function iconName(table: IconTable, name: string, dir: boolean): string {
  const base = (name.replace(/\/+$/, "").split("/").pop() ?? name).toLowerCase();
  if (dir) return table.icons[lookup(table.folders, base) ?? table.folder];
  let index = lookup(table.names, base);
  const parts = base.split(".");
  for (let k = 1; index === undefined && k < parts.length; k++)
    index = lookup(table.exts, parts.slice(k).join("."));
  return table.icons[index ?? table.file];
}

export function FileIcon({ name, dir = false }: { name: string; dir?: boolean }) {
  const theme = useSyncExternalStore(subscribe, getTable);
  const icon = theme ? iconName(theme, name, dir) : dir ? "default_folder" : "default_file";
  return (
    <img
      className="file-icon"
      src={`file-icons/${icon}.svg`}
      alt=""
      width={16}
      height={16}
      draggable={false}
    />
  );
}

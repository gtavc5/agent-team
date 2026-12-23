const previewPath = /\/preview\/([a-f0-9]{8})\/(?:index\.html)?$/;

export function uiTarget(href: string): string {
  return previewPath.exec(new URL(href).pathname)?.[1] ?? "production";
}

export function productionRoot(href: string): URL {
  return new URL(uiTarget(href) === "production" ? "./" : "../../", href);
}

export function uiUrl(href: string, id: string, workspace: string | null): string {
  const root = productionRoot(href);
  const target = id === "production" ? root : new URL(`preview/${id}/`, root);
  if (workspace) target.searchParams.set("ws", workspace);
  return target.href;
}

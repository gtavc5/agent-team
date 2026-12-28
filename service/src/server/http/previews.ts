import { diskSpelling, relativeUnder } from "../../storage/path-identity";
import { previewId } from "../../storage/ui-release";
import { execFile } from "child_process";
import * as fs from "fs";
import type * as http from "http";
import * as path from "path";
import { promisify } from "util";
import { Assets } from "./assets";
import { hiddenConsoleOptions } from "../../storage/hidden-console";

const git = promisify(execFile);

export function parseUiRoute(pathname: string) {
  const match = /^\/preview(?:\/([^/]*)(\/.*)?)?$/.exec(pathname);
  if (!match) return { pathname, id: null };
  return { pathname: match[2] ?? "", id: match[1] ?? "" };
}

export function localRequest(req: http.IncomingMessage) {
  const peer = req.socket.remoteAddress;
  return (
    (peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1") &&
    /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(req.headers.host ?? "") &&
    !Object.keys(req.headers).some((h) =>
      /^(?:forwarded$|x-forwarded-|x-real-ip$|via$|cf-connecting-ip$|true-client-ip$)/.test(h),
    )
  );
}

export interface WorkspaceMatchInfo {
  id: string;
  cwd: string;
  hostId: string;
  archived: boolean;
}

export interface PreviewInfo {
  id: string;
  label: string;
  branch: string;
  buildId: string;
  publishedAt: number;
}

interface Target {
  root: string;
  label: string;
  branch: string;
  assets: Assets;
}

export class Previews {
  private targets = new Map<string, Target>();
  private expires = 0;
  private refreshing?: Promise<void>;

  constructor(private anchor?: string) {}

  private async discover() {
    const next = new Map<string, Target>();
    const seen = new Set<string>();
    try {
      if (!this.anchor || !fs.existsSync(path.join(this.anchor, ".git"))) {
        this.targets.clear();
        return;
      }
      const { stdout } = await git(
        "git",
        ["-C", this.anchor, "worktree", "list", "--porcelain", "-z"],
        { ...hiddenConsoleOptions, timeout: 2000 },
      );
      for (const record of stdout.split("\0\0")) {
        const [line, ...fields] = record.split("\0");
        if (!line.startsWith("worktree ") || fields.some((f) => f.startsWith("prunable"))) continue;
        const root = diskSpelling(line.slice(9));
        try {
          if (fs.realpathSync.native(root) !== root) continue;
        } catch {
          continue;
        }
        const id = previewId(root);
        if (seen.has(id)) {
          next.delete(id);
          continue;
        }
        seen.add(id);
        const label = path.basename(root);
        const branch =
          fields
            .find((f) => f.startsWith("branch refs/heads/"))
            ?.slice("branch refs/heads/".length) ?? "HEAD";
        const old = this.targets.get(id);
        const assets =
          old?.root === root
            ? old.assets
            : new Assets(path.join(root, "dist", "webview-preview"), (html, build, workspace) =>
                previewHtml(html, label, build, workspace),
              );
        next.set(id, { root, label, branch, assets });
      }
    } catch {
      next.clear();
    }
    this.targets = next;
  }

  async list(filter: string | null = null) {
    if (Date.now() >= this.expires) {
      this.refreshing ??= this.discover().finally(() => {
        this.expires = Date.now() + 2000;
        this.refreshing = undefined;
      });
      await this.refreshing;
    }
    return [...this.targets].flatMap(([id, { root, label, branch, assets }]) => {
      if (filter !== null && id !== filter) return [];
      const release = assets.release();
      if (!release) return [];
      const { buildId, publishedAt } = release;
      return [{ root, info: { id, label, branch, buildId, publishedAt }, assets, release }];
    });
  }
}

export function matchWorkspacesToPreviews(
  targets: ReadonlyArray<{ root: string; info: PreviewInfo }>,
  workspaces: ReadonlyArray<WorkspaceMatchInfo>,
): Map<string, string[]> {
  const matched = new Map<string, string[]>();
  if (targets.length === 0 || workspaces.length === 0) return matched;

  for (const ws of workspaces) {
    if (ws.archived || ws.hostId !== "local" || !ws.cwd) continue;
    let canonicalCwd: string;
    try {
      canonicalCwd = fs.realpathSync.native(ws.cwd);
    } catch {
      continue;
    }
    let bestId: string | null = null;
    let bestLen = -1;
    for (const target of targets) {
      const root = target.root;
      if (relativeUnder(root, canonicalCwd) !== undefined) {
        if (root.length > bestLen) {
          bestLen = root.length;
          bestId = target.info.id;
        }
      }
    }
    if (bestId) {
      const list = matched.get(bestId);
      if (list) list.push(ws.id);
      else matched.set(bestId, [ws.id]);
    }
  }
  return matched;
}

function previewHtml(html: string, label: string, buildId: string, workspace: string | null) {
  const escaped = label
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

  // Keep recovery outside React and the app layout so a broken module can never
  // hide the exit. The links also work with scripting disabled.
  const head = `<style>
#ui-rescue{position:fixed;top:calc(8px + env(safe-area-inset-top,0px));left:10px;right:10px;z-index:2147483647;max-width:440px;margin:0 auto;display:flex;align-items:center;flex-wrap:wrap;gap:8px;padding:10px 12px;border-radius:12px;background:#2c313a;color:#edf0f6;box-shadow:0 12px 40px #0006;font:13px/1.4 system-ui,sans-serif}
html[data-ui-boot="booting"] #ui-rescue,html[data-ui-boot="ready"] #ui-rescue{display:none}
#ui-rescue div{flex:1 0 110px;min-width:0}
#ui-rescue span{display:block;color:#bdc6d5;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#ui-rescue a{display:inline-flex;align-items:center;min-height:36px;padding:0 10px;border-radius:8px;background:#414b5e;color:#fff;font:inherit;text-decoration:none}
</style><script>(() => {
const root=document.documentElement;
root.dataset.uiBoot="booting";
const timer=setTimeout(()=>show("Still starting…"),2000);
let message;
function sync(){
 const el=document.getElementById("ui-rescue");
 if(!el)return;
 if(message)el.querySelector("strong").textContent=message;
 const dest=new URL("../../",location.href);
 const ws=new URLSearchParams(location.search).get("ws");
 if(ws)dest.searchParams.set("ws",ws);
 el.querySelector("[data-production]").href=dest.href;
 el.querySelector("[data-retry]").onclick=e=>{e.preventDefault();location.reload()};
}
function show(text){
 clearTimeout(timer);
 root.dataset.uiBoot="error";
 message=text;
 sync();
}
const startupError=()=>{
 if(root.dataset.uiBoot==="booting")show("Preview couldn’t start.");
};
window.addEventListener("error",e=>{
 if(e instanceof ErrorEvent||e.target?.tagName==="SCRIPT")startupError();
},true);
window.addEventListener("unhandledrejection",startupError);
window.addEventListener("ui:ready",()=>{clearTimeout(timer);root.dataset.uiBoot="ready"});
window.addEventListener("ui:fatal",()=>show("Preview crashed."));
document.addEventListener("DOMContentLoaded",sync,{once:true});
})();</script>`;
  const production = "../../" + (workspace ? "?ws=" + encodeURIComponent(workspace) : "");
  const overlay = `<aside id="ui-rescue" role="alert" data-build="${buildId}"><div><strong>Preview couldn’t start.</strong><span>${escaped}</span></div><a href="" data-retry>Retry</a><a href="${production}" data-production>Back to Production</a></aside>`;
  return html
    .replace(
      /href="(?:\.\/)?(manifest\.webmanifest|icons\/apple-touch-icon\.png)"/g,
      'href="../../$1"',
    )
    .replace(/<head\b[^>]*>/i, (tag) => tag + head)
    .replace(/<body\b[^>]*>/i, (tag) => tag + overlay);
}

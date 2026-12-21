import * as fs from "node:fs";
import * as path from "node:path";
import { writeAtomicText } from "../storage/atomic-write";
import { hostPaths } from "../storage/host-paths";
import { ensurePrivateDir } from "../storage/layout";

const skill = `---
name: agent-browser
description: Use agent-browser to inspect and interact with websites, test web UI, take screenshots, or attach to authorized Chrome sessions over CDP.
---

Use the installed agent-browser CLI. Check its version and help before relying on optional flags.
Give each task a short, unique --session name and repeat it on every command. Start with an isolated browser:

    agent-browser --session ui-check open <url>
    agent-browser --session ui-check snapshot -i
    agent-browser --session ui-check click @e1
    agent-browser --session ui-check screenshot <file>
    agent-browser --session ui-check close

Refresh the snapshot after navigation or DOM changes. Verify the resulting page state.
Keep credentials, cookies and private page data out of logs and screenshots.

## Existing Chrome

Only attach when the user authorized access to that profile. A session isolates CLI state,
but attached clients share tabs and cookies. Check the selected tab first. Leave existing
tabs and the user's browser open. Use a fresh session for each connection target.

    agent-browser --session local-check --auto-connect tab
    agent-browser --session port-check --cdp <port> snapshot -i

For Chrome 144+, enable remote debugging at chrome://inspect/#remote-debugging
and have the user approve Chrome's connection prompt.

## Remote Chrome

Use the YAAT host's configured [browser] loopback port (default 9222):

    agent-browser --session remote-check --cdp 9222 tab
    agent-browser --session remote-check --cdp 9222 snapshot -i

The Chrome machine runs the standalone script from the YAAT checkout, for example:

    node scripts/browser-bridge.mjs --ssh <host> --remote-socket '~/.cache/yaat/cdp.sock'

The remote socket must match [browser].socket in YAAT. For TCP forwarding, the bridge
handles authentication. Never put tokens in CLI arguments. After sleep or a Chrome
restart, wait for SSH to reconnect and retry discovery at /json/version on the local
port. Do not silently switch to another browser if the requested connection fails.
`;

// Pi's skills directory may link directly into the host profile. Register a
// separate resource through settings so neither host nor local skills are edited.
export function browserSkill(dir: string, source: string) {
  const local = path.join(dir, "skills");
  const roots = [path.join(source, "skills")];
  if (fs.lstatSync(local, { throwIfNoEntry: false })?.isDirectory()) roots.push(local);
  roots.push(hostPaths().userSkills);
  for (const root of roots) {
    for (const name of ["agent-browser/SKILL.md", "agent-browser.md"]) {
      const file = path.join(root, name);
      if (fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
    }
  }

  const file = path.join(dir, "managed-skills", "agent-browser", "SKILL.md");
  ensurePrivateDir(path.dirname(file), dir);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw Error("Expected a regular managed skill file");
  if (!stat || fs.readFileSync(file, "utf8") !== skill) writeAtomicText(file, skill);
  return file;
}

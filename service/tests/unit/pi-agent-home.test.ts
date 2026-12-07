import * as fs from "node:fs";
import * as path from "node:path";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { inspectPiAcpLocalAuth } from "../../src/session/acp/auth";
import { prepareControlledPiAgentHome } from "../../src/session/pi-agent-home";
import { yaatLayout } from "../../src/storage/layout";
import { testDirectory } from "./helpers/temp-directory";

it("loads host skills and override instructions in managed Pi and removes obsolete links", async () => {
  const root = testDirectory("pi-agent-home-");
  const source = path.join(root, "agent");
  const cwd = path.join(root, "repo");
  const instance = path.join(root, "instance");
  const dir = yaatLayout(instance).piHomeDir;
  const skillDir = path.join(source, "skills", "sample");
  const override = "AGENTS.override.md";
  const obsolete = "AGENTS.local.md";
  // Windows junctions are available independently of the privilege for file symlinks.
  const fileLinks = process.platform !== "win32";
  fs.mkdirSync(skillDir, { recursive: true });
  fs.mkdirSync(cwd);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, "SKILL.md"),
    "---\nname: sample\ndescription: Sample host skill\n---\nHost skill content.\n",
  );
  fs.writeFileSync(path.join(source, obsolete), "Obsolete host file");
  fs.writeFileSync(path.join(cwd, "AGENTS.md"), "Repository instructions");
  if (fileLinks) {
    fs.writeFileSync(path.join(source, override), "Host override");
    fs.writeFileSync(path.join(source, "AGENTS.md"), "Host default");
    fs.symlinkSync(path.join(source, obsolete), path.join(dir, obsolete), "file");
  }

  const prepare = () => prepareControlledPiAgentHome({}, instance, source);
  expect(prepare().piAgentDir).toBe(dir);
  expect(fs.lstatSync(path.join(dir, obsolete), { throwIfNoEntry: false })).toBeUndefined();
  const resources = new DefaultResourceLoader({ cwd, agentDir: dir });
  await resources.reload();
  expect(resources.getSkills().skills.map((skill) => skill.name)).toContain("sample");
  expect(resources.getAgentsFiles().agentsFiles.map((file) => file.content)).toEqual([
    ...(fileLinks ? ["Host override"] : []),
    "Repository instructions",
  ]);
  for (const name of fileLinks ? ["skills", override] : ["skills"])
    expect(fs.lstatSync(path.join(dir, name)).isSymbolicLink()).toBe(true);

  fs.rmSync(path.join(source, "skills"), { recursive: true });
  if (fileLinks) fs.unlinkSync(path.join(source, override));
  prepare();
  for (const name of ["skills", override])
    expect(fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false })).toBeUndefined();
  await resources.reload();
  expect(resources.getSkills().skills.map((skill) => skill.name)).not.toContain("sample");
  expect(resources.getAgentsFiles().agentsFiles.map((file) => file.content)).toEqual([
    ...(fileLinks ? ["Host default"] : []),
    "Repository instructions",
  ]);
  expect(fs.readFileSync(path.join(source, obsolete), "utf8")).toBe("Obsolete host file");
});

it.runIf(process.platform === "win32")(
  "keeps refreshed credentials and synchronizes managed file resources without developer mode",
  () => {
    const root = testDirectory("pi-home-seed-"),
      source = path.join(root, "agent"),
      instance = path.join(root, "instance");
    const dir = yaatLayout(instance).piHomeDir;
    fs.mkdirSync(source);
    for (const name of ["auth.json", "models.json", "AGENTS.override.md"])
      fs.writeFileSync(path.join(source, name), name === "auth.json" ? "{}" : "initial");
    const sync = () => prepareControlledPiAgentHome({}, instance, source);
    sync();
    const auth = path.join(dir, "auth.json");
    const hostAuth = path.join(source, "auth.json");
    const login = JSON.stringify({ "antigravity-acp": { type: "api_key", key: "fixture" } });
    fs.writeFileSync(hostAuth, login);
    if (!fs.lstatSync(auth).isSymbolicLink()) {
      const lock = auth + ".lock";
      fs.mkdirSync(lock);
      try {
        sync();
        expect(fs.readFileSync(auth, "utf8")).toBe("{}");
      } finally {
        fs.rmdirSync(lock);
      }
    }
    sync();
    expect(fs.readFileSync(auth, "utf8")).toBe(login);
    // On privileged hosts, replace the link to simulate Pi's private refreshed copy.
    if (fs.lstatSync(auth).isSymbolicLink()) fs.unlinkSync(auth);
    fs.writeFileSync(auth, "{}");
    fs.writeFileSync(path.join(source, "models.json"), "updated");
    sync();
    expect(fs.readFileSync(auth, "utf8")).toBe("{}");
    expect(fs.readFileSync(hostAuth, "utf8")).toBe(login);
    expect(inspectPiAcpLocalAuth(source, dir, {}).status).toBe("missing");
    expect(fs.readFileSync(path.join(dir, "models.json"), "utf8")).toBe("updated");
    const override = path.join(dir, "AGENTS.override.md");
    if (fs.lstatSync(override).isSymbolicLink()) fs.unlinkSync(override);
    fs.writeFileSync(override, "local override");
    for (const name of ["models.json", "AGENTS.override.md"])
      fs.unlinkSync(path.join(source, name));
    sync();
    expect(fs.existsSync(path.join(dir, "models.json"))).toBe(false);
    expect(fs.readFileSync(override, "utf8")).toBe("local override");
  },
);

it("preserves existing managed skills and override when the host has both", () => {
  const root = testDirectory("pi-agent-home-");
  const source = path.join(root, "agent");
  const instance = path.join(root, "instance");
  const dir = yaatLayout(instance).piHomeDir;
  for (const [home, value] of [
    [source, "Host"],
    [dir, "Managed"],
  ]) {
    fs.mkdirSync(path.join(home, "skills"), { recursive: true });
    fs.writeFileSync(path.join(home, "skills", "SKILL.md"), value);
    fs.writeFileSync(path.join(home, "AGENTS.override.md"), value);
  }
  const obsolete = path.join(dir, "AGENTS.local.md");
  fs.writeFileSync(obsolete, "Existing regular file");
  prepareControlledPiAgentHome({}, instance, source);
  expect(fs.readFileSync(path.join(dir, "skills", "SKILL.md"), "utf8")).toBe("Managed");
  expect(fs.readFileSync(path.join(dir, "AGENTS.override.md"), "utf8")).toBe("Managed");
  expect(fs.readFileSync(obsolete, "utf8")).toBe("Existing regular file");
});

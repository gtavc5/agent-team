import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  constants,
  accessSync,
  closeSync,
  mkdirSync,
  mkdtempDisposableSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const require = createRequire(import.meta.url);

const workflowFile = ".github/workflows/ci.yml";
const oses = ["linux", "windows"] as const;
type OS = (typeof oses)[number];
const shaPattern = /^[\da-f]{40}$/;
const leasePattern = /^[\da-f]{10}$/;
const slugPattern = /^[\w.-]+\/[\w.-]+$/;
const cacheOutput = /^steps\.([\w-]+)\.outputs\.cache-hit$/;
const localGitEnv = () => ({
  ...process.env,
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_LAZY_FETCH: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
});
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : typeof error === "string" ? error : "Unknown failure";
const valuePattern = /\$\{\{\s*([^{}]+?)\s*\}\}/g;

class CliError extends Error {
  code: number;
  constructor(message: string, code = 2) {
    super(message);
    this.code = code;
  }
}

function executable(file: string) {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

export function resolveBox(
  explicit: string | undefined,
  { env = process.env, home = homedir(), platform = process.platform } = {},
) {
  const extensions = platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [];
  const searched = [
    ...new Set(
      [
        explicit,
        env.YAAT_BOX_BIN,
        ...(env.PATH ?? env.Path ?? "")
          .split(delimiter)
          .filter(Boolean)
          .flatMap((dir) => [
            join(dir, "box"),
            ...extensions.map((ext) => join(dir, `box${ext.toLowerCase()}`)),
          ]),
        join(home, ".local", "bin", "box"),
      ]
        .filter((file) => file)
        .map((file) => resolve(file!)),
    ),
  ];
  const box = searched.find(executable);
  if (!box)
    throw new CliError(
      `BOX_NOT_FOUND: no executable box found. Searched:\n${searched.map((file) => `  ${file}`).join("\n")}\n` +
        "Stop and ask the user whether to install agent-box (box), push to run hosted GitHub Actions ci.yml, or skip CI. Never improvise SSH/cloudflared wrappers.",
    );
  return box;
}

function repoOf(url: string) {
  return /^(?:[\w.-]+@(?:ssh\.)?github\.com:|(?:https|ssh):\/\/(?:[^/@]+@)?(?:ssh\.)?github\.com(?::443)?\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(
    url,
  )?.[1];
}

export function planTransfer(
  visibility: string,
  base: string | undefined,
  target: string,
  snapshot: boolean,
) {
  if (snapshot) return { kind: "snapshot" } as const;
  if (visibility !== "public")
    throw new CliError(
      "PRIVATE_REPO: anonymous shallow fetch is unavailable. Stop; use --full-snapshot only with explicit authorization.",
    );
  if (!base)
    throw new CliError(
      "NO_PUSHED_BASE: no verified pushed ancestor is available. Stop; use --full-snapshot only with explicit authorization.",
    );
  return { kind: base === target ? "remote" : "delta", base } as const;
}

const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
const psQuote = (text: string) => `'${text.replaceAll("'", "''")}'`;
const shellArg = (text: string) => (/^[\w./:@-]+$/.test(text) ? text : quote(text));
const windowsPathVars =
  "TMP;TEMP;RUNNER_TEMP;GITHUB_ENV;GITHUB_OUTPUT;GITHUB_WORKSPACE;PLAYWRIGHT_BROWSERS_PATH";
const checkedOut = (sha: string) =>
  `test "$(git rev-parse HEAD)" = ${quote(sha)} && ci_status=$(git status --porcelain=v1 --untracked-files=all) && test -z "$ci_status"`;

interface WorkflowStep {
  name?: string;
  id?: string;
  if?: string;
  run?: string;
  uses?: string;
  with?: Record<string, string | number | boolean>;
  env?: Record<string, string | number | boolean>;
}

type Action = "checkout" | "setup-node" | "cache";
const supportedActions = new Map<string, Action>([
  ["actions/checkout@v4", "checkout"],
  ["actions/setup-node@v4", "setup-node"],
  ["actions/cache@v4", "cache"],
]);
const actionInputs = {
  checkout: ["persist-credentials"],
  "setup-node": ["node-version", "cache"],
  cache: ["path", "key"],
};

function supportedKeys(value: object, allowed: string[], where: string) {
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) throw new CliError(`Unsupported ${where}: ${key}`);
}

function workflowError(value: unknown): never {
  throw new CliError(`Unsupported ${workflowFile} value: ${String(value)}`);
}

export function planWorkflow(yaml: string, os: OS) {
  const cold = planCacheBranch(yaml, os, false);
  return { ...cold, warmSteps: planCacheBranch(yaml, os, true).steps };
}

function planCacheBranch(yaml: string, os: OS, cacheHit: boolean) {
  // Keep box discovery usable before workspace dependencies are installed.
  let parser: typeof import("yaml");
  try {
    parser = require("yaml") as typeof import("yaml");
  } catch (error) {
    throw new CliError(`Cannot load the repository's locked yaml package: ${errorText(error)}`);
  }
  const workflow = parser.parse(yaml) as {
    jobs?: {
      check?: {
        strategy: { "fail-fast"?: boolean; matrix: { os: string[] } };
        "runs-on": string;
        "timeout-minutes": number;
        steps: WorkflowStep[];
      };
    };
  };
  const job = workflow?.jobs?.check;
  if (!job || Object.keys(workflow.jobs!).length !== 1)
    return workflowError("expected one check job");
  supportedKeys(
    workflow,
    ["name", "on", "concurrency", "permissions", "jobs"],
    "workflow property",
  );
  supportedKeys(job, ["strategy", "runs-on", "timeout-minutes", "steps"], "job property");
  if (
    !job.strategy ||
    !job.strategy.matrix ||
    !Array.isArray(job.strategy.matrix.os) ||
    !Array.isArray(job.steps)
  )
    return workflowError("expected OS matrix and steps");
  supportedKeys(job.strategy, ["fail-fast", "matrix"], "strategy property");
  supportedKeys(job.strategy.matrix, ["os"], "matrix property");
  const runnerOS = os === "linux" ? "Linux" : "Windows";
  const images = job.strategy.matrix.os;
  const image = images.find((value) => value.startsWith(os === "linux" ? "ubuntu-" : "windows-"));
  if (
    images.length !== 2 ||
    !image ||
    job["runs-on"] !== "${{ matrix.os }}" ||
    !Number.isInteger(job["timeout-minutes"]) ||
    job["timeout-minutes"] < 1
  )
    return workflowError("matrix image or timeout");

  const cacheIds = new Set<string>();
  const ids = new Map<string, number>();
  const context = (key: string): string => {
    if (key === "runner.os") return runnerOS;
    const cache = cacheOutput.exec(key);
    if (cache && cacheIds.has(cache[1])) return cacheHit ? "true" : "";
    return workflowError(key);
  };
  const condition = (text: string) => {
    const terms = text.split(/\s*&&\s*/).map((term) => {
      const match = /^(runner\.os|steps\.[\w-]+\.outputs\.cache-hit)\s*(==|!=)\s*'([^']*)'$/.exec(
        term,
      );
      if (!match) return workflowError(term);
      const equal = context(match[1]) === match[3];
      return match[2] === "==" ? equal : !equal;
    });
    return terms.every(Boolean);
  };
  const expression = (text: string) => {
    const ternary = /^(.*)\s+&&\s+'([^']*)'\s+\|\|\s+'([^']*)'$/.exec(text);
    return ternary ? (condition(ternary[1]) ? ternary[2] : ternary[3]) : context(text);
  };
  const interpolate = (value: string, cacheKey = false) => {
    if (value.replace(valuePattern, "").includes("${{")) return workflowError(value);
    let cursor = 0;
    const pieces = [];
    for (const match of value.matchAll(valuePattern)) {
      if (match.index > cursor) pieces.push(quote(value.slice(cursor, match.index)));
      const key = match[1];
      const output = /^steps\.([\w-]+)\.outputs\.([\w-]+)$/.exec(key);
      if (key === "runner.temp") pieces.push('"$RUNNER_TEMP"');
      else if (key === "runner.arch" && cacheKey)
        pieces.push('"${RUNNER_ARCH:?missing RUNNER_ARCH}"');
      else if (cacheKey && output && ids.has(output[1]))
        pieces.push(`"$(ci_output ${ids.get(output[1])} ${quote(output[2])})"`);
      else pieces.push(quote(expression(key)));
      cursor = match.index + match[0].length;
    }
    if (cursor < value.length) pieces.push(quote(value.slice(cursor)));
    return pieces.join("") || quote("");
  };

  const steps = [];
  for (const [index, step] of job.steps.entries()) {
    supportedKeys(step, ["name", "id", "if", "run", "uses", "with", "env"], "step property");
    const applies = !step.if || condition(step.if.replace(/^\$\{\{\s*(.*?)\s*\}\}$/, "$1"));
    const action = step.uses && supportedActions.get(step.uses);
    if (Boolean(step.run) === Boolean(step.uses) || (step.uses && !action))
      return workflowError(step.uses ?? step.name);
    if (action) supportedKeys(step.with ?? {}, actionInputs[action], `${action} input`);
    if (!applies) continue;
    const env = Object.entries(step.env ?? {}).map(([key, value]) => {
      if (!/^[A-Za-z_][\w]*$/.test(key)) return workflowError(key);
      return `${key}=${interpolate(String(value))}`;
    });
    let command: string;
    let nodeVersion: string | undefined;
    if (action === "checkout") {
      if (step.with?.["persist-credentials"] !== false)
        return workflowError("checkout must not persist credentials");
      command = "ci_checkout";
    } else if (action === "setup-node") {
      nodeVersion = String(step.with?.["node-version"]);
      if (
        !/^\d+(?:\.\d+){0,2}$/.test(nodeVersion) ||
        (step.with?.cache !== undefined && step.with.cache !== "npm")
      )
        return workflowError("setup-node version/cache");
      const check = `const v = process.versions.node; console.log('Node ' + process.version); if (!((v + '.').startsWith('${nodeVersion}.'))) throw Error('Expected Node ${nodeVersion}, got ' + v);`;
      command = os === "windows" ? `node -e ${psQuote(check)}` : `node -e ${quote(check)}`;
    } else if (action === "cache") {
      if (
        step.id !== "playwright-cache" ||
        step.with?.path !== "${{ runner.temp }}/ms-playwright" ||
        typeof step.with.key !== "string" ||
        !ids.has("playwright") ||
        cacheIds.size
      )
        return workflowError("expected one Playwright cache at runner.temp/ms-playwright");
      cacheIds.add(step.id);
      command = `ci_pw_key=${interpolate(step.with.key, true)} && ci_playwright_cache`;
    } else {
      if (typeof step.run !== "string" || step.run.includes("${{")) return workflowError(step.run);
      command = step.run;
    }
    if (step.id) {
      if (ids.has(step.id) || !/^[\w-]+$/.test(step.id)) return workflowError(step.id);
      ids.set(step.id, index);
    }
    steps.push({
      index,
      name: step.name ?? step.uses ?? step.run!.trim().split("\n")[0],
      action,
      env,
      command,
      nodeVersion,
    });
  }
  if (
    steps.filter((step) => step.action === "checkout").length !== 1 ||
    steps.filter((step) => step.action === "setup-node").length !== 1
  )
    return workflowError("expected checkout and setup-node");
  return {
    steps,
    image,
    runnerOS,
    minutes: job["timeout-minutes"],
    playwrightOutput: ids.get("playwright"),
  };
}

export function workflowScript(
  plan: ReturnType<typeof planWorkflow>,
  os: OS,
  target: string,
  reused = false,
) {
  const windows = os === "windows";
  const windowsChecks = [
    "$ErrorActionPreference = 'Stop'",
    "Write-Output ('PowerShell ' + $PSVersionTable.PSVersion)",
    "$autocrlf = git config --get core.autocrlf",
    "if ($LASTEXITCODE -ne 0 -or $autocrlf -ne 'false') { throw 'Expected core.autocrlf=false' }",
    "$norm = { param($p) if (!$p) { '' } else { [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($p)) } }",
    "$rt = & $norm $env:RUNNER_TEMP",
    'if (!$rt -or (& $norm $env:TMP) -ine $rt -or (& $norm $env:TEMP) -ine $rt) { throw "Expected TMP ($env:TMP) and TEMP ($env:TEMP) to match RUNNER_TEMP ($env:RUNNER_TEMP)" }',
    'Write-Output "core.autocrlf=$autocrlf TMP=$env:TMP TEMP=$env:TEMP"',
  ].join("\n");
  const sh = (command: string, index: number, setup: boolean) => {
    if (!windows) return `bash -eo pipefail -c ${quote(command)}`;
    const script = [
      "$ErrorActionPreference = 'Stop'",
      ...(setup ? [windowsChecks] : []),
      command,
      "if (Test-Path -LiteralPath variable:\\LASTEXITCODE) { exit $LASTEXITCODE }",
    ].join("\n");
    const scriptPath = `"$ci_dir/${index}.ps1"`;
    return `printf '%s\\n' ${quote(script)} > ${scriptPath} && pwsh -NoProfile -NoLogo -NonInteractive -ExecutionPolicy Bypass -File "$(cygpath -aw ${scriptPath})"`;
  };
  const playwrightPath = `PLAYWRIGHT_BROWSERS_PATH="$RUNNER_TEMP"'/ms-playwright'`;
  const warmChromiumEnv = "YAAT_CI_INSTALL_CHROMIUM='1'";
  const npmHash = `require('node:crypto').createHash('sha256').update(require('node:fs').readFileSync('package-lock.json')).digest('hex')`;
  const chromiumInstalled = `
const fs = require('node:fs'), path = require('node:path');
const [dir, version] = process.argv.slice(1);
const core = './node_modules/playwright-core/';
const { browsers } = require(core + 'browsers.json');
const required = ['chromium', 'chromium-headless-shell', 'ffmpeg', ...(process.platform === 'win32' ? ['winldd'] : [])];
process.exitCode = require(core + 'package.json').version === version && required.every(name => {
  const browser = browsers.find(b => b.name === name);
  return browser && fs.existsSync(path.join(dir, name.replaceAll('-', '_') + '-' + browser.revision, 'INSTALLATION_COMPLETE'));
}) ? 0 : 1;
`;
  const warm = new Map(plan.warmSteps.map((step) => [step.index, step]));
  const cold = new Map(plan.steps.map((step) => [step.index, step]));
  const indices = [...new Set([...cold.keys(), ...warm.keys()])].sort((a, b) => a - b);
  return [
    "set -euo pipefail",
    "cd -P ~/src",
    `ci_checkout() { ${checkedOut(target)}; }`,
    "ci_checkout || { echo 'Candidate SHA or clean tree assertion failed' >&2; exit 1; }",
    `test "\${RUNNER_OS:-}" = ${quote(plan.runnerOS)}`,
    `printf 'Runner: %s %s image=%s version=%s (matrix %s)\\n' "$RUNNER_OS" "\${RUNNER_ARCH:-unknown}" "\${ImageOS:-unknown}" "\${ImageVersion:-unknown}" ${quote(plan.image)}`,
    "export CI=true",
    "ci_temp=${RUNNER_TEMP:?box did not preserve RUNNER_TEMP}",
    ...(windows
      ? [
          // MSYS2 converts TMP/TEMP to native backslashes when spawning Win32 binaries even under
          // MSYS2_ENV_CONV_EXCL; emit native -aw paths so RUNNER_TEMP and GITHUB_* match.
          `export MSYS2_ENV_CONV_EXCL=${quote(windowsPathVars)}`,
          'ci_temp=$(cygpath -au "$ci_temp")',
          'export RUNNER_TEMP=$(cygpath -aw "$ci_temp") GITHUB_WORKSPACE=$(cygpath -aw "$PWD")',
          'native_path() { cygpath -aw "$1"; }',
        ]
      : ['export RUNNER_TEMP GITHUB_WORKSPACE="$PWD"', 'native_path() { printf "%s\\n" "$1"; }']),
    "unset PLAYWRIGHT_BROWSERS_PATH", // Only workflow step env supplies this value.
    'ci_dir=$(mktemp -d "$ci_temp/yaat-verify-ci.XXXXXX")',
    "trap 'rm -rf -- \"$ci_dir\"' EXIT",
    `ci_output() { local line; while IFS= read -r line || [[ -n $line ]]; do line=\${line%$'\\r'}; if [[ $line = "$2="* ]]; then printf '%s' "\${line#*=}"; return; fi; done < "$ci_dir/$1.output"; return 1; }`,
    `ci_env() {
  local line key
  while IFS= read -r line || [[ -n $line ]]; do
    line=\${line%$'\\r'}
    [[ -z $line ]] && continue
    key=\${line%%=*}
    if [[ $line != *=* || ! $key =~ ^[A-Za-z_][A-Za-z0-9_]*$ || $key = GITHUB_* || $key = RUNNER_* || $key = NODE_OPTIONS ]]; then
      echo "Unsupported GITHUB_ENV entry: $key" >&2; return 1
    fi
    export "$line" || return
  done < "$ci_dir/$1.env"
  return 0
}`,
    'ci_npm_marker="$ci_temp/.yaat-warm-npm-lock"',
    'ci_npm_inputs_marker="$ci_temp/.yaat-warm-npm-inputs"',
    // A lockfile hit must not hide npm ci rejecting a changed manifest or install configuration.
    `ci_npm_inputs() { git ls-files --stage -- package.json npm-shrinkwrap.json .npmrc ':(glob)**/package.json' ':(glob)**/.npmrc'; }`,
    ...(plan.playwrightOutput === undefined
      ? []
      : [
          'ci_pw_marker="$ci_temp/.yaat-warm-playwright"',
          "ci_pw_hit=false",
          // A matching key is not enough: an interrupted install can leave partial directories.
          `ci_playwright_installed() { node -e ${quote(chromiumInstalled)} "$(native_path "$ci_temp/ms-playwright")" "$ci_pw_version"; }`,
          `ci_playwright_cache() {
  ci_pw_version=$(ci_output ${plan.playwrightOutput} version) && test -n "$ci_pw_version" || return 1
  if ${reused ? 'test -f "$ci_pw_marker" && test "$(cat "$ci_pw_marker")" = "$ci_pw_key" && ci_playwright_installed' : "false"}; then
    ci_pw_hit=true
    printf 'Warm reuse: Playwright Chromium already installed (%s)\\n' "$ci_pw_key"
  else
    rm -f -- "$ci_pw_marker" || return
    printf 'Cold cache: %s\\n' "$ci_pw_key"
  fi
}`,
          'ci_mark_playwright() { ci_playwright_installed && printf "%s\\n" "$ci_pw_key" > "$ci_pw_marker"; }',
        ]),
    ...indices.flatMap((index) => {
      const renderStep = ({ name, action, env, command }: (typeof plan.steps)[number]) => {
        const regular =
          action === "checkout" || action === "cache"
            ? command
            : sh(command, index, action === "setup-node");
        let run = regular;
        if (command.trim() === "npm ci") {
          const install = `rm -f -- "$ci_npm_marker" "$ci_npm_inputs_marker" && ${regular} && printf '%s\\n' "$ci_npm_hash" > "$ci_npm_marker" && printf '%s\\n' "$ci_npm_state" > "$ci_npm_inputs_marker"`;
          const warm =
            'test -f node_modules/.package-lock.json && test -f "$ci_npm_marker" && test -f "$ci_npm_inputs_marker" && test "$(cat "$ci_npm_marker")" = "$ci_npm_hash" && test "$(cat "$ci_npm_inputs_marker")" = "$ci_npm_state"';
          run = `ci_npm_hash=$(node -p ${quote(npmHash)}) && ci_npm_state=$(ci_npm_inputs) && ${reused ? `if ${warm}; then echo 'Warm reuse: skipping npm ci (package-lock.json unchanged)'; else ${install}; fi` : install}`;
        } else if (plan.playwrightOutput !== undefined && env.includes(playwrightPath)) {
          if (!windows && /^npx playwright install --with-deps chromium\s*$/.test(command)) {
            run = `${regular} && ci_mark_playwright`;
          } else if (
            windows &&
            command.trim() === "npm run test:ci" &&
            env.includes(warmChromiumEnv)
          ) {
            run = `ci_result=0; ${regular} || ci_result=$?
  ci_mark_playwright || { if ((ci_result == 0)); then exit 1; fi; }
  exit "$ci_result"`;
          }
        }
        return [
          `: > "$ci_dir/${index}.env"; : > "$ci_dir/${index}.output"`,
          `export GITHUB_ENV=$(native_path "$ci_dir/${index}.env") GITHUB_OUTPUT=$(native_path "$ci_dir/${index}.output")`,
          `printf '\\n--- %s ---\\n' ${quote(name)}`,
          "ci_start=$SECONDS; ci_code=0",
          `${action === "cache" ? run : `( ${env.length ? `export ${env.join(" ")} && ` : ""}${run} )`} || ci_code=$?`,
          `if ((ci_code == 0)); then ci_env ${index} || ci_code=$?; fi`,
          `printf '[step] %s exit=%s duration=%ss\\n' ${quote(name)} "$ci_code" "$((SECONDS - ci_start))"`,
          'if ((ci_code != 0)); then exit "$ci_code"; fi',
        ];
      };
      const miss = cold.get(index);
      const hit = warm.get(index);
      if (JSON.stringify(miss) === JSON.stringify(hit)) return renderStep(miss!);
      return [
        'if [[ "$ci_pw_hit" == true ]]; then',
        ...(hit ? renderStep(hit) : [":"]),
        "else",
        ...(miss ? renderStep(miss) : [":"]),
        "fi",
      ];
    }),
  ].join("\n");
}

interface CommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeout?: number;
  signal?: AbortSignal;
  stream?: boolean;
  stdoutFile?: string;
  onStderr?: (tail: string) => void;
}
interface Result {
  code: number;
  stdout: string;
  stderr: string;
}
export type Command = (file: string, args: string[], options?: CommandOptions) => Promise<Result>;

const command: Command = async (file, args, options = {}) => {
  const { cwd, env, timeout = 20_000, signal, stream, stdoutFile, onStderr } = options;
  if (signal?.aborted) throw signal.reason;
  return new Promise((done) => {
    // A terminal signal must reach the orchestrator first, not interrupt box up mid-dispatch.
    const child = spawn(file, args, {
      cwd,
      env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let interrupted = "";
    let force: NodeJS.Timeout | undefined;
    const killGroup = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        if (process.platform === "win32") child.kill(signal);
        else process.kill(-child.pid, signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") stderr += `\n${errorText(error)}`;
      }
    };
    const stop = (reason: string) => {
      if (interrupted) return;
      interrupted = reason;
      // box run handles TERM by stopping its detached remote job; let it do that
      // before sweeping the local group (SSH, Cloudflare and any pipe readers).
      if (args[0] === "run" && args[1] && /^[\da-f]{10}$/.test(args[1])) child.kill("SIGTERM");
      else killGroup("SIGTERM");
      force = setTimeout(() => killGroup("SIGKILL"), 25_000).unref();
    };
    const abort = () => stop("interrupted");
    signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => stop(`timed out after ${timeout / 1000}s`), timeout).unref();
    const chunks: Buffer[] = [];
    child.stdout.on("data", (data: Buffer) => {
      if (stdoutFile) chunks.push(data);
      else stdout = stream ? (stdout + data.toString()).slice(-32_768) : stdout + data.toString();
      if (stream) process.stdout.write(data);
    });
    child.stderr.on("data", (data: Buffer) => {
      stderr = (stderr + data.toString()).slice(-32_768);
      onStderr?.(stderr);
      if (stream) process.stderr.write(data);
    });
    child.on("error", (error) => {
      stderr += `\n${error.message}`;
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      clearTimeout(force);
      if (interrupted && process.platform !== "win32") killGroup("SIGKILL");
      signal?.removeEventListener("abort", abort);
      if (stdoutFile && code === 0 && !interrupted) {
        try {
          writeFileSync(stdoutFile, Buffer.concat(chunks), { flag: "wx" });
        } catch (error) {
          return done({ code: 1, stdout, stderr: `${stderr}\n${String(error)}` });
        }
      }
      done({
        code: interrupted ? 1 : (code ?? 1),
        stdout,
        stderr: [stderr.trim(), interrupted].filter(Boolean).join("\n"),
      });
    });
  });
};

function output(result: Result, step: string) {
  if (result.code !== 0)
    throw new CliError(
      `${step}: exit ${result.code}${result.stderr ? `\n${result.stderr}` : ""}`,
      1,
    );
  return result.stdout.trimEnd();
}

async function findBase(repo: string, branch: string, target: string, git: Command, gh: Command) {
  const commitPath = `repos/${repo}/commits/`;
  const remoteCommit = async (ref: string) => {
    const result = await gh("gh", ["api", commitPath + encodeURIComponent(ref), "--jq", ".sha"]);
    if (result.code && /HTTP (404|422)\b/.test(result.stderr)) return;
    const sha = output(result, `GitHub commit lookup (${ref})`).trim();
    if (!shaPattern.test(sha)) throw new CliError(`GitHub returned no exact SHA for ${ref}`);
    return sha;
  };
  const tip = await remoteCommit(branch);
  if ((await remoteCommit(target)) === target) return target;
  const locallyTracking = [`refs/remotes/origin/${branch}`, "refs/remotes/origin/main"];
  for (const ref of new Set([...(tip ? [tip] : []), ...locallyTracking])) {
    const merge = await git("git", ["merge-base", ref, target]);
    const base = merge.stdout.trim();
    if (!merge.code && shaPattern.test(base) && (await remoteCommit(base)) === base) return base;
  }
}

export async function createDelta(
  run: Command,
  top: string,
  scratch: string,
  base: string,
  target: string,
  signal?: AbortSignal,
) {
  const gitEnv = localGitEnv();
  const objects = output(
    await run("git", ["rev-parse", "--path-format=absolute", "--git-path", "objects"], {
      cwd: top,
      env: gitEnv,
      signal,
    }),
    "candidate object directory",
  );
  const bare = join(scratch, "bundle.git");
  const env = Object.fromEntries(
    Object.entries(gitEnv).filter(
      ([name]) =>
        !/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|SHALLOW_FILE|QUARANTINE_PATH)$/i.test(
          name,
        ),
    ),
  );
  const git = async (...args: string[]) =>
    output(
      await run("git", args, { cwd: scratch, env, signal, timeout: 120_000 }),
      `git ${args[0]}`,
    );
  await git("init", "-q", "--bare", bare);
  writeFileSync(join(bare, "objects", "info", "alternates"), `${objects}\n`);
  // HEAD lives in scratch; even preflight never updates a ref in the user's repository.
  await git("--git-dir", bare, "update-ref", "HEAD", target);
  await git("--git-dir", bare, "bundle", "create", "delta.bundle", `${base}..HEAD`);
  const bundle = join(scratch, "delta.bundle");
  const fd = openSync(bundle, "r");
  try {
    const buffer = Buffer.alloc(65_536);
    const n = readSync(fd, buffer);
    const headerEnd = buffer.subarray(0, n).indexOf("\n\n");
    const header = headerEnd === -1 ? [] : buffer.toString("utf8", 0, headerEnd).split("\n");
    const prerequisites = header.filter((line) => line.startsWith("-"));
    // The runner has only the shallow base; a merge can introduce a second prerequisite.
    if (
      prerequisites.length !== 1 ||
      prerequisites[0].split(" ")[0] !== `-${base}` ||
      !header.includes(`${target} HEAD`)
    )
      throw new CliError(
        "DELTA_NOT_SHALLOW_COMPATIBLE: the bundle needs more than the fetched base. Stop; use a linear candidate or an explicitly authorized --full-snapshot.",
      );
    return statSync(bundle).size;
  } finally {
    closeSync(fd);
  }
}

interface Candidate {
  box: string;
  repo: string;
  target: string;
  top: string;
  scratch: string;
  transfer: ReturnType<typeof planTransfer>;
}

interface LeaseOptions {
  minutes: number;
  keepGoing: boolean;
  fresh?: boolean;
  lease?: string;
  ref?: string;
  rerunFlags?: string[];
}

export function readyLeases(list: string) {
  return list.split(/\r?\n/).flatMap((line) => {
    const entry =
      /^([\da-f]{10})\s+([\w.-]+\/[\w.-]+)\s+(linux|windows)\s+(-?\d+)\s+min\s+in_progress\s+([\w][\w.-]*)\s*$/.exec(
        line.trim(),
      );
    return entry
      ? [{ id: entry[1], repo: entry[2], os: entry[3], age: Number(entry[4]), host: entry[5] }]
      : [];
  });
}

export function preflightBoxEnv(scratch: string, env = process.env, home = homedir()) {
  const state = join(env.XDG_STATE_HOME ?? join(home, ".local", "state"), "agent-box", "leases");
  const isolated = join(scratch, "box-state");
  let ids: string[];
  try {
    ids = readdirSync(state);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    ids = [];
  }
  // `box ls` forgets ended leases, including deleting their named tunnels. Give
  // preflight only disposable status metadata, never live SSH configs or tunnel IDs.
  for (const id of ids.filter((id) => leasePattern.test(id))) {
    let text: string;
    try {
      text = readFileSync(join(state, id, "lease.json"), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const { repo, os, created, runId, host } = JSON.parse(text) as {
      repo: string;
      os?: string;
      created: string;
      runId?: number;
      host?: string;
    };
    const dir = join(isolated, "agent-box", "leases", id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "lease.json"), JSON.stringify({ id, repo, os, created, runId, host }), {
      mode: 0o600,
    });
  }
  return { ...env, XDG_STATE_HOME: isolated };
}

async function listWarmLeases(
  box: string,
  run: Command,
  signal: AbortSignal,
  env?: NodeJS.ProcessEnv,
) {
  const found = await run(box, ["ls"], { signal, env, timeout: 40_000 });
  if (found.code)
    throw new CliError(`Cannot list ready agent-box leases: ${found.stderr || found.code}`);
  return readyLeases(found.stdout);
}

function selectWarmLease(
  leases: ReturnType<typeof readyLeases>,
  repo: string,
  os: OS,
  explicit?: string,
) {
  const match = leases
    .filter((item) => item.repo === repo && item.os === os && (!explicit || item.id === explicit))
    .sort((a, b) => a.age - b.age)
    .at(0);
  if (explicit && !match)
    throw new CliError(
      `LEASE_NOT_READY: ${explicit} is not a ready in_progress lease for ${repo} (${os})`,
    );
  return match;
}

async function completedLease(
  run: Command,
  repo: string,
  lease: string,
  pause: (ms: number) => Promise<void>,
) {
  const deadline = Date.now() + 120_000;
  let id: number | undefined;
  let last = "run not visible";
  do {
    if (!id) {
      const list = await run("gh", [
        "api",
        `repos/${repo}/actions/runs?branch=agent-box&event=workflow_dispatch&per_page=30`,
      ]);
      if (list.code === 0) {
        const { workflow_runs: runs } = JSON.parse(list.stdout) as {
          workflow_runs: { id: number; display_title: string }[];
        };
        id = runs.find((row) => row.display_title === `agent-box ${lease}`)?.id;
      } else last = list.stderr;
    }
    if (id) {
      const view = await run("gh", [
        "run",
        "view",
        String(id),
        "--repo",
        repo,
        "--json",
        "status,conclusion,url",
      ]);
      if (view.code === 0) {
        const status = JSON.parse(view.stdout) as {
          status: string;
          conclusion: string;
          url: string;
        };
        if (status.status === "completed")
          return `${id} completed (${status.conclusion}) ${status.url}`;
        last = `${id} ${status.status}`;
      } else last = view.stderr;
    }
    await pause(3000);
  } while (Date.now() < deadline);
  throw new CliError(`Cleanup unverified for lease ${lease}: ${last}`, 1);
}

function runnerLock(os: OS, token: string, action: "claim" | "unlock") {
  return [
    "set -euo pipefail",
    "ci_temp=${RUNNER_TEMP:-}",
    '[[ -n "$ci_temp" ]] || { echo "Missing RUNNER_TEMP for workspace lock" >&2; exit 74; }',
    ...(os === "windows" ? ['ci_temp=$(cygpath -au "$ci_temp") || exit 74'] : []),
    '[[ -d "$ci_temp" ]] || exit 74',
    'ci_lock="$ci_temp/yaat-verify-ci.lock"',
    `ci_owner="$ci_lock/${token}"`,
    ...(action === "unlock"
      ? ['test -f "$ci_owner"', 'rm -- "$ci_owner"', 'rmdir -- "$ci_lock"']
      : [
          'if ! mkdir "$ci_lock"; then if [[ -d "$ci_lock" ]]; then echo "WARM_LEASE_BUSY: could not claim runner workspace" >&2; exit 73; fi; exit 74; fi',
          `trap 'rm -f -- "$ci_owner"; rmdir -- "$ci_lock"' EXIT`,
          ': > "$ci_owner" || exit 74',
          "trap - EXIT",
          `echo 'LEASE_LOCKED:${token}'`,
        ]),
  ].join("\n");
}

function runnerCheckout(candidate: Candidate, os: OS, reused: boolean) {
  const { repo, transfer } = candidate;
  const start = [
    "set -euo pipefail",
    "cd -P ~/src",
    ...(!reused
      ? [
          "ci_existing=$(find . -mindepth 1 -maxdepth 1 -print -quit)",
          'test -z "$ci_existing" || { echo "Expected an empty agent-box workspace before checkout" >&2; exit 1; }',
        ]
      : []),
    ...(os === "windows" ? ["git config --global core.autocrlf false"] : []),
    "if [[ ! -d .git ]]; then git init -q ~/src; fi",
    // Clean before uploading; leftover ignored files can block checkout or contaminate the next run.
    ...(reused ? ["git clean -fdxq -e node_modules"] : []),
  ];
  if (transfer.kind === "snapshot") return start.join("\n");
  return [
    ...start,
    `${reused ? `git -C ~/src cat-file -e '${transfer.base}^{commit}' 2>/dev/null || ` : ""}GIT_TERMINAL_PROMPT=0 git -C ~/src fetch --depth=1 --no-tags https://github.com/${repo}.git ${transfer.base}`,
  ].join("\n");
}

async function verifyOnBox(
  candidate: Candidate,
  os: OS,
  plan: ReturnType<typeof planWorkflow>,
  options: LeaseOptions,
  reusable: ReturnType<typeof selectWarmLease>,
  run: Command,
  signal: AbortSignal,
  pause: (ms: number) => Promise<void>,
) {
  const { box, repo, target, transfer, scratch, top } = candidate;
  const { minutes } = options;
  const reused = Boolean(reusable);
  let lease = reusable?.id;
  let claim: "none" | "pending" | "busy" | "owned" = "none";
  let transportUncertain = false;
  const token = randomUUID();
  let failure: unknown;
  let passed = false;
  const start = performance.now();
  try {
    signal.throwIfAborted();
    if (reusable) console.log(`[${os}] Reusing warm lease ${reusable.id} (${reusable.host})`);
    else {
      const upSignal = new AbortController();
      const stopUp = () => {
        if (lease && signal.aborted) upSignal.abort(signal.reason);
      };
      const observeDispatch = (stderr: string) => {
        lease ??= /^box: ([\da-f]{10}): dispatched\b/m.exec(stderr)?.[1];
        stopUp();
      };
      // Do not interrupt a dispatch with unknown outcome. Once box announces its
      // lease ID, a pending or new signal can stop waiting without losing the lease identity.
      signal.addEventListener("abort", stopUp);
      try {
        const up = await run(box, ["up", repo, "--os", os, "--minutes", String(minutes)], {
          timeout: 12 * 60_000,
          stream: true,
          signal: upSignal.signal,
          onStderr: observeDispatch,
        });
        observeDispatch(up.stderr);
        const announcedReady = /^([\da-f]{10})$/m.exec(up.stdout.trim())?.[1];
        lease ??= announcedReady;
        output(up, lease ? `${os} box up` : `${os} box up (no lease ID observed)`);
        if (!announcedReady || announcedReady !== lease)
          throw new CliError(`${os} box up did not confirm its ready lease ID`, 1);
      } finally {
        signal.removeEventListener("abort", stopUp);
      }
    }
    if (!lease) throw new CliError(`${os} box up returned no lease ID; cleanup unverified`, 1);
    const readyLease = lease;
    const readyAt = performance.now();
    claim = "pending";
    // Wait for the claim result on Stop: without ownership evidence, releasing
    // could kill a different invocation that won the same runner.
    const lock = await run(box, ["run", readyLease, runnerLock(os, token, "claim")], {
      cwd: top,
      timeout: 90_000,
      stream: true,
    });
    if (lock.stdout.split(/\r?\n/).includes(`LEASE_LOCKED:${token}`)) claim = "owned";
    else if (lock.code === 73) claim = "busy";
    if (claim !== "owned")
      throw new CliError(
        `${os} lease ${readyLease}: ${claim === "busy" ? "WARM_LEASE_BUSY: another invocation may own the workspace" : "workspace lock ownership unverified"}${lock.stderr ? `\n${lock.stderr}` : ""}`,
        1,
      );
    output(lock, `${os} lock lease ${readyLease}`);
    const boxCall = async (args: string[], timeout = 120_000, cwd = top) => {
      signal.throwIfAborted();
      const result = await run(
        box,
        [args[0], ...(args[0] === "cp" ? [".", readyLease] : [readyLease]), ...args.slice(1)],
        { cwd, signal, timeout, stream: true },
      );
      if (
        args[0] === "run" &&
        (signal.aborted ||
          result.code === 255 ||
          /may still be running|timed out|cannot start the command/.test(result.stderr))
      )
        transportUncertain = true;
      return output(result, `${os} box ${args[0]}`);
    };
    await boxCall(["run", runnerCheckout(candidate, os, reused)]);
    const checkout = [
      `git checkout -q --force --detach ${target}`,
      ...(reused ? ["git clean -fdq", "rm -rf -- dist"] : []),
      checkedOut(target),
    ];
    if (transfer.kind === "delta") {
      await boxCall(["cp", "delta.bundle"], 120_000, scratch);
      checkout.unshift("git fetch --no-tags ./delta.bundle HEAD", "rm -f -- ./delta.bundle");
    } else if (transfer.kind === "snapshot") {
      await boxCall(["push", "--ref", target]);
      await boxCall(["cp", "candidate.commit"], 120_000, scratch);
      // box push sends a synthetic parentless commit. Restore the original commit
      // object and shallow boundary, never the original parents or history.
      checkout.unshift(
        `test "$(git hash-object -t commit -w -- candidate.commit)" = ${target}`,
        `test "$(git rev-parse 'HEAD^{tree}')" = "$(git rev-parse '${target}^{tree}')"`,
        `if ! grep -Fxq -- ${target} .git/shallow 2>/dev/null; then printf '%s\\n' ${target} >> .git/shallow; fi`,
        "rm -f -- ./candidate.commit",
      );
    }
    await boxCall(["run", ["set -euo pipefail", "cd -P ~/src", ...checkout].join("\n")]);
    const stepsStart = performance.now();
    try {
      await boxCall(["run", workflowScript(plan, os, target, reused)], minutes * 60_000);
      passed = true;
    } finally {
      console.log(
        `[${os}] workflow steps ${seconds(stepsStart)}s vs ${plan.minutes * 60}s hosted job budget; runner setup + steps ${seconds(readyAt)}s, including lease startup ${seconds(start)}s`,
      );
    }
  } catch (error) {
    failure = error;
  }
  if (lease && passed) {
    try {
      const down = await run(box, ["down", lease], { timeout: 90_000, stream: true });
      const gone = new RegExp(`^box: no lease ${lease}$`, "m").test(down.stderr);
      const status = await completedLease(run, repo, lease, pause);
      if (down.code && !gone) output(down, `box down ${lease}; run ${status}`);
      console.log(`[${os}] Cleanup: box ${lease} released; GitHub run ${status}`);
    } catch (error) {
      return { failure: error, settled: false };
    }
  } else if (lease) {
    // An interrupted SSH command may still be mutating ~/src. Keep the lock
    // until its owner can establish that the remote command has exited.
    if (claim === "owned" && !transportUncertain) {
      try {
        output(
          await run(box, ["run", lease, runnerLock(os, token, "unlock")], {
            cwd: top,
            timeout: 90_000,
            stream: true,
          }),
          `${os} unlock lease ${lease}`,
        );
        const rerun = [
          "npm",
          "run",
          "verify:ci",
          "--",
          "--os",
          os,
          "--lease",
          lease,
          "--ref",
          options.ref ?? target,
          ...(transfer.kind === "snapshot" ? ["--full-snapshot"] : []),
          ...(options.rerunFlags ?? []),
        ]
          .map(shellArg)
          .join(" ");
        console.log(`KEEPING_WARM_LEASE: ${lease} (${os}, ${repo})\nRerun: ${rerun}`);
        return { failure, settled: true };
      } catch (error) {
        failure = new AggregateError(
          [failure, error],
          `${errorText(failure)}\n${errorText(error)}`,
        );
      }
    }
    console.error(`RETAINED_LEASE: ${lease} (${os}, ${repo}); readiness or safe reuse unverified.`);
    return { failure, settled: false };
  }
  return { failure, settled: passed };
}

export async function verifySerial(
  candidate: Candidate,
  plans: Map<OS, ReturnType<typeof planWorkflow>>,
  options: LeaseOptions,
  run: Command,
  signal: AbortSignal,
  pause: (ms: number) => Promise<void> = sleep,
) {
  let failure: unknown;
  for (const [os, plan] of plans) {
    signal.throwIfAborted();
    const reusable = options.fresh
      ? undefined
      : selectWarmLease(
          await listWarmLeases(candidate.box, run, signal),
          candidate.repo,
          os,
          options.lease,
        );
    const result = await verifyOnBox(candidate, os, plan, options, reusable, run, signal, pause);
    if (!result.failure) continue;
    failure = result.failure;
    console.error(`[${os}] ${errorText(failure)}`);
    if (!result.settled || !options.keepGoing || signal.aborted) break;
  }
  return failure ? 1 : 0;
}

const seconds = (start: number) => ((performance.now() - start) / 1000).toFixed(2);

export async function main(
  args: string[],
  run: Command = command,
  signal = new AbortController().signal,
) {
  const { values } = parseArgs({
    args,
    options: {
      box: { type: "string" },
      ref: { type: "string" },
      repo: { type: "string" },
      os: { type: "string", default: "linux,windows" },
      minutes: { type: "string", default: "45" },
      preflight: { type: "boolean" },
      "keep-going": { type: "boolean" },
      "full-snapshot": { type: "boolean" },
      lease: { type: "string" },
      fresh: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(
      "npm run verify:ci -- [--preflight] [--ref REF] [--repo OWNER/REPO] [--box PATH] [--os linux,windows] [--minutes 5..120] [--keep-going] [--full-snapshot] [--lease ID | --fresh]",
    );
    return 0;
  }
  const selected = values.os.split(",");
  const targets = oses.filter((item) => selected.includes(item));
  if (selected.length !== targets.length || !targets.length)
    throw new CliError("--os expects linux, windows, or linux,windows");
  if (
    values.lease !== undefined &&
    (!leasePattern.test(values.lease) || targets.length !== 1 || values.fresh)
  )
    throw new CliError("--lease requires one 10-hex ID, a single --os, and no --fresh");
  const minutes = Number(values.minutes);
  if (!/^\d+$/.test(values.minutes) || minutes < 5 || minutes > 120)
    throw new CliError("--minutes must be 5..120");
  const box = resolveBox(values.box);
  const gh: Command = (file, flags) => run(file, flags, { signal });
  output(
    await gh("gh", ["auth", "status", "--hostname", "github.com"]),
    "gh auth status (GitHub CLI must be installed and authenticated)",
  );
  const env = localGitEnv();
  const git: Command = (file, flags) => run(file, flags, { env, signal });
  const get = async (...flags: string[]) => output(await git("git", flags), `git ${flags[0]}`);
  const ref = values.ref ?? "HEAD";
  const target = await get("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`);
  if (!shaPattern.test(target)) throw new CliError(`Expected a 40-character TARGET_SHA for ${ref}`);
  const clean = (await get("status", "--porcelain=v1", "--untracked-files=all")).length === 0;
  if (!clean && !values.ref)
    throw new CliError(
      `DIRTY_TREE: ${target}; use a clean checkout or explicitly pass --ref to verify committed content only.`,
    );
  const top = await get("rev-parse", "--show-toplevel");
  const repo = values.repo ?? repoOf(await get("remote", "get-url", "origin"));
  if (!repo || !slugPattern.test(repo))
    throw new CliError("Specify a GitHub owner/repo via --repo or a github.com origin URL");
  const metadata = JSON.parse(
    output(await gh("gh", ["api", `repos/${repo}`]), "GitHub repository lookup"),
  ) as { visibility: string; default_branch: string };
  const base =
    metadata.visibility === "public" && !values["full-snapshot"]
      ? await findBase(repo, metadata.default_branch, target, git, gh)
      : undefined;
  const transfer = planTransfer(
    metadata.visibility,
    base,
    target,
    Boolean(values["full-snapshot"]),
  );
  const yaml = await get("show", `${target}:${workflowFile}`);
  const plans = new Map(targets.map((os) => [os, planWorkflow(yaml, os)]));
  console.log(
    `box=${box}\ngh=authenticated (github.com)\nTARGET_SHA=${target}\ntree=${clean ? "clean" : "dirty (explicit --ref; committed content only)"}\nrepo=${repo} (${metadata.visibility})\nbase=${base ?? "none"}\ntransfer=${transfer.kind}`,
  );
  try {
    using scratch = mkdtempDisposableSync(join(tmpdir(), "yaat-verify-ci-"));
    const bytes =
      transfer.kind === "delta"
        ? await createDelta(run, top, scratch.path, transfer.base, target, signal)
        : 0;
    console.log(`delta_bundle_bytes=${bytes}`);
    if (values.preflight) {
      const leases = await listWarmLeases(box, run, signal, preflightBoxEnv(scratch.path));
      for (const os of targets) {
        const match = selectWarmLease(leases, repo, os, values.lease);
        console.log(`warm_lease_${os}=${match?.id ?? "none"}`);
      }
      console.log("Preflight only: zero runner leases.");
      return 0;
    }
    if (transfer.kind === "snapshot")
      output(
        await run("git", ["cat-file", "commit", target], {
          cwd: top,
          env,
          signal,
          stdoutFile: join(scratch.path, "candidate.commit"),
        }),
        "read exact candidate commit",
      );
    return await verifySerial(
      { box, repo, target, top, scratch: scratch.path, transfer },
      plans,
      {
        minutes,
        ref,
        lease: values.lease,
        fresh: values.fresh,
        keepGoing: Boolean(values["keep-going"]),
        rerunFlags: [
          ...(values.repo ? ["--repo", values.repo] : []),
          ...(values.box ? ["--box", box] : []),
        ],
      },
      run,
      signal,
    );
  } finally {
    console.log("Local scratch removed.");
  }
}

if (import.meta.main) {
  const controller = new AbortController();
  let stopped = 0;
  const interrupt = (code: number) => {
    if (stopped) return;
    stopped = code;
    console.error("Interrupted; waiting for lease cleanup.");
    controller.abort(new Error("interrupted"));
  };
  const onInt = () => interrupt(130);
  const onTerm = () => interrupt(143);
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  try {
    process.exitCode = await main(process.argv.slice(2), command, controller.signal);
  } catch (error) {
    console.error(errorText(error));
    process.exitCode = error instanceof CliError ? error.code : 2;
  } finally {
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
    if (stopped) process.exitCode = stopped;
  }
}

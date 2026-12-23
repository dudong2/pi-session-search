import { spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { APP_NAME, ENV, INSTALL, MCP, PREVIOUS, STORAGE } from "./constants.ts";
import { migrateScopeDatabases } from "./scope-migration.ts";
import { object } from "./session-contract.ts";

function currentText(file: string): string | undefined {
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isFile()) throw new Error(`expected a regular file at ${file}`);
  return readFileSync(file, "utf8");
}

function writeText(file: string, text: string): void {
  if (currentText(file) === text) return;
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: STORAGE.directoryMode });
  const temp = mkdtempSync(join(dir, `.${APP_NAME}-setup-`));
  const pending = join(temp, "config");
  try {
    writeFileSync(pending, text, { mode: STORAGE.fileMode });
    renameSync(pending, file);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function writeConfig(file: string, data: object) {
  writeText(file, `${JSON.stringify(data, null, 2)}\n`);
}

function readConfig(file: string) {
  const text = currentText(file);
  return text === undefined ? {} : object(JSON.parse(text));
}

function list(input: unknown): unknown[] {
  if (input === undefined) return [];
  if (!Array.isArray(input))
    throw new Error("expected an array in agent configuration");
  return input;
}

function installed(name: string) {
  return spawnSync("which", [name], { stdio: "ignore" }).status === 0;
}

function command(program: string, args: string[]) {
  const result = spawnSync(program, args, {
    encoding: "utf8",
    timeout: 20_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(
      result.stderr.trim() || `${program} exited with status ${result.status}`,
    );
}

function isPiSessionSearchPackage(source: unknown, settings: string): boolean {
  if (typeof source !== "string") return false;
  const names = [INSTALL.packageName, PREVIOUS.packageName];
  if (
    names.some(
      (name) => source === `npm:${name}` || source.startsWith(`npm:${name}@`),
    )
  )
    return true;
  const repo = source
    .replace(/^git:/, "")
    .replace(
      /^(?:https?:\/\/|ssh:\/\/)?(?:git@)?github\.com[:/]/,
      "github.com/",
    )
    .split("@", 1)[0]
    ?.replace(/\.git$/, "");
  if (repo === INSTALL.repository || repo === PREVIOUS.repository) return true;
  if (!/^(?:[./~]|[A-Za-z]:[\\/])/.test(source)) return false;
  try {
    const local = source.startsWith("~/")
      ? join(homedir(), source.slice(2))
      : resolve(dirname(settings), source);
    const { name } = object(
      JSON.parse(readFileSync(join(local, "package.json"), "utf8")),
    );
    return names.some((candidate) => name === candidate);
  } catch {
    return false;
  }
}

function configurePi(settings: string, packagePath: string) {
  const data = readConfig(settings);
  const packages = list(data.packages).filter((entry) => {
    const source = typeof entry === "string" ? entry : object(entry).source;
    return !isPiSessionSearchPackage(source, settings);
  });
  return { ...data, packages: [...packages, packagePath] };
}

function xml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function launchAgent(cli: string, state: string, port: number) {
  const args = [process.execPath, cli, "mcp", "--http", String(port)];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${INSTALL.launchAgent}</string>
  <key>ProgramArguments</key><array>${args.map((arg) => `<string>${xml(arg)}</string>`).join("")}</array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>EnvironmentVariables</key><dict><key>${ENV.stateDirectory}</key><string>${xml(state)}</string></dict>
  <key>StandardErrorPath</key><string>${xml(join(state, "mcp.log"))}</string>
</dict></plist>
`;
}

function canBind(port: number) {
  return new Promise<void>((resolve, reject) => {
    const socket = createServer();
    socket.once("error", reject);
    socket.listen(port, MCP.host, () =>
      socket.close((error) => (error ? reject(error) : resolve())),
    );
  });
}

async function waitForServer(url: string) {
  const deadline = Date.now() + INSTALL.startupTimeoutMs;
  do {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: MCP.protocolVersion,
            clientInfo: {
              name: INSTALL.packageName,
              version: MCP.serverVersion,
            },
            capabilities: {},
          },
        }),
        signal: AbortSignal.timeout(INSTALL.probeIntervalMs * 5),
      });
      if (response.ok) {
        const result = object(object(await response.json()).result);
        if (object(result.serverInfo).name === APP_NAME) return;
      }
    } catch {
      // launchd may still be starting the server.
    }
    await setTimeout(INSTALL.probeIntervalMs);
  } while (Date.now() < deadline);
  throw new Error(`the ${APP_NAME} MCP server did not start at ${url}`);
}

async function installServer(
  file: string,
  plist: string,
  url: string,
  port: number,
) {
  const domain = `gui/${process.getuid?.()}`;
  const service = `${domain}/${INSTALL.launchAgent}`;
  const previous = currentText(file);
  const loaded =
    spawnSync("launchctl", ["print", service], { stdio: "ignore" }).status ===
    0;
  if (loaded && previous === plist) {
    command("launchctl", ["kickstart", "-k", service]);
    await waitForServer(url);
    return;
  }
  if (loaded) command("launchctl", ["bootout", service]);
  let started = false;
  try {
    await canBind(port);
    writeText(file, plist);
    command("launchctl", ["bootstrap", domain, file]);
    started = true;
    await waitForServer(url);
  } catch (error) {
    if (started) command("launchctl", ["bootout", service]);
    if (previous !== undefined) {
      writeText(file, previous);
      if (loaded) command("launchctl", ["bootstrap", domain, file]);
    } else if (lstatSync(file, { throwIfNoEntry: false })) {
      unlinkSync(file);
    }
    throw error;
  }
}

export async function setup(
  state: string,
  invocation: string,
  port: number,
  dryRun: boolean,
) {
  if (process.platform !== "darwin")
    throw new Error(
      "setup currently supports macOS; see the manual installation in README.md",
    );
  const cli = realpathSync(invocation);
  const packagePath = dirname(dirname(cli));
  const home = homedir();
  const file = join(
    home,
    "Library",
    "LaunchAgents",
    `${INSTALL.launchAgent}.plist`,
  );
  const endpoint = join(state, STORAGE.endpointSettings);
  const url = `http://${MCP.host}:${port}${MCP.path}`;
  const pi = installed("pi");
  const piHome = process.env[INSTALL.piAgentEnv] || join(home, ".pi", "agent");
  const piConfig = join(piHome, "settings.json");
  const plan = {
    url,
    launchAgent: file,
    endpoint,
    agents: {
      pi: pi ? piConfig : null,
    },
  };
  if (dryRun) return plan;
  const previousService = `gui/${process.getuid?.()}/${PREVIOUS.launchAgent}`;
  if (
    spawnSync("launchctl", ["print", previousService], { stdio: "ignore" })
      .status === 0
  )
    throw new Error(
      `the old MCP server is still running; run launchctl bootout ${previousService} before setup`,
    );
  if (migrateScopeDatabases(state, false).pending.length)
    throw new Error(
      `scope databases require migration; run ${APP_NAME} migrate --apply`,
    );

  const piBefore = pi ? currentText(piConfig) : undefined;
  const piSettings = pi ? configurePi(piConfig, packagePath) : null;
  mkdirSync(state, { recursive: true, mode: STORAGE.directoryMode });
  await installServer(file, launchAgent(cli, state, port), url, port);
  writeConfig(endpoint, { url });
  if (piSettings) {
    if (currentText(piConfig) !== piBefore)
      throw new Error(`Pi settings changed during setup: ${piConfig}`);
    writeConfig(piConfig, piSettings);
  }
  return plan;
}

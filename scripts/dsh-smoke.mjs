import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, "packages/node/package.json"), "utf8"));
const [runtimeVersion, registryMode] = process.argv.slice(2);
assert.ok(manifest.engines.dsh.split(" || ").includes(runtimeVersion), "Specify a supported DSH version");
assert.ok(registryMode === undefined || registryMode === "--registry");
const directory = mkdtempSync(join(tmpdir(), "linko-dsh-smoke-"));
const env = { ...process.env, DSH_HOME: join(directory, "dsh"), DSH_TELEMETRY_DISABLED: "1" };
const profile = join(env.DSH_HOME, "profiles/web");
const prefix = "Linko DSH acceptance: ";

async function launch(dsh, patch, mode) {
  const child = spawn(dsh, ["--profile", "web", "--patch", patch, "--no-open", "--port", "0"], {
    cwd: directory,
    env: { ...env, LINKO_DSH_SMOKE_MODE: mode },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const finished = once(child, "exit");
  const output = createInterface({ input: child.stdout });
  let lastLines = [];
  let completed = false;
  const signal = AbortSignal.timeout(60_000);
  try {
    const summary = await Promise.race([
      (async () => {
        let webReady = false;
        let acceptance;
        for await (const line of output) {
          if (/^dsh web: https?:\/\//.test(line)) webReady = true;
          else lastLines.push(line);
          lastLines = lastLines.slice(-25);
          if (line.startsWith(prefix)) acceptance = JSON.parse(line.slice(prefix.length));
          if (webReady && acceptance !== undefined) return acceptance;
        }
        throw new Error("DSH closed stdout");
      })(),
      finished.then(([code]) => { throw new Error("DSH exited before the probe completed: " + code); }),
      once(signal, "abort").then(() => { throw new Error("DSH probe timed out"); }),
    ]);
    completed = true;
    return summary;
  } catch (error) {
    console.error(lastLines.join("\n"));
    throw error;
  } finally {
    output.close();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    const force = setTimeout(() => child.kill("SIGKILL"), 5000);
    const [code] = await finished;
    clearTimeout(force);
    if (completed) assert.equal(code, 0, "DSH should exit cleanly after SIGTERM");
  }
}

function run(dsh, args) {
  return execFileSync(dsh, args, { cwd: directory, env, encoding: "utf8", timeout: 120_000 });
}

async function listen(server) {
  const ready = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await ready;
  return server.address().port;
}

async function close(server) {
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closed;
}

try {
  let dsh = process.env.LINKO_DSH_BIN;
  if (dsh === undefined) {
    const runtime = join(directory, "runtime");
    execFileSync("npm", ["install", "--prefix", runtime, "--no-audit", "--no-fund",
      "--ignore-scripts", "@deepseek-ai/dsh@" + runtimeVersion], { stdio: "inherit", timeout: 180_000 });
    dsh = join(runtime, "node_modules/.bin/dsh");
  }
  assert.equal(run(dsh, ["--version"]).trim(), runtimeVersion);
  run(dsh, ["--profile", "web", "--help"]);
  let spec = "dsh-linko@" + manifest.version;
  if (registryMode === undefined) {
    const archive = (name) => resolve(root, "build/npm", `${name}-${manifest.version}.tgz`);
    const overrides = ["bridge", "group", "web"].map((kind) => {
      const name = "dsh-linko-" + kind;
      return `  ${name}: ${JSON.stringify("file:" + archive(name))}`;
    });
    writeFileSync(join(profile, "pnpm-workspace.yaml"), ["overrides:", ...overrides, ""].join("\n"));
    spec = archive("dsh-linko");
  }
  console.log(run(dsh, ["plugin", "--profile", "web", "add", spec]));
  const inventory = () => JSON.parse(readFileSync(join(profile, "package.json"), "utf8"));
  assert.deepEqual(Object.keys(inventory().dependencies), ["dsh-linko"]);
  assert.deepEqual(inventory().dsh.profile.bundles.filter((name) => name.startsWith("dsh-linko")), ["dsh-linko"]);
  const patch = join(directory, "probe.yml");
  const fixture = fileURLToPath(new URL("./fixtures/dsh-inbox.mjs", import.meta.url));
  writeFileSync(patch, `- insert:\n    - id: linko-acceptance\n      name: ${JSON.stringify(fixture)}\n`);
  const first = await launch(dsh, patch, "first");
  for (const url of [first.api, first.web]) await assert.rejects(fetch(url, { signal: AbortSignal.timeout(2000) }));
  const restarted = await launch(dsh, patch, "restart");
  assert.equal(restarted.nodeId, first.nodeId);
  assert.equal(restarted.eventId, first.eventId);

  const reservation = createServer();
  const webPort = await listen(reservation);
  await close(reservation);
  const web = "http://127.0.0.1:" + webPort;
  const entry = pathToFileURL(join(profile, "node_modules/dsh-linko/dist/server.js"));
  const { createNodeServer } = await import(entry.href);
  const standalone = createNodeServer({ dbPath: ":memory:", allowedOrigins: [web], nodeId: "node:standalone-smoke" });
  const api = "http://127.0.0.1:" + await listen(standalone);
  const externalPatch = join(directory, "standalone.yml");
  writeFileSync(externalPatch, `- id: linko\n  config:\n    apiBase: ${api}\n    webPort: ${webPort}\n` + readFileSync(patch, "utf8"));
  try {
    const external = await launch(dsh, externalPatch, "external");
    assert.equal(external.nodeId, "node:standalone-smoke");
    assert.equal(external.web, web);
    assert.equal(external.api, api);
    await assert.rejects(fetch(web, { signal: AbortSignal.timeout(2000) }));
    assert.equal((await fetch(api + "/v1/health", { signal: AbortSignal.timeout(2000) })).status, 200);
  } finally {
    await close(standalone);
  }

  console.log(run(dsh, ["plugin", "--profile", "web", "remove", "dsh-linko"]));
  assert.ok(!inventory().dsh.profile.bundles.includes("dsh-linko"));
  assert.ok(!Object.hasOwn(inventory().dependencies ?? {}, "dsh-linko"));
  await launch(dsh, patch, "removed");
  console.log(`Linko DSH smoke passed on DSH ${runtimeVersion} and Node.js ${process.version}`);
} finally {
  rmSync(directory, { recursive: true, force: true });
}

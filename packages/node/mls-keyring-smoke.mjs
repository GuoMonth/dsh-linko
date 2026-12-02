import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const control = process.env.LINKO_TEST_KEYRING_CONTROL;

function gdbus(destination, path, method, ...args) {
  return execFileSync("gdbus", [
    "call", "--session", "--dest", destination, "--object-path", path, "--method", method, ...args,
  ], { encoding: "utf8", timeout: 5000 });
}

async function inSession() {
  assert.ok(process.env.DBUS_SESSION_BUS_ADDRESS);
  const daemon = spawn("gnome-keyring-daemon", [
    "--foreground", "--unlock", "--components=secrets", "--control-directory", control,
  ], { stdio: ["pipe", "ignore", "inherit"] });
  await once(daemon, "spawn");
  daemon.stdin.on("error", () => { /* The readiness check reports daemon failures. */ });
  daemon.stdin.end("linko-isolated-fixture-only");
  try {
    const deadline = performance.now() + 8000;
    const login = join(process.env.XDG_DATA_HOME, "keyrings", "login.keyring");
    let ready = false;
    while (performance.now() < deadline && daemon.exitCode === null) {
      const owner = gdbus("org.freedesktop.DBus", "/org/freedesktop/DBus",
        "org.freedesktop.DBus.NameHasOwner", "org.freedesktop.secrets");
      if (owner.includes("true") && existsSync(login)) { ready = true; break; }
      await delay(50);
    }
    assert.equal(ready, true, "isolated Secret Service did not create a persistent login collection");
    gdbus("org.freedesktop.secrets", "/org/freedesktop/secrets",
      "org.freedesktop.Secret.Service.SetAlias", "default", "/org/freedesktop/secrets/collection/login");
    execFileSync(process.execPath, [join(import.meta.dirname, "mls-smoke.mjs"), "--keyring"],
      { stdio: "inherit", timeout: 180_000 });
  } finally {
    if (daemon.exitCode === null && daemon.signalCode === null) {
      const exited = once(daemon, "exit", { signal: AbortSignal.timeout(5000) });
      daemon.kill("SIGTERM");
      await exited;
    }
  }
}

if (process.argv.includes("--session") && control) await inSession();
else {
  const directory = mkdtempSync(join(tmpdir(), "linko-mls-keyring-"));
  try {
    const environment = { ...process.env };
    for (const [variable, directoryName] of [
      ["XDG_DATA_HOME", "data"], ["XDG_CONFIG_HOME", "config"], ["XDG_CACHE_HOME", "cache"],
      ["XDG_RUNTIME_DIR", "runtime"], ["LINKO_TEST_KEYRING_CONTROL", "control"],
    ]) {
      const path = join(directory, directoryName);
      mkdirSync(path, { mode: 0o700 });
      environment[variable] = path;
    }
    execFileSync("dbus-run-session", ["--", process.execPath, import.meta.filename, "--session"],
      { env: environment, stdio: "inherit", timeout: 200_000 });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

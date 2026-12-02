import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { mlsHelperEnvironment, mlsKeySource, readMlsKeyFile } from "./dist/mls-key-file.js";

function run() {
  const inputs = process.argv.slice(2);
  const [source, target] = inputs.map((path) => resolve(path));
  if (inputs.length !== 2) throw new Error("usage: pnpm node:mls:export-state SOURCE_MLS_DB TARGET_MLS_DB");
  const targetDirectory = lstatSync(dirname(target));
  if (!targetDirectory.isDirectory() || (targetDirectory.mode & 0o077) !== 0 || targetDirectory.uid !== process.getuid?.()) {
    throw new Error("MLS export requires an owner-only target directory");
  }
  const sourceInput = mlsKeySource(process.env.LINKO_MLS_STATE_KEY_FILE, process.env.LINKO_MLS_STATE_KEYRING_ENTRY);
  const targetInput = mlsKeySource(process.env.LINKO_MLS_EXPORT_KEY_FILE, process.env.LINKO_MLS_EXPORT_KEYRING_ENTRY);
  const sourceKey = sourceInput.file ? readMlsKeyFile(sourceInput.file, "state") : undefined;
  const targetKey = targetInput.keyringEntry === undefined ? readMlsKeyFile(targetInput.file, "export") : undefined;
  const useKeyring = sourceInput.keyringEntry !== undefined || targetInput.keyringEntry !== undefined;
  const helper = resolve(process.env.LINKO_MLS_HELPER ?? join(import.meta.dirname, "../../native/mls/target/debug/linko-mls"));
  const response = execFileSync(helper, ["--export-state", source, target], {
    input: JSON.stringify({
      deviceId: process.env.LINKO_NODE_ID, sourceKey, targetKey,
      sourceKeyringEntry: sourceInput.keyringEntry, targetKeyringEntry: targetInput.keyringEntry,
    }),
    env: mlsHelperEnvironment(useKeyring), encoding: "utf8", timeout: 60_000, maxBuffer: 64 * 1024, stdio: ["pipe", "pipe", "pipe"],
  });
  const { result, error } = JSON.parse(response);
  if (typeof error === "string" && /^[a-z_]+$/.test(error)) throw new Error(error);
  if (result?.exported !== true) throw new Error("MLS export helper returned an invalid response");
  console.log(JSON.stringify(result));
}

try {
  run();
} catch (error) {
  console.error(error instanceof Error && !("stderr" in error) ? error.message : "MLS export helper failed");
  process.exitCode = 1;
}

import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { StoreError } from "./store-error.js";

export interface MlsKeySource {
  readonly file?: string | undefined;
  readonly keyringEntry?: string | undefined;
}

export function mlsKeySource(file: string | undefined, keyringEntry: string | undefined): MlsKeySource {
  if (file !== undefined && keyringEntry !== undefined) throw new TypeError("MLS key has more than one configured source");
  return { file, keyringEntry };
}

export function mlsHelperEnvironment(keyring: boolean): NodeJS.ProcessEnv {
  const address = process.env.DBUS_SESSION_BUS_ADDRESS;
  return keyring && address ? { DBUS_SESSION_BUS_ADDRESS: address } : {};
}

export function readMlsKeyFile(path: string | undefined, purpose: "read" | "state" | "export"): string {
  const unavailable = new StoreError(
    `MLS_${purpose.toUpperCase()}_KEY_UNAVAILABLE`,
    `MLS requires a private 32-byte local ${purpose} key`,
    409,
  );
  if (!path) throw unavailable;
  let fd: number | undefined;
  const bytes = Buffer.alloc(33);
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== 32 || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) {
      throw unavailable;
    }
    if (readSync(fd, bytes, 0, bytes.length, null) !== 32) throw unavailable;
    return bytes.subarray(0, 32).toString("base64url");
  } catch {
    throw unavailable;
  } finally {
    bytes.fill(0);
    if (fd !== undefined) closeSync(fd);
  }
}

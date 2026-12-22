import path from "path";
import fs from "fs";
import { env } from "../config/env";
import { AppError } from "../middlewares/error.middleware";

function invalid(): never {
  throw new AppError(403, "Invalid file path");
}

export function safeName(name: string): string {
  if (typeof name !== "string" || !/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/.test(name)
    || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) invalid();
  return path.basename(name);
}

function checkEntry(target: string, directory: boolean) {
  const entry = fs.lstatSync(target, { throwIfNoEntry: false });
  if (entry && !(directory ? entry.isDirectory() : entry.isFile())) invalid();
}

export function stagingDir() {
  const dir = path.resolve(env.UPLOAD_DIR, ".incoming");
  checkEntry(dir, true);
  return dir;
}

export function stagedPath(name: string) {
  const target = path.join(stagingDir(), safeName(name));
  checkEntry(target, false);
  return target;
}

export function storedPath(key: string) {
  const parts = key.split("/");
  if (parts.length !== 2) invalid();
  const dir = path.resolve(env.UPLOAD_DIR, safeName(parts[0]));
  checkEntry(dir, true);
  const target = path.join(dir, safeName(parts[1]));
  checkEntry(target, false);
  return target;
}

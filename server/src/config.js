// Настройки: порт и секретный токен. Токен лежит вне папки проекта,
// поэтому он не может случайно попасть в git.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_PORT = 17829;

export function getPort() {
  return Number(process.env.FIREFOX_MCP_PORT) || DEFAULT_PORT;
}

export function getTokenPath() {
  const dir = process.env.FIREFOX_MCP_HOME || join(homedir(), ".firefox-mcp");
  return join(dir, "token");
}

/** Читает токен, а при первом запуске создаёт новый случайный. */
export function loadToken() {
  const path = getTokenPath();
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  try {
    // "wx" — записать, только если файла ещё нет.
    writeFileSync(path, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
  }
  const token = readFileSync(path, "utf8").trim();
  if (token.length < 32) {
    throw new Error(`Токен в ${path} повреждён. Удалите файл и запустите снова.`);
  }
  return token;
}

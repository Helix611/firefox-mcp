// `npm run token` — копирует токен в буфер обмена, не показывая его на экране.
// `npm run token -- --show` — печатает токен.
import { spawnSync } from "node:child_process";
import { getTokenPath, loadToken } from "./config.js";

const token = loadToken();

if (process.argv.includes("--show")) {
  console.log(token);
} else {
  const [cmd, args] =
    process.platform === "win32" ? ["clip", []]
    : process.platform === "darwin" ? ["pbcopy", []]
    : ["xclip", ["-selection", "clipboard"]];
  const result = spawnSync(cmd, args, { input: token });
  if (result.status === 0) {
    console.log("Токен скопирован в буфер обмена. Вставьте его в настройки расширения (Ctrl+V).");
  } else {
    console.log(`Не удалось скопировать. Откройте файл вручную: ${getTokenPath()}`);
  }
}

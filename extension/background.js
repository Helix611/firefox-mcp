// Фоновая часть расширения: держит связь с MCP-сервером и выполняет команды.
"use strict";

const DEFAULT_PORT = 17829;
const RECONNECT_MS = 3000;
const LOAD_TIMEOUT_MS = 15000;
const MAX_SCREENSHOT_WIDTH = 1280;

let socket = null;
let reconnectTimer = null;
let status = "нет токена";

// ---------- связь с сервером ----------

function setStatus(text, connected = false) {
  status = text;
  browser.browserAction.setBadgeText({ text: connected ? "ON" : "" });
  browser.browserAction.setBadgeBackgroundColor({ color: "#2e7d32" });
  browser.browserAction.setTitle({ title: `Firefox MCP: ${text}` });
}

async function hmac(token, text) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(token), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(text));
  return toHex(new Uint8Array(signature));
}

function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function connect() {
  clearTimeout(reconnectTimer);
  if (socket) {
    socket.onclose = null;
    socket.close();
    socket = null;
  }
  const { token, port = DEFAULT_PORT, enabled = true } =
    await browser.storage.local.get(["token", "port", "enabled"]);
  if (!enabled) return setStatus("выключено");
  if (!token) {
    // Страховка на случай, если уведомление об изменении настроек потеряется.
    reconnectTimer = setTimeout(connect, RECONNECT_MS);
    return setStatus("нет токена");
  }

  setStatus("подключаюсь…");
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  socket = ws;
  let expectedProof = null;
  let trusted = false; // сервер доказал, что знает токен

  ws.onmessage = async (event) => {
    const msg = JSON.parse(event.data);
    if (msg.type === "challenge" && !trusted) {
      const nonce = toHex(crypto.getRandomValues(new Uint8Array(32)));
      expectedProof = await hmac(token, `server:${msg.nonce}:${nonce}`);
      const proof = await hmac(token, `client:${msg.nonce}:${nonce}`);
      ws.send(JSON.stringify({ type: "auth", nonce, proof }));
    } else if (msg.type === "welcome" && !trusted) {
      if (!expectedProof || msg.proof !== expectedProof) return ws.close();
      trusted = true;
      setStatus("подключено", true);
    } else if (trusted) {
      let reply;
      try {
        reply = { id: msg.id, result: await runCommand(msg.method, msg.params || {}) };
      } catch (err) {
        reply = { id: msg.id, error: err.message || String(err) };
      }
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(reply));
    }
  };

  ws.onclose = (event) => {
    if (socket !== ws) return;
    socket = null;
    setStatus(event.code === 4003 ? "неверный токен" : "сервер не запущен, жду");
    reconnectTimer = setTimeout(connect, RECONNECT_MS);
  };
}

// ---------- команды ----------

function checkUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Некорректный адрес: ${url}`);
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("Разрешены только адреса http:// и https://");
  }
  return parsed.href;
}

async function getTab(tabId) {
  if (tabId !== undefined && tabId !== null) return browser.tabs.get(tabId);
  const [tab] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) throw new Error("Нет активной вкладки");
  return tab;
}

function describeTab(tab) {
  return { tabId: tab.id, windowId: tab.windowId, active: tab.active, title: tab.title, url: tab.url };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Выполняет переход и ждёт, пока страница загрузится (но не дольше LOAD_TIMEOUT_MS). */
async function loadAndWait(start) {
  const completed = new Set();
  const listener = (id, change) => {
    if (change.status === "complete") completed.add(id);
  };
  browser.tabs.onUpdated.addListener(listener);
  try {
    const { id } = await start();
    const deadline = Date.now() + LOAD_TIMEOUT_MS;
    while (!completed.has(id) && Date.now() < deadline) await sleep(100);
    return describeTab(await browser.tabs.get(id));
  } finally {
    browser.tabs.onUpdated.removeListener(listener);
  }
}

/** Запускает content.js в странице и передаёт ему команду. */
async function inPage(tabId, command) {
  const tab = await getTab(tabId);
  let response;
  try {
    await browser.tabs.executeScript(tab.id, { file: "/content.js" });
    response = await browser.tabs.sendMessage(tab.id, command);
  } catch (err) {
    throw new Error(
      `Не удалось получить доступ к странице ${tab.url}. Служебные страницы Firefox ` +
      `(about:, addons.mozilla.org, встроенный PDF) закрыты для расширений. (${err.message})`,
    );
  }
  if (response.error) throw new Error(response.error);
  return response.result;
}

async function screenshot(tabId) {
  const tab = await getTab(tabId);
  const full = await browser.tabs.captureTab(tab.id, { format: "png" });
  const image = new Image();
  image.src = full;
  await image.decode();
  const scale = Math.min(1, MAX_SCREENSHOT_WIDTH / image.width);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(image.width * scale);
  canvas.height = Math.round(image.height * scale);
  canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
  return { mimeType: "image/jpeg", data: canvas.toDataURL("image/jpeg", 0.8).split(",")[1] };
}

const commands = {
  async list_tabs() {
    return (await browser.tabs.query({})).map(describeTab);
  },
  async open_tab({ url }) {
    const href = checkUrl(url);
    return loadAndWait(() => browser.tabs.create({ url: href }));
  },
  async close_tab({ tabId }) {
    await browser.tabs.remove(tabId);
    return { closed: tabId };
  },
  async navigate({ tabId, url }) {
    const href = checkUrl(url);
    const tab = await getTab(tabId);
    return loadAndWait(() => browser.tabs.update(tab.id, { url: href }));
  },
  read_page: ({ tabId }) => inPage(tabId, { action: "read" }),
  screenshot: ({ tabId }) => screenshot(tabId),
  click: ({ tabId, ref, selector }) => inPage(tabId, { action: "click", ref, selector }),
  type_text: ({ tabId, ref, selector, text, submit }) =>
    inPage(tabId, { action: "type", ref, selector, text, submit }),
};

async function runCommand(method, params) {
  if (!Object.hasOwn(commands, method)) throw new Error(`Неизвестная команда: ${method}`);
  return commands[method](params);
}

// ---------- запуск ----------

browser.browserAction.onClicked.addListener(() => browser.runtime.openOptionsPage());
browser.storage.onChanged.addListener(() => connect());
browser.runtime.onMessage.addListener((msg) =>
  msg === "status" ? Promise.resolve(status) : undefined,
);
connect();

// Настоящий сервер + настоящий extension/background.js с поддельным «браузером».
import assert from "node:assert/strict";
import { createHmac, webcrypto } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, connect as tcpConnect } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import WebSocket, { WebSocketServer } from "ws";

const root = fileURLToPath(new URL("..", import.meta.url));
const ORIGIN = "moz-extension://11111111-2222-3333-4444-555555555555";
const home = mkdtempSync(join(tmpdir(), "firefox-mcp-test-"));
let port, client, token, extension;

const freePort = () => new Promise((resolve) => {
  const server = createServer().listen(0, "127.0.0.1", () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

async function waitFor(check, ms = 5000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("не дождались");
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Запускает background.js как расширение с поддельным API браузера. */
function startExtension(settings) {
  const tabs = [{ id: 1, windowId: 1, active: true, title: "Пример", url: "https://example.com/" }];
  const calls = [];
  const sockets = [];
  const updated = new Set();
  const event = { addListener() {} };
  const state = { title: "" };
  const browser = {
    storage: { local: { get: async () => settings }, onChanged: event },
    browserAction: {
      onClicked: event,
      setBadgeText() {},
      setBadgeBackgroundColor() {},
      setTitle: ({ title }) => { state.title = title; },
    },
    runtime: { onMessage: event },
    tabs: {
      onUpdated: { addListener: (f) => updated.add(f), removeListener: (f) => updated.delete(f) },
      query: async (q) => tabs.filter((t) => !q.active || t.active),
      get: async (id) => tabs.find((t) => t.id === id) ?? Promise.reject(new Error("Нет такой вкладки")),
      create: async ({ url }) => {
        const tab = { id: 2, windowId: 1, active: true, title: "Новая", url };
        tabs.forEach((t) => (t.active = false));
        tabs.push(tab);
        setTimeout(() => updated.forEach((f) => f(2, { status: "complete" })), 20);
        return tab;
      },
      update: async (id, { url }) => {
        const tab = tabs.find((t) => t.id === id);
        tab.url = url;
        setTimeout(() => updated.forEach((f) => f(id, { status: "complete" })), 20);
        return tab;
      },
      remove: async (id) => {
        tabs.splice(tabs.findIndex((t) => t.id === id), 1);
        if (tabs.length) tabs[0].active = true; // как в настоящем браузере
      },
      executeScript: async () => {},
      sendMessage: async (id, command) => {
        calls.push(command);
        return { result: { ok: command.action } };
      },
      captureTab: async () => "data:image/png;base64,AAAA",
    },
  };
  class ExtensionSocket extends WebSocket {
    constructor(url) {
      super(url, { origin: ORIGIN });
      sockets.push(this);
      this.on("error", () => {});
    }
  }
  const context = vm.createContext({
    browser, WebSocket: ExtensionSocket, crypto: webcrypto, TextEncoder, URL,
    setTimeout, clearTimeout,
    Image: class { width = 2000; height = 1000; async decode() {} },
    document: {
      createElement: () => ({
        getContext: () => ({ drawImage() {} }),
        toDataURL: () => "data:image/jpeg;base64,/9j/4AAQ",
      }),
    },
  });
  vm.runInContext(readFileSync(join(root, "extension/background.js"), "utf8"), context);
  return {
    state, calls,
    stop() {
      settings.enabled = false;
      sockets.forEach((s) => s.terminate());
    },
  };
}

const call = (name, args = {}) => client.callTool({ name, arguments: args });
const body = (result) => JSON.parse(result.content[0].text);

/** Сырое подключение: что видит и может чужая программа. */
function rawConnect(options) {
  return new Promise((resolve) => {
    const messages = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, options);
    ws.on("message", (d) => messages.push(JSON.parse(d)));
    ws.on("error", () => resolve({ refused: true }));
    ws.once("message", () => resolve({ ws, messages }));
  });
}

before(async () => {
  port = await freePort();
  client = new Client({ name: "test", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [join(root, "server/src/index.js")],
    env: { ...process.env, FIREFOX_MCP_HOME: home, FIREFOX_MCP_PORT: String(port) },
  }));
  token = readFileSync(join(home, "token"), "utf8");
  await waitFor(() => new Promise((resolve) => {
    const s = tcpConnect(port, "127.0.0.1", () => { s.end(); resolve(true); });
    s.on("error", () => resolve(false));
  }));
});

after(async () => {
  extension?.stop();
  await client.close();
  rmSync(home, { recursive: true, force: true });
});

test("токен случайный и длинный", () => {
  assert.match(token, /^[0-9a-f]{64}$/);
});

test("объявлены все инструменты", async () => {
  const names = (await client.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["click", "close_tab", "list_tabs", "navigate", "open_tab",
    "read_page", "screenshot", "type_text"]);
});

test("без расширения — понятная ошибка", async () => {
  const result = await call("list_tabs");
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /не подключено/);
});

test("сайты и программы без Origin расширения не подключаются", async () => {
  for (const options of [{}, { origin: "https://evil.example" }, { origin: "http://127.0.0.1" }]) {
    assert.equal((await rawConnect(options)).refused, true);
  }
});

test("сервер слушает только 127.0.0.1", async () => {
  const external = Object.values(networkInterfaces()).flat()
    .filter((i) => i.family === "IPv4" && !i.internal);
  for (const { address } of external) {
    const open = await new Promise((resolve) => {
      const s = tcpConnect({ host: address, port, timeout: 500 });
      s.on("connect", () => { s.destroy(); resolve(true); });
      s.on("error", () => resolve(false));
      s.on("timeout", () => { s.destroy(); resolve(false); });
    });
    assert.equal(open, false, `порт доступен на ${address}`);
  }
});

test("неверный токен отклоняется", async () => {
  const { ws, messages } = await rawConnect({ origin: ORIGIN });
  const nonce = "aa";
  const proof = createHmac("sha256", "wrong").update(`client:${messages[0].nonce}:${nonce}`).digest("hex");
  const code = await new Promise((resolve) => {
    ws.on("close", resolve);
    ws.send(JSON.stringify({ type: "auth", nonce, proof }));
  });
  assert.equal(code, 4003);
  assert.equal((await call("list_tabs")).isError, true);
});

test("расширение подключается и выполняет команды", async (t) => {
  extension = startExtension({ token, port });
  await waitFor(() => extension.state.title.endsWith("подключено"));

  await t.test("list_tabs", async () => {
    assert.equal(body(await call("list_tabs"))[0].url, "https://example.com/");
  });
  await t.test("open_tab, navigate, close_tab", async () => {
    assert.equal(body(await call("open_tab", { url: "https://example.org" })).tabId, 2);
    assert.equal(body(await call("navigate", { tabId: 2, url: "https://example.net" })).url,
      "https://example.net/");
    assert.deepEqual(body(await call("close_tab", { tabId: 2 })), { closed: 2 });
  });
  await t.test("опасные адреса запрещены", async () => {
    for (const url of ["javascript:alert(1)", "file:///C:/secret.txt", "data:text/html,x", "about:config"]) {
      const result = await call("navigate", { tabId: 1, url });
      assert.equal(result.isError, true, url);
    }
  });
  await t.test("read_page, click, type_text", async () => {
    assert.deepEqual(body(await call("read_page")), { ok: "read" });
    assert.deepEqual(body(await call("click", { ref: "e1" })), { ok: "click" });
    assert.deepEqual(body(await call("type_text", { ref: "e2", text: "привет" })), { ok: "type" });
    assert.equal(extension.calls.at(-1).text, "привет");
  });
  await t.test("screenshot возвращает картинку", async () => {
    const result = await call("screenshot");
    assert.deepEqual(result.content[0], { type: "image", data: "/9j/4AAQ", mimeType: "image/jpeg" });
  });
});

test("расширение с чужим токеном не подключается", async () => {
  extension.stop();
  const stranger = startExtension({ token: "f".repeat(64), port });
  await waitFor(() => stranger.state.title.endsWith("неверный токен"));
  stranger.stop();
});

test("расширение не слушается поддельного сервера", async () => {
  const fake = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((resolve) => fake.on("listening", resolve));
  const closed = new Promise((resolve) => {
    fake.on("connection", (socket) => {
      socket.on("close", resolve);
      socket.on("message", () => {
        socket.send(JSON.stringify({ type: "welcome", proof: "подделка" }));
        socket.send(JSON.stringify({ id: 1, method: "read_page", params: {} }));
      });
      socket.send(JSON.stringify({ type: "challenge", nonce: "ab" }));
    });
  });
  const victim = startExtension({ token, port: fake.address().port });
  await closed;
  assert.equal(victim.calls.length, 0);
  victim.stop();
  fake.close();
});

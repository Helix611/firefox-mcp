// «Мост» между сервером и расширением Firefox: WebSocket только на 127.0.0.1.
//
// Защита:
//  1. подключаться можно только из расширения (Origin: moz-extension://...);
//     обычные сайты подделать Origin не могут;
//  2. обе стороны доказывают, что знают токен (HMAC от случайных чисел).
//     Сам токен по сети не передаётся.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { WebSocketServer } from "ws";

const HOST = "127.0.0.1";
const EXTENSION_ORIGIN = /^moz-extension:\/\/[0-9a-f-]{36}$/i;
const AUTH_TIMEOUT_MS = 5000;
const REQUEST_TIMEOUT_MS = 30000;
const MAX_MESSAGE_BYTES = 32 * 1024 * 1024; // скриншоты бывают большими
const RETRY_MS = 3000;

const log = (...args) => console.error("[firefox-mcp]", ...args); // stdout занят MCP

function sign(token, text) {
  return createHmac("sha256", token).update(text).digest("hex");
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

export class Bridge {
  #token;
  #port;
  #server = null;
  #client = null; // авторизованное расширение
  #pending = new Map();
  #nextId = 1;
  #listenError = null;
  #retryTimer = null;
  #closed = false;

  constructor({ token, port }) {
    this.#token = token;
    this.#port = port;
  }

  start() {
    if (this.#server || this.#closed) return;
    const server = new WebSocketServer({
      host: HOST,
      port: this.#port,
      maxPayload: MAX_MESSAGE_BYTES,
      verifyClient: ({ origin }) => {
        if (EXTENSION_ORIGIN.test(origin ?? "")) return true;
        log("отклонено подключение не из расширения, Origin:", String(origin).slice(0, 100));
        return false;
      },
    });
    server.on("listening", () => {
      this.#listenError = null;
      log(`жду расширение на ws://${HOST}:${this.#port}`);
    });
    server.on("error", (err) => {
      // Обычно порт занят другой сессией Claude Code — пробуем снова позже.
      this.#listenError = err;
      log("не удалось открыть порт:", err.message);
      server.close();
      this.#server = null;
      clearTimeout(this.#retryTimer);
      this.#retryTimer = setTimeout(() => this.start(), RETRY_MS);
      this.#retryTimer.unref();
    });
    server.on("connection", (socket) => this.#accept(socket));
    this.#server = server;
  }

  #accept(socket) {
    const serverNonce = randomBytes(32).toString("hex");
    let authorized = false;
    const timer = setTimeout(() => socket.close(4001, "auth timeout"), AUTH_TIMEOUT_MS);

    socket.on("error", (err) => log("ошибка соединения:", err.message));
    socket.on("close", () => {
      clearTimeout(timer);
      if (this.#client === socket) {
        this.#client = null;
        this.#failPending("Расширение отключилось.");
        log("расширение отключилось");
      }
    });
    socket.on("message", (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        socket.close(4002, "bad message");
        return;
      }
      if (authorized) {
        if (socket === this.#client) this.#onReply(msg);
        return;
      }
      const expected = sign(this.#token, `client:${serverNonce}:${msg?.nonce}`);
      if (msg?.type !== "auth" || typeof msg.nonce !== "string" || !safeEqual(msg.proof, expected)) {
        log("отклонено подключение: неверный токен");
        socket.close(4003, "unauthorized");
        return;
      }
      authorized = true;
      clearTimeout(timer);
      if (this.#client) {
        this.#failPending("Подключилось другое окно расширения.");
        this.#client.close(4004, "replaced");
      }
      this.#client = socket;
      socket.send(JSON.stringify({
        type: "welcome",
        proof: sign(this.#token, `server:${serverNonce}:${msg.nonce}`),
      }));
      log("расширение подключено");
    });

    socket.send(JSON.stringify({ type: "challenge", nonce: serverNonce }));
  }

  #onReply(msg) {
    const request = this.#pending.get(msg?.id);
    if (!request) return;
    this.#pending.delete(msg.id);
    clearTimeout(request.timer);
    if (msg.error) request.reject(new Error(String(msg.error)));
    else request.resolve(msg.result);
  }

  #failPending(reason) {
    for (const { reject, timer } of this.#pending.values()) {
      clearTimeout(timer);
      reject(new Error(reason));
    }
    this.#pending.clear();
  }

  /** Отправляет команду расширению и ждёт ответ. */
  request(method, params = {}) {
    if (!this.#client) {
      const reason = this.#listenError
        ? `Порт ${this.#port} занят (возможно, другой сессией Claude Code): ${this.#listenError.message}`
        : "Расширение Firefox не подключено. Проверьте, что Firefox открыт, расширение загружено и в его настройках вставлен токен.";
      return Promise.reject(new Error(reason));
    }
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`Firefox не ответил за ${REQUEST_TIMEOUT_MS / 1000} секунд.`));
      }, REQUEST_TIMEOUT_MS);
      this.#pending.set(id, { resolve, reject, timer });
      this.#client.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    this.#closed = true;
    clearTimeout(this.#retryTimer);
    this.#failPending("Сервер остановлен.");
    for (const socket of this.#server?.clients ?? []) socket.terminate();
    this.#server?.close();
    this.#server = null;
  }
}

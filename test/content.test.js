// content.js на поддельной странице: чтение, клик, ввод и защита паролей.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { JSDOM } from "jsdom";

const script = readFileSync(new URL("../extension/content.js", import.meta.url), "utf8");

function page(html) {
  const dom = new JSDOM(html, { runScripts: "outside-only", url: "https://example.com/" });
  const { window } = dom;
  // jsdom не рисует страницу — подставляем то, чего ему не хватает.
  window.Element.prototype.getClientRects = () => [1];
  window.Element.prototype.scrollIntoView = () => {};
  let listener;
  window.browser = { runtime: { onMessage: { addListener: (f) => (listener = f) } } };
  window.eval(script);
  const send = async (command) => JSON.parse(JSON.stringify(await listener(command)));
  return { window, send, $: (s) => window.document.querySelector(s) };
}

const FORM = `
  <input id="name" aria-label="Имя">
  <input id="secret" type="password" value="hunter2">
  <input id="new" type="text" autocomplete="new-password" value="hunter3">
  <input id="pwd" type="text" value="hunter4">
  <button>Отправить</button>`;

test("read не отдаёт значения паролей", async () => {
  const { send } = page(FORM);
  const { result } = await send({ action: "read" });
  assert.equal(result.elements.length, 5);
  assert.doesNotMatch(JSON.stringify(result), /hunter/);
});

test("ввод в обычное поле работает", async () => {
  const { send, $ } = page(FORM);
  const reply = await send({ action: "type", selector: "#name", text: "Привет" });
  assert.equal(reply.result.typed, 6);
  assert.equal($("#name").value, "Привет");
});

test("ввод в поля паролей запрещён", async () => {
  const { send, $ } = page(FORM);
  for (const selector of ["#secret", "#new", "#pwd"]) {
    const before = $(selector).value;
    const reply = await send({ action: "type", selector, text: "x" });
    assert.match(reply.error, /паролей запрещён/, selector);
    assert.equal($(selector).value, before);
  }
});

test("«показанный» пароль остаётся паролем", async () => {
  const { send, $ } = page(`<input id="a" type="password" value="hunter2">`);
  await send({ action: "read" });
  $("#a").type = "text";
  assert.match((await send({ action: "type", selector: "#a", text: "x" })).error, /паролей/);
  assert.doesNotMatch(JSON.stringify(await send({ action: "read" })), /hunter/);
});

test("поле, ставшее паролем при фокусе, не заполняется", async () => {
  const { send, $ } = page(`<input id="a">`);
  $("#a").addEventListener("focus", () => ($("#a").type = "password"));
  assert.match((await send({ action: "type", selector: "#a", text: "x" })).error, /паролей/);
  assert.equal($("#a").value, "");
});

test("клик по метке из read", async () => {
  const { send, $ } = page(`<button>Жми</button>`);
  let clicks = 0;
  $("button").addEventListener("click", () => clicks++);
  const { result } = await send({ action: "read" });
  await send({ action: "click", ref: result.elements[0].ref });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(clicks, 1);
});

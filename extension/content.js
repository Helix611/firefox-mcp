// Работает внутри страницы: читает её, щёлкает и вводит текст.
// Подключается по запросу, поэтому защищён от повторного запуска.
(() => {
  "use strict";
  if (window.__firefoxMcpLoaded) return;
  window.__firefoxMcpLoaded = true;

  const MAX_TEXT = 40000;
  const MAX_ELEMENTS = 300;
  const TEXT_INPUT_TYPES = ["text", "search", "email", "url", "tel", "number", "date",
    "time", "datetime-local", "month", "week"];
  const INTERACTIVE = "a[href], button, input, textarea, select, summary, " +
    "[role=button], [role=link], [role=checkbox], [role=tab], [role=menuitem], " +
    "[contenteditable=''], [contenteditable=true], [onclick]";

  const refs = new Map(); // метка -> элемент
  const elementRefs = new WeakMap();
  const passwordFields = new WeakSet(); // помним поле, даже если сайт «показал пароль»
  let nextRef = 1;

  function isPassword(el) {
    if (passwordFields.has(el)) return true;
    const attr = (name) => (el.getAttribute(name) || "").toLowerCase();
    const secret =
      attr("type") === "password" ||
      attr("autocomplete").includes("password") ||
      (el.tagName === "INPUT" && /passw|passwd|pwd|пароль/i.test(`${attr("name")} ${attr("id")}`));
    if (secret) passwordFields.add(el);
    return secret;
  }

  function isVisible(el) {
    const style = getComputedStyle(el);
    if (style.visibility === "hidden" || style.display === "none") return false;
    return el.getClientRects().length > 0;
  }

  function refFor(el) {
    let ref = elementRefs.get(el);
    if (!ref) {
      ref = `e${nextRef++}`;
      elementRefs.set(el, ref);
    }
    refs.set(ref, el);
    return ref;
  }

  function labelOf(el) {
    const text = el.getAttribute("aria-label") || el.labels?.[0]?.innerText ||
      el.innerText || el.getAttribute("placeholder") || el.getAttribute("title") ||
      el.getAttribute("alt") || el.getAttribute("name") || "";
    return text.replace(/\s+/g, " ").trim().slice(0, 100);
  }

  function describe(el) {
    const info = { ref: refFor(el), tag: el.tagName.toLowerCase(), label: labelOf(el) };
    if (el.type && el.tagName === "INPUT") info.type = el.type;
    if (el.tagName === "A") info.href = el.href.slice(0, 300);
    if (isPassword(el)) info.password = true; // значение не читаем никогда
    else if (["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName) && el.type !== "hidden" && el.value) {
      info.value = el.value.slice(0, 200);
    }
    if (el.checked) info.checked = true;
    if (el.disabled) info.disabled = true;
    return info;
  }

  function read() {
    // Запоминаем поля паролей сразу, пока сайт не поменял им тип.
    document.querySelectorAll("input").forEach(isPassword);
    refs.clear();
    const all = [...document.querySelectorAll(INTERACTIVE)].filter(isVisible);
    const text = (document.body?.innerText || "").replace(/\n{3,}/g, "\n\n");
    return {
      url: location.href,
      title: document.title,
      text: text.slice(0, MAX_TEXT),
      textTruncated: text.length > MAX_TEXT,
      elements: all.slice(0, MAX_ELEMENTS).map(describe),
      elementsTruncated: all.length > MAX_ELEMENTS,
    };
  }

  function find({ ref, selector }) {
    let el;
    if (ref) el = refs.get(ref);
    else if (selector) el = document.querySelector(selector);
    else throw new Error("Укажите ref или selector");
    if (!el || !el.isConnected) throw new Error("Элемент не найден. Прочитайте страницу заново (read_page).");
    return el;
  }

  function click(command) {
    const el = find(command);
    if (el.disabled) throw new Error("Элемент отключён");
    el.scrollIntoView({ block: "center" });
    // Щелчок чуть позже: переход или окно alert() не помешают отправить ответ.
    setTimeout(() => el.click(), 50);
    return { clicked: labelOf(el) || el.tagName.toLowerCase() };
  }

  function type(command) {
    const el = find(command);
    const { text, submit } = command;
    if (isPassword(el)) throw new Error("Ввод в поля паролей запрещён. Пароль вводит только пользователь.");
    if (el.disabled || el.readOnly) throw new Error("Поле недоступно для ввода");

    const isInput = el.tagName === "INPUT" && TEXT_INPUT_TYPES.includes(el.type);
    const isTextarea = el.tagName === "TEXTAREA";
    const isEditable = el.isContentEditable || ["", "true"].includes(el.getAttribute("contenteditable"));
    if (!isInput && !isTextarea && !isEditable) throw new Error("В этот элемент нельзя ввести текст");

    el.scrollIntoView({ block: "center" });
    el.focus();
    // Сайт мог на focus() сделать поле парольным — проверяем ещё раз.
    if (isPassword(el)) throw new Error("Ввод в поля паролей запрещён. Пароль вводит только пользователь.");

    if (isEditable) {
      el.textContent = text;
    } else {
      // Настоящий сеттер браузера, иначе React и подобные не заметят изменение.
      const proto = isTextarea ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(el, text);
    }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));

    if (submit) {
      if (!el.form) throw new Error("Текст введён, но формы для отправки нет — нажмите кнопку через click");
      setTimeout(() => el.form.requestSubmit(), 50);
    }
    return { typed: text.length, submitted: Boolean(submit) };
  }

  const actions = { read, click, type };

  browser.runtime.onMessage.addListener((command) => {
    try {
      return Promise.resolve({ result: actions[command.action](command) });
    } catch (err) {
      return Promise.resolve({ error: err.message });
    }
  });
})();

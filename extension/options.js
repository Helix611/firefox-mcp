"use strict";
const $ = (id) => document.getElementById(id);

async function load() {
  const { token = "", port = 17829, enabled = true } =
    await browser.storage.local.get(["token", "port", "enabled"]);
  $("token").value = token;
  $("port").value = port;
  $("enabled").checked = enabled;
}

async function showStatus() {
  $("status").textContent = await browser.runtime.sendMessage("status");
}

$("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  await browser.storage.local.set({
    token: $("token").value.trim(),
    port: Number($("port").value),
    enabled: $("enabled").checked,
  });
});

load();
showStatus();
setInterval(showStatus, 1000);

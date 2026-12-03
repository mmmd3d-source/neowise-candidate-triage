import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { createTriageServer } from "./server.mjs";

test("API validates input and handles all five mock failures", async (t) => {
  const server = createTriageServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const url = `http://127.0.0.1:${server.address().port}/api/triage`;
  async function post(body) {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    return [response.status, await response.json()];
  }

  for (const body of ["", "{", "null", "{}", '{"text":42}', '{"text":"  "}']) {
    assert.deepEqual(await post(body), [400, { status: "invalid_input" }], body);
  }

  assert.deepEqual(await post('{"text":"Можно узнать стоимость?"}'), [
    200, { status: "ready", topic: "pricing", draft: "Спасибо за обращение. Уточним детали заявки." },
  ]);

  for (const text of ["[timeout]", "[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
    assert.deepEqual(await post(JSON.stringify({ text })), [
      200, { status: "manual_review", topic: null, draft: null },
    ], text);
  }
});

test("the page ignores a late result and clears the previous draft on failure or blank input", async () => {
  const html = await readFile(new URL("./index.html", import.meta.url), "utf8");
  const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
  const status = {};
  const topic = {};
  const draft = {};
  const message = { focus() { this.focused = true; } };
  let submit;
  const elements = {
    form: { addEventListener(_name, listener) { submit = listener; } },
    "#message": message,
    "#status": status,
    "#topic": topic,
    "#draft": draft,
  };
  const pending = [];
  runInNewContext(script, {
    document: { querySelector: (selector) => elements[selector] },
    fetch: () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
  });

  function send(text) {
    message.value = text;
    return submit({ preventDefault() {} });
  }
  function respond(index, body) {
    pending[index].resolve({ ok: true, status: 200, json: async () => body });
  }
  function ready(text) {
    return { status: "ready", topic: "delivery", draft: text };
  }
  function assertCleared() {
    assert.equal(draft.textContent, "");
    assert.equal(draft.hidden, true);
    assert.equal(topic.textContent, "");
  }

  const first = send("Первая версия заявки");
  const second = send("Последняя версия заявки");
  respond(1, ready("Новый черновик"));
  await second;
  respond(0, ready("Старый черновик"));
  await first;
  assert.equal(draft.textContent, "Новый черновик");
  assert.equal(draft.hidden, false);

  const failure = send("Заявка со сбоем");
  respond(2, { status: "manual_review", topic: null, draft: null });
  await failure;
  assert.match(status.textContent, /ручной разбор/i);
  assertCleared();

  const active = send("Следующая заявка");
  respond(3, ready("Черновик для проверки пустого ввода"));
  await active;
  await send("   ");
  assert.equal(pending.length, 4);
  assert.equal(message.focused, true);
  assert.equal(status.textContent, "Введите текст заявки.");
  assertCleared();

  const networkError = send("Заявка при обрыве связи");
  pending[4].reject(new Error("Network error"));
  await networkError;
  assert.match(status.textContent, /ручной разбор/i);
  assertCleared();
});

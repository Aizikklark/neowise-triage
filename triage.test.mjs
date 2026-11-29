import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { createApp } from "./server.mjs";

test("API validates input and AI output, limits waiting, and recovers", async (t) => {
  const app = createApp();
  await new Promise(resolve => app.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => app.close(resolve)));
  const url = `http://127.0.0.1:${app.address().port}/api/triage`;
  async function post(body) {
    const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body });
    return { status: response.status, body: await response.json() };
  }
  for (const body of ['{', 'null', '{}', '[]', '{"text":null}', '{"text":42}', '{"text":"  "}', '{"text":""}']) {
    await t.test(`invalid input: ${body}`, async () => {
      assert.deepEqual(await post(body), { status: 400, body: { status: "invalid_input" } });
    });
  }
  for (const text of ["Доставка", "Цена", "Вопрос"]) {
    await t.test(`ready: ${text}`, async () => {
      const response = await post(JSON.stringify({ text }));
      assert.equal(response.status, 200);
      assert.equal(response.body.status, "ready");
      assert.equal(response.body.topic, { Доставка: "delivery", Цена: "pricing", Вопрос: "other" }[text]);
      assert.ok(response.body.draft.trim());
    });
  }
  for (const marker of ["timeout", "error", "bad-json", "bad-topic", "empty-draft"]) {
    await t.test(`manual review: ${marker}`, async () => {
      const start = performance.now();
      assert.deepEqual(await post(JSON.stringify({ text: `[${marker}]` })), {
        status: 200, body: { status: "manual_review", topic: null, draft: null },
      });
      if (marker === "timeout") assert.ok(performance.now() - start < 1000, "must not wait for the 1200ms provider");
    });
  }
  assert.equal((await post('{"text":"После сбоя"}')).body.status, "ready");
});

async function page(fetch) {
  const html = await readFile(new URL("./index.html", import.meta.url), "utf8");
  const result = { textContent: "" };
  const input = { value: "Доставка" };
  let submit;
  const document = { querySelector(selector) {
    return selector === "form" ? { addEventListener(_, callback) { submit = callback; } } : selector === "#message" ? input : result;
  } };
  vm.runInNewContext(html.match(/<script type="module">([\s\S]*?)<\/script>/)[1], {
    document, fetch, AbortController, setTimeout, clearTimeout,
  });
  return { result, input, submit: () => submit({ preventDefault() {} }) };
}
const reply = data => ({ ok: true, status: 200, json: async () => data });
const ready = draft => reply({ status: "ready", topic: "delivery", draft });

test("page clears previous draft on manual review, network failure and empty input", async () => {
  let calls = 0;
  const ui = await page(async () => {
    calls++;
    if (calls === 1) return ready("Предыдущий черновик");
    if (calls === 2) return reply({ status: "manual_review", topic: null, draft: null });
    throw new Error("Network error");
  });
  await ui.submit();
  assert.match(ui.result.textContent, /Предыдущий черновик/);
  await ui.submit();
  assert.match(ui.result.textContent, /ручной разбор/);
  assert.doesNotMatch(ui.result.textContent, /Предыдущий черновик/);
  await ui.submit();
  assert.match(ui.result.textContent, /ручной разбор/);
  ui.input.value = "  ";
  await ui.submit();
  assert.match(ui.result.textContent, /Введите/);
  assert.equal(calls, 3);
});

test("late success or error cannot overwrite a newer result", async () => {
  for (const fail of [false, true]) {
    let resolveOld, rejectOld, calls = 0;
    const ui = await page(() => ++calls === 1
      ? new Promise((resolve, reject) => { resolveOld = resolve; rejectOld = reject; })
      : Promise.resolve(ready("Свежий результат")));
    const old = ui.submit();
    await ui.submit();
    if (fail) rejectOld(new Error("Late failure"));
    else resolveOld(ready("Устаревший результат"));
    await old;
    assert.match(ui.result.textContent, /Свежий результат/);
    assert.doesNotMatch(ui.result.textContent, /Устаревший/);
  }
});

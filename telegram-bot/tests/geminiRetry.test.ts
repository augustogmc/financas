// Testes do retry de erros transitórios do Gemini (v1.6.1).
// Roda com: npm test
import test from "node:test";
import assert from "node:assert/strict";
import { isTransientGeminiError, withGeminiRetry } from "../src/geminiRetry.js";

test("isTransientGeminiError aceita 503, 429 e UNAVAILABLE", () => {
  assert.equal(isTransientGeminiError({ status: 503 }), true);
  assert.equal(isTransientGeminiError({ status: 429 }), true);
  assert.equal(isTransientGeminiError({ code: 503 }), true);
  assert.equal(isTransientGeminiError({ code: "UNAVAILABLE" }), true);
  assert.equal(isTransientGeminiError(new Error("503 Service Unavailable")), true);
  assert.equal(isTransientGeminiError(new Error("The model is overloaded. Please try again later.")), true);
  assert.equal(isTransientGeminiError(new Error("429 Too Many Requests")), true);
});

test("isTransientGeminiError recusa 400 e erros de parse", () => {
  assert.equal(isTransientGeminiError({ status: 400 }), false);
  assert.equal(isTransientGeminiError({ status: 401 }), false);
  assert.equal(isTransientGeminiError(new Error("Invalid JSON")), false);
  assert.equal(isTransientGeminiError(new Error("Não consegui ler a resposta da IA.")), false);
  assert.equal(isTransientGeminiError(null), false);
  assert.equal(isTransientGeminiError("503"), false);
});

test("withGeminiRetry não retenta quando dá certo de primeira", async () => {
  let calls = 0;
  const out = await withGeminiRetry(async () => {
    calls++;
    return "ok";
  }, 0);
  assert.equal(out, "ok");
  assert.equal(calls, 1);
});

test("withGeminiRetry tenta uma vez extra em erro transitório e vence", async () => {
  let calls = 0;
  const out = await withGeminiRetry(async () => {
    calls++;
    if (calls === 1) throw Object.assign(new Error("503 Service Unavailable"), { status: 503 });
    return "ok";
  }, 0);
  assert.equal(out, "ok");
  assert.equal(calls, 2);
});

test("withGeminiRetry não retenta erro não transitório", async () => {
  let calls = 0;
  await assert.rejects(
    withGeminiRetry(async () => {
      calls++;
      throw Object.assign(new Error("400 Bad Request"), { status: 400 });
    }, 0),
    /400 Bad Request/
  );
  assert.equal(calls, 1);
});

test("withGeminiRetry desiste após a segunda falha transitória", async () => {
  let calls = 0;
  await assert.rejects(
    withGeminiRetry(async () => {
      calls++;
      throw Object.assign(new Error("overloaded"), { status: 503 });
    }, 0),
    /overloaded/
  );
  assert.equal(calls, 2);
});

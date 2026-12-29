import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";

const fixture = new URL("../helpers/offline-http.ts", import.meta.url).href;
for (const enabled of [false, true]) {
  test(`isolated HTTP fixtures ${enabled ? "simulate the provider" : "disable the provider"} and deny unmatched fetch requests`, { timeout: 10_000 }, async (t) => {
    const source = `
      import assert from 'node:assert/strict';
      for (const url of ['https://outside.invalid/', 'http://127.0.0.1:65500/', 'https://openrouter.ai/api/v1/unknown']) {
        await assert.rejects(fetch(url), error => error.cause?.code === 'UND_MOCK_ERR_MOCK_NOT_MATCHED');
      }
      const call = (content = 'Synthetic prompt') => fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'offline', stream: true, messages: [{ role: 'user', content }] })
      });
      const imageUrl = 'https://openrouter.ai/api/v1/images';
      const model = 'google/gemini-3.1-flash-image-preview';
      const image = (extra = {}, url = imageUrl) => fetch(url, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, prompt: 'private-prompt', n: 1, response_format: 'b64_json', ...extra })
      });
      for (const url of [imageUrl + '/generations', 'https://openrouter.ai/other/api/v1/images', 'https://outside.invalid/api/v1/images']) {
        await assert.rejects(image({}, url), error => error.cause?.code === 'UND_MOCK_ERR_MOCK_NOT_MATCHED');
      }
      if (process.env.RIA_HTTP_FIXTURE === '1') {
        const response = await call();
        assert.equal(response.headers.get('content-type'), 'text/event-stream');
        assert.match(await response.text(), /Synthetic prompt/);
        assert.match(await (await call('Follow-up prompt')).text(), /Follow-up prompt/);
        const made = await image();
        assert.equal(made.headers.get('content-type'), 'application/json');
        const picture = await made.json();
        assert.ok(Number.isSafeInteger(picture.created));
        assert.equal(picture.data.length, 1);
        assert.equal(picture.data[0].media_type, 'image/png');
        assert.equal(Buffer.from(picture.data[0].b64_json, 'base64').subarray(1, 4).toString(), 'PNG');
        assert.deepEqual(picture.usage, { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20, cost: 0.0123 });
        const reference = { type: 'image_url', image_url: { url: 'data:image/png;base64,' + picture.data[0].b64_json } };
        const edited = await image({ input_references: [reference], aspect_ratio: '1:1', prompt: 'OFFLINE_LARGE_IMAGE private-edit' });
        assert.ok(Buffer.from((await edited.json()).data[0].b64_json, 'base64').length > 8 * 1024 * 1024);
        assert.equal((await image({ input_references: [reference], prompt: undefined })).status, 200);
        assert.equal((await image({ input_references: [reference], prompt: '' })).status, 400);
        assert.equal((await image({ model: 'unknown' })).status, 404);
        assert.equal((await image({ input_references: [{ type: 'image_url', image_url: { url: 'https://outside.invalid/' } }] })).status, 400);
        const legacy = await fetch('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST', body: JSON.stringify({ model, modalities: ['image'], messages: [{ role: 'user', content: 'private-prompt' }] })
        });
        assert.equal(legacy.status, 404);
        const slow = image({ prompt: 'A slow picture of a lighthouse at dusk' });
        const failure = image({ prompt: 'OFFLINE_IMAGE_FAILURE' });
        assert.equal((await Promise.race([slow, failure])).status, 503);
        assert.equal((await (await failure).json()).error.code, 503);
        assert.equal((await (await slow).json()).data[0].b64_json, picture.data[0].b64_json);
      } else {
        await assert.rejects(call(), error => error.cause?.code === 'UND_MOCK_ERR_MOCK_NOT_MATCHED');
        await assert.rejects(image(), error => error.cause?.code === 'UND_MOCK_ERR_MOCK_NOT_MATCHED');
      }
    `;
    const child = spawn(process.execPath, ["--import", fixture, "--input-type=module", "--eval", source], {
      env: { ...process.env, NODE_OPTIONS: "", APP_RUNTIME: "test", RIA_HTTP_FIXTURE: enabled ? "1" : "0" },
      windowsHide: true, stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    t.after(async () => {
      if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
      await new Promise((resolve) => { child.once("exit", resolve); child.kill(); });
    });
    let diagnostics = "";
    child.stderr.on("data", (chunk) => { diagnostics = (diagnostics + chunk).slice(-4000); });
    const calls = [];
    child.on("message", (call) => calls.push(call));
    const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
    assert.equal(code, 0, diagnostics);
    assert.equal(calls.length, enabled ? 11 : 0);
    // Each call also reports how many tools it offered, so a test can see a model was sent none.
    if (enabled) {
      assert.deepEqual(Object.keys(calls[0]).sort(), ["messages", "stream", "toolCount", "type"]);
      assert.equal(calls[0].toolCount, 0);
      assert.equal(calls.filter(call => call.stream).length, 2);
      const imageCalls = calls.slice(2);
      assert.deepEqual(imageCalls.map(call => call.imageReferences), [0, 1, 1, undefined, undefined, undefined, undefined, 0, 0]);
      for (const call of imageCalls) {
        assert.equal(call.type, "provider-call");
        assert.equal(call.toolCount, 0);
        assert.deepEqual(call.messages, []);
      }
      assert.doesNotMatch(JSON.stringify(imageCalls), /private-|base64|iVBOR|lighthouse|OFFLINE_/);
    }
  });
}

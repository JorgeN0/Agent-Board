'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { listModels, PROVIDER } = require('../lib/ollama');

/** A stand-in for Ollama on a free port, which answers in the given way. */
async function serve(t, answer) {
  const asked = [];
  const server = http.createServer((request, response) => {
    asked.push(request.url);
    answer(response);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { port: server.address().port, asked };
}

const answering = (body, status = 200) => (response) => {
  response.writeHead(status);
  response.end(typeof body === 'string' ? body : JSON.stringify(body));
};

test('lists the models of this computer that can use tools', async (t) => {
  const tools = ['completion', 'tools'];
  const models = [
    { name: 'qwen3.5:latest', size: 6_600_000_000, details: { parameter_size: '9B' }, capabilities: [...tools, 'vision'] },
    { name: 'old:7b' }, // An older Ollama does not say what a model can.
    { name: 'no-tools', capabilities: ['completion'] },
    { name: 'gpt-oss:120b-cloud', capabilities: tools },
    { name: 'glm:cloud', capabilities: tools },
    { name: 'far-away', remote_host: 'https://ollama.com', capabilities: tools },
    { name: 'renamed', remote_model: 'glm', capabilities: tools },
    { name: 5 }, null,
  ];
  const { port, asked } = await serve(t, answering({ models }));
  assert.deepEqual(await listModels(port), [
    { id: 'qwen3.5:latest', label: 'qwen3.5', detail: 'On this computer · 9B · 6.6 GB', efforts: [], images: true },
    { id: 'old:7b', label: 'old:7b', detail: 'On this computer', efforts: [], images: false },
  ]);
  assert.deepEqual(asked, ['/api/tags']);
  assert.equal(PROVIDER, 'ollama');
});

for (const [name, answer] of [['no models', { models: [] }], ['only models elsewhere', { models: [{ name: 'a:cloud' }] }], ['nothing it knows', null]]) {
  test(`${name}: says how to get one`, async (t) => {
    const { port } = await serve(t, answering(answer));
    await assert.rejects(listModels(port), /no model that can work on files.*ollama pull/);
  });
}

for (const [name, answer] of [
  ['an answer that is not JSON', answering('<html>')],
  ['an error status', answering({ models: [] }, 500)],
  ['a broken connection', (response) => { response.writeHead(200); response.write('{', () => response.destroy()); }],
  ['a too long answer', answering('x'.repeat(6 * 1024 * 1024))],
  ['no answer', () => {}],
  ['an answer that never ends', (response) => {
    response.writeHead(200);
    const timer = setInterval(() => response.write(' '), 500);
    response.on('close', () => clearInterval(timer));
  }],
]) {
  test(`${name} is a clear message, and soon`, { timeout: 8000 }, async (t) => {
    const { port } = await serve(t, answer);
    await assert.rejects(listModels(port), /Ollama is not running on this computer/);
  });
}

test('not running is a clear message', async () => {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  await assert.rejects(listModels(port), /Ollama is not running/);
});

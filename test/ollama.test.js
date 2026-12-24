'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { listModels, copyOf, makeRoom, removeCopies, PROVIDER, ROOM } = require('../lib/ollama');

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

/** A stand-in that answers by address, and writes down what it was sent. */
async function serveApi(t, answers) {
  const got = [];
  const server = http.createServer((request, response) => {
    let text = '';
    request.on('data', (chunk) => { text += chunk; });
    request.on('end', () => {
      got.push([request.method, request.url, ...(text ? [JSON.parse(text)] : [])]);
      const [status, body] = answers[request.url] || [404, 'not found'];
      response.writeHead(status);
      response.end(body === undefined ? undefined : JSON.stringify(body));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { port: server.address().port, got };
}

const holds = (length) => [200, { model_info: { 'general.architecture': 'qwen', 'qwen.context_length': length } }];

test('the copies are not listed', async (t) => {
  const models = [{ name: 'agent-board/qwen:latest' }, { name: 'qwen:latest' }];
  const { port } = await serveApi(t, { '/api/tags': [200, { models }] });
  assert.deepEqual((await listModels(port)).map((one) => one.id), ['qwen:latest']);
});

test('the name of a copy has one "/"', () => {
  assert.equal(copyOf('qwen:7b'), 'agent-board/qwen:7b');
  assert.equal(copyOf('x/y:tag'), 'agent-board/x-y:tag');
  assert.equal(copyOf('hf.co/x/y:tag'), 'agent-board/hf.co-x-y:tag');
});

test('making room asks what the model can hold, then makes its copy', async (t) => {
  const { port, got } = await serveApi(t, { '/api/show': holds(ROOM), '/api/create': [200, { status: 'success' }] });
  await makeRoom('x/y:tag', port);
  assert.equal(ROOM, 32768);
  assert.deepEqual(got, [
    ['POST', '/api/show', { model: 'x/y:tag' }],
    ['POST', '/api/create', { model: 'agent-board/x-y:tag', from: 'x/y:tag', parameters: { num_ctx: 32768 }, stream: false }],
  ]);
});

test('a model that holds too little is refused, and nothing is made', async (t) => {
  const { port, got } = await serveApi(t, { '/api/show': holds(32767) });
  await assert.rejects(makeRoom('tiny', port), /"tiny" can only keep 32,767 tokens in mind, and 32,768 are needed\. Choose another one\./);
  assert.deepEqual(got.map(([, url]) => url), ['/api/show']);
});

test('removing the copies deletes them and nothing else', async (t) => {
  const models = [{ name: 'agent-board/a:latest' }, { name: 'qwen' }, { name: 'me/agent-board/x' }, { name: 'agent-boards' }, { name: 'agent-board/b' }, null];
  const { port, got } = await serveApi(t, { '/api/tags': [200, { models }], '/api/delete': [200] });
  await removeCopies(port);
  assert.deepEqual(got, [
    ['GET', '/api/tags'],
    ['DELETE', '/api/delete', { model: 'agent-board/a:latest' }],
    ['DELETE', '/api/delete', { model: 'agent-board/b' }],
  ]);
});

test('without copies nothing is deleted', async (t) => {
  const { port, got } = await serveApi(t, { '/api/tags': [200, { models: [{ name: 'qwen' }] }] });
  await removeCopies(port);
  assert.deepEqual(got, [['GET', '/api/tags']]);
});

test('an error status rejects', async (t) => {
  const copies = [200, { models: [{ name: 'agent-board/a' }] }];
  for (const [answers, run] of [
    [{}, (port) => makeRoom('a', port)],
    [{ '/api/show': holds(ROOM), '/api/create': [500, {}] }, (port) => makeRoom('a', port)],
    [{ '/api/tags': [500, {}] }, removeCopies],
    [{ '/api/tags': copies, '/api/delete': [500, {}] }, removeCopies],
  ]) {
    const { port } = await serveApi(t, answers);
    await assert.rejects(run(port), /status (404|500)/);
  }
});

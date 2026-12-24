'use strict';

// Asks Ollama on this computer which models it has, and gives them the room that Codex needs. Codex talks
// to the models itself.
//
// Unless told otherwise Ollama gives a conversation about 4,000 tokens, which is less than Codex sends
// before the user has said anything. Codex cannot ask for more, but a copy of a model can have its own
// setting. A copy shares the download, so it takes almost no space.

const http = require('node:http');

const PROVIDER = 'ollama'; // What Codex calls it.
const PORT = 11434;
const PATIENCE = 3000;
const COPY_PATIENCE = 30_000;
const ROOM = 32768; // Tokens. More would not fit next to the model on many graphics cards.
const COPIES = 'agent-board/'; // What the names of the copies start with.
const MAX_ANSWER = 5 * 1024 * 1024;

const NOT_RUNNING = 'Ollama is not running on this computer. Start it, then try again.';
const NO_MODELS = 'Ollama has no model that can work on files. Get one with `ollama pull qwen3.5`, then try again.';

/** The answer to a question, from this computer only. */
function ask(port, method, path, body, patience = PATIENCE) {
  return new Promise((resolve, reject) => {
    // For the whole answer: one that trickles in would otherwise never time out.
    const signal = AbortSignal.timeout(patience);
    const given = body ? JSON.stringify(body) : '';
    // Without a length Node sends no body with a DELETE.
    const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(given) };
    const request = http.request({ host: '127.0.0.1', port, method, path, signal, headers }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        text += chunk;
        if (text.length > MAX_ANSWER) request.destroy(new Error('too long'));
      });
      response.on('error', reject);
      response.on('end', () => {
        try {
          if (response.statusCode !== 200) throw new Error(`status ${response.statusCode}`);
          resolve(text ? JSON.parse(text) : undefined); // A deletion is answered with nothing.
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on('error', reject);
    request.end(given);
  });
}

/** Ollama also lists models that run on its own servers, which need an account and can cost money. */
const isHere = ({ name, remote_model: model, remote_host: host }) => !model && !host && !/[-:]cloud$/.test(name);

/** An agent works by calling tools. Older versions of Ollama do not say which models can. */
const canWork = ({ capabilities }) => !Array.isArray(capabilities) || capabilities.includes('tools');

const isCopy = ({ name }) => name.startsWith(COPIES);

const size = (bytes) => (Number.isFinite(bytes) ? `${(bytes / 1e9).toFixed(1)} GB` : '');

/** The models that can do a task here, in Ollama's order: the newest first. Throws a message for the user. */
async function listModels(port = PORT) {
  let answer;
  try {
    answer = await ask(port, 'GET', '/api/tags');
  } catch {
    throw new Error(NOT_RUNNING);
  }
  const all = Array.isArray(answer?.models) ? answer.models : [];
  const usable = all.filter((model) => typeof model?.name === 'string' && !isCopy(model) && isHere(model) && canWork(model));
  if (!usable.length) throw new Error(NO_MODELS);
  return usable.map(({ name, size: bytes, details, capabilities }) => ({
    id: name,
    label: name.replace(/:latest$/, ''),
    detail: ['On this computer', details?.parameter_size, size(bytes)].filter(Boolean).join(' · '),
    efforts: [],
    images: Array.isArray(capabilities) && capabilities.includes('vision'),
  }));
}

/** The name of a model's copy. Only one "/" is allowed in it. */
const copyOf = (id) => `${COPIES}${id.replace(/\//g, '-')}`;

/** Makes the copy of a model with room for Codex, or makes it again: the model may have been updated. */
async function makeRoom(id, port = PORT) {
  const about = await ask(port, 'POST', '/api/show', { model: id });
  const [, most] = Object.entries(about?.model_info || {}).find(([key]) => key.endsWith('.context_length')) || [];
  if (most < ROOM) {
    throw new Error(`The model "${id}" can only keep ${most.toLocaleString('en')} tokens in mind, and ${ROOM.toLocaleString('en')} are needed. Choose another one.`);
  }
  await ask(port, 'POST', '/api/create', { model: copyOf(id), from: id, parameters: { num_ctx: ROOM }, stream: false }, COPY_PATIENCE);
}

/** Deletes every copy, and nothing else. */
async function removeCopies(port = PORT) {
  const { models } = await ask(port, 'GET', '/api/tags') || {};
  const names = (Array.isArray(models) ? models : []).filter((model) => typeof model?.name === 'string' && isCopy(model)).map((model) => model.name);
  for (const model of names) await ask(port, 'DELETE', '/api/delete', { model });
}

module.exports = { listModels, copyOf, makeRoom, removeCopies, PROVIDER, ROOM };

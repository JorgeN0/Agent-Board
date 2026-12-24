'use strict';

// Asks Ollama on this computer which models it has. Codex talks to the models itself.

const http = require('node:http');

const PROVIDER = 'ollama'; // What Codex calls it.
const PORT = 11434;
const PATIENCE = 3000;
const MAX_ANSWER = 5 * 1024 * 1024;

const NOT_RUNNING = 'Ollama is not running on this computer. Start it, then try again.';
const NO_MODELS = 'Ollama has no model that can work on files. Get one with `ollama pull qwen3.5`, then try again.';

/** The answer to a question, from this computer only. */
function read(path, port) {
  return new Promise((resolve, reject) => {
    // For the whole answer: one that trickles in would otherwise never time out.
    const signal = AbortSignal.timeout(PATIENCE);
    const request = http.get({ host: '127.0.0.1', port, path, signal }, (response) => {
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
          resolve(JSON.parse(text));
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on('error', reject);
  });
}

/** Ollama also lists models that run on its own servers, which need an account and can cost money. */
const isHere = ({ name, remote_model: model, remote_host: host }) => !model && !host && !/[-:]cloud$/.test(name);

/** An agent works by calling tools. Older versions of Ollama do not say which models can. */
const canWork = ({ capabilities }) => !Array.isArray(capabilities) || capabilities.includes('tools');

const size = (bytes) => (Number.isFinite(bytes) ? `${(bytes / 1e9).toFixed(1)} GB` : '');

/** The models that can do a task here, in Ollama's order: the newest first. Throws a message for the user. */
async function listModels(port = PORT) {
  let answer;
  try {
    answer = await read('/api/tags', port);
  } catch {
    throw new Error(NOT_RUNNING);
  }
  const all = Array.isArray(answer?.models) ? answer.models : [];
  const usable = all.filter((model) => typeof model?.name === 'string' && isHere(model) && canWork(model));
  if (!usable.length) throw new Error(NO_MODELS);
  return usable.map(({ name, size: bytes, details, capabilities }) => ({
    id: name,
    label: name.replace(/:latest$/, ''),
    detail: ['On this computer', details?.parameter_size, size(bytes)].filter(Boolean).join(' · '),
    efforts: [],
    images: Array.isArray(capabilities) && capabilities.includes('vision'),
  }));
}

module.exports = { listModels, PROVIDER };

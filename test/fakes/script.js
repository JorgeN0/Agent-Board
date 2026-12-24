'use strict';

// Lets a test say what a fake agent does in its next turn, whatever the message says. The folder
// AGENT_BOARD_TEST_SCRIPT holds a list of steps per task folder and agent: `<folder>.<agent>.json`.
// A step is { say: [texts] } or one of { fail }, { slow }, { ask }, each with `write: name` if a file
// is to be changed first. Without a step the agent says that it is done, unless the folder holds a file
// `only-listed`: then an agent without a list does what the message says.

const fs = require('node:fs');
const path = require('node:path');

module.exports = (agent) => {
  const folder = process.env.AGENT_BOARD_TEST_SCRIPT;
  if (!folder) return undefined;
  const file = path.join(folder, `${path.basename(process.cwd())}.${agent}.json`);
  if (!fs.existsSync(file) && fs.existsSync(path.join(folder, 'only-listed'))) return undefined;
  const steps = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
  const step = steps.shift() ?? { say: [`${agent} is done in ${path.basename(process.cwd())}`] };
  if (fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify(steps));
  if (step.write) fs.writeFileSync(path.join(process.cwd(), step.write), `${agent} wrote this\n`);
  return step;
};

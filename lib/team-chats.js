'use strict';

// Teams (lib/team.js) that work in the chats: what they are told of them, how a message reaches a
// member and what the user can ask for. Nothing here imports `vscode`.

const fs = require('node:fs');
const agentsLib = require('./agents');
const { readOnDisk } = require('./changes-view');
const { changesText } = require('./changes-text');
const { ROOM, LOCAL_ROOM } = require('./conversation');
const gitLib = require('./git');
const { lastAnswer, lastText } = require('./handover');
const { createTeams, CONTINUE, STEPS } = require('./team');

const { AGENTS, shortName } = agentsLib;
const SAVED = 'agentBoard.teams';
const STATUSES = ['running', 'paused', 'done', 'ended'];

const isString = (value) => typeof value === 'string';

/** What was saved may be damaged, or come from another version. */
function isTeam(team) {
  const isMember = (member) => isString(member?.folder) && Object.hasOwn(AGENTS, member.agent) && isString(member.label)
    && isString(member.task?.branch) && member.task.folder === member.folder;
  return isString(team?.id) && Object.hasOwn(STEPS, team.kind) && STEPS[team.kind].includes(team.step)
    && STATUSES.includes(team.status) && isString(team.text) && isString(team.reason)
    && Array.isArray(team.members) && team.members.length >= 2 && team.members.length <= 4
    && team.members.every(isMember) && team.members.filter((member) => member.isLead).length === 1;
}

const taskOf = ({ folder, branch, agent, base }) => ({ folder, branch, agent, base });

/**
 * @param {{memory: {get: (key: string) => any, update: (key: string, value: any) => any},
 *   keyOf: (agent: string, folder: string, isReview: boolean) => string,
 *   getChat: (task: object, agent: string, isReview: boolean) => object,
 *   findChat: (agent: string, folder: string, isReview: boolean) => object|undefined,
 *   startChat: (task: object, agent: string, isReview: boolean, what: object) => Promise<boolean>,
 *   pagesOf: (chat: object) => object[], redraw: () => void, available: () => string[],
 *   inTerminal: (folder: string, reviewer: string) => any, titleOf: (task: object) => string,
 *   news: (text: string, button: object, about: string) => any, tell: (level: string, text: string) => any}} app
 */
function createTeamChats(app) {
  const find = (member) => app.findChat(member.agent, member.folder, Boolean(member.isReview));
  /** Opens the saved conversation if need be: after a reload no chat is there yet. */
  const chatOf = (member) => find(member)
    ?? (fs.existsSync(member.folder) ? app.getChat(member.task, member.agent, Boolean(member.isReview)) : undefined);
  const keyOf = (member) => app.keyOf(member.agent, member.folder, Boolean(member.isReview));
  const whoIs = (chat) => ({ folder: chat.task.folder, agent: chat.agent, isReview: chat.isReview });
  const events = (member) => chatOf(member)?.log().events() ?? [];

  /** The task and its changes as Git has them now. */
  async function changesOf(folder) {
    const { main, tasks } = await gitLib.listTasks(folder);
    const task = tasks.find((one) => one.folder === folder);
    if (!task) throw new Error('The folder of this task is not on a branch, so its changes cannot be read.');
    return { task, ...await gitLib.listChanges(task, main) };
  }

  function requireChanges({ task, files }) {
    if (!files.length) throw new Error(`"${app.titleOf(task)}" has no changes yet, so there is nothing to check.`);
  }

  /** Sends to a member, who must be free: a message of a team never waits in line. */
  async function send(member, { text, prompt, isWanted }, first) {
    const chat = chatOf(member);
    if (!chat) throw new Error('The folder of its task is gone.');
    if (chat.status() === 'background') throw new Error(`${agentsLib.helpersAtWork(member.agent)} Try again when they are done.`);
    if (chat.status() !== 'idle') throw new Error('It is busy with something else. Try again when it has finished.');
    const shown = text || `Task: ${shortName(member.task)}`;
    // A review is a conversation of its own, unless it only goes on. It is not put before the user.
    const isNew = first || (member.isReview && prompt !== CONTINUE);
    const team = !prompt.startsWith('Task:'); // Only the task itself is what the user wrote.
    const isSent = isNew
      ? await app.startChat(chat.task, member.agent, Boolean(member.isReview), { ...first, text: shown, prompt, isWanted, quiet: true, team })
      : await chat.send(shown, { prompt, isWanted, team });
    if (isSent && prompt !== CONTINUE) member.log = chat.log().id;
    return isSent;
  }

  const teams = createTeams({
    load: () => {
      const saved = app.memory.get(SAVED);
      return Array.isArray(saved) ? saved.filter(isTeam) : [];
    },
    save: (all) => app.memory.update(SAVED, all),
    send,
    status: (member) => find(member)?.status() ?? 'idle',
    isWaiting: (member) => Boolean(chatOf(member)?.queue().length),
    outcome: (member) => chatOf(member)?.outcome(),
    isHeld: (member) => Boolean(chatOf(member)?.isHeld()),
    answer: (member) => lastAnswer(events(member)),
    lastText: (member) => lastText(events(member)),
    // "Go on" means nothing to a program that never got the step, for example one that did not start.
    hasStep: (member) => Boolean(chatOf(member)?.reached()) && (!member.log || chatOf(member).log().id === member.log),
    async changes(member, most) {
      const { commit, files } = await changesOf(member.folder);
      return changesText({
        files,
        before: ({ path }) => gitLib.readOriginal(member.folder, { commit, file: path }),
        after: ({ path }) => readOnDisk(member.folder, path),
      }, most);
    },
    room: (member) => (AGENTS[member.agent].isLocal ? LOCAL_ROOM : ROOM),
    taskPrompt: (member, text, more) =>
      `${agentsLib.taskPrompt({ ...member.task, name: shortName(member.task), description: text })}\n\n${more}`,
    async reviewPrompt(member) {
      const changes = await changesOf(member.folder);
      requireChanges(changes);
      return agentsLib.reviewPrompt({ branch: changes.task.branch, commit: changes.commit });
    },
    onChange(team) {
      post(team);
      app.redraw();
    },
    onDone(team) {
      const isSeen = (chat) => app.pagesOf(chat).some((page) => page.isVisible());
      // The programs of the others would stay in memory with nothing to do. A message starts them again.
      for (const member of team.members) {
        const helper = member.isLead ? undefined : find(member);
        if (helper && helper.status() === 'idle' && !isSeen(helper)) helper.renew();
      }
      const lead = team.members.find((member) => member.isLead);
      const chat = chatOf(lead);
      if (!chat || isSeen(chat)) return;
      const text = [`The team has finished in "${app.titleOf(chat.task)}".`, team.reason].filter(Boolean).join(' ');
      app.news(text, { label: 'Show', run: () => chat.show() }, chat.key);
    },
  });

  /** A team as a page gets it: members are named by the keys of their chats. */
  function forPage(team) {
    const shown = teams.describe(team);
    return { ...shown, members: shown.members.map(({ folder, ...member }) => ({ key: keyOf({ ...member, folder }), ...member })) };
  }

  function post(team) {
    const event = { type: 'team', team: forPage(team) };
    for (const member of team.members) {
      const chat = find(member);
      for (const page of chat ? app.pagesOf(chat) : []) page.post({ type: 'event', event });
    }
  }

  const running = (folder) => teams.all().find((team) => !teams.isOver(team)
    && team.members.some((member) => !member.isOut && member.folder === folder));

  const failed = (error) => app.tell('error', `The team could not go on: ${error.message}`);

  return {
    describe(chat) {
      const team = teams.of(whoIs(chat));
      return team ? forPage(team) : null;
    },

    /** The state of a chat, or what waits in it, has changed. */
    look(chat) {
      const team = teams.of(whoIs(chat));
      if (!team || chat.isSwitching) return;
      Promise.resolve(teams.look(whoIs(chat))).catch(failed);
      if (!teams.isOver(team)) post(team); // The strip shows who is at work.
    },

    /** Whether this chat is in a team that is not over. */
    isMember(chat) {
      const team = teams.of(whoIs(chat));
      return Boolean(team) && !teams.isOver(team);
    },

    /** Whether this chat has just finished its part of a team that goes on by itself. */
    isStep(chat) {
      const team = teams.of(whoIs(chat));
      return team?.status === 'running' && chat.outcome?.() === 'done';
    },

    /** Whether one team, running or over, had both tasks. A folder used again has another branch. */
    sameTeam(a, b) {
      const has = (team, task) => team.members.some((m) => m.folder === task.folder && m.task.branch === task.branch);
      return teams.all().some((team) => has(team, a) && has(team, b));
    },

    /** What a row of the list says of the team of its task. */
    label(folder) {
      const team = running(folder);
      if (!team) return undefined;
      return team.members.some((member) => member.isLead && member.folder === folder) ? 'team, leads' : 'team';
    },

    /**
     * Begins a team of tasks that were just made. `first` is what goes only with the first messages:
     * the pictures of the start page, and the options of each agent.
     */
    start({ text, members, first }) {
      return teams.start({
        kind: 'together',
        text,
        members: members.map(({ task, agent, isLead }) =>
          ({ folder: task.folder, agent, label: AGENTS[agent].label, isLead, task: taskOf(task) })),
        send: (member, message) => send(member, message, { images: first.images, options: first.options?.[member.agent] }),
      });
    },

    /** Another agent checks the work of this chat, and what it finds goes back. The page is not trusted. */
    async checkWith(chat, agent) {
      const { folder } = chat.task;
      function check() {
        if (typeof agent !== 'string' || !app.available().includes(agent)) {
          throw new Error('That agent is not turned on in Agent Board. You can do that under Connect AI Models.');
        }
        const { label, canReview } = AGENTS[agent];
        if (!canReview) throw new Error(`${label} cannot be held to reading only, so it cannot review.`);
        if (agent === chat.agent) throw new Error('Choose another agent than the one that did the work.');
        if (chat.isReview) throw new Error('A review cannot be checked. Do this in the chat that did the work.');
        if (chat.status() === 'background') throw new Error(`${agentsLib.helpersAtWork(chat.agent)} Wait until they are done.`);
        if (chat.status() !== 'idle') throw new Error(`Wait until ${AGENTS[chat.agent].label} has finished.`);
        if (!chat.log().events().some((event) => event.type === 'user')) throw new Error('There is nothing to check yet.');
        if (running(folder)) throw new Error('A team is at work on this task. End that first.');
        const review = app.findChat(agent, folder, true);
        if (review?.status() === 'background') throw new Error(agentsLib.helpersAtWork(agent));
        if (review && review.status() !== 'idle') throw new Error(`${label} is reviewing this task already.`);
        if (app.inTerminal(folder, agent)) throw new Error('This task is open in a terminal tab. Close that tab first.');
      }
      check();
      requireChanges(await changesOf(folder));
      check(); // Much can have happened while Git was read.
      const task = taskOf(chat.task);
      await teams.start({
        kind: 'check',
        text: '',
        members: [
          { folder, agent: chat.agent, label: AGENTS[chat.agent].label, isLead: true, task },
          { folder, agent, label: AGENTS[agent].label, isReview: true, task },
        ],
      });
    },

    /** A button of the strip. Only the team of the chat on that page is meant. */
    command(chat, { name, member }) {
      const team = teams.of(whoIs(chat));
      if (!team) return undefined;
      if (name === 'show') {
        const found = team.members.find((one) => keyOf(one) === member);
        return found && chatOf(found)?.show();
      }
      return ['retry', 'skip', 'end'].includes(name) ? teams.act(team, name) : undefined;
    },

    /** The chat went to another agent: `next` is its chat now. */
    switched(chat, next) {
      teams.leave(whoIs(chat), { agent: next.agent, label: AGENTS[next.agent].label, task: taskOf(next.task) });
    },

    /** The folder of a task is gone. */
    removed(folder) {
      for (const team of teams.all()) {
        for (const member of team.members) {
          if (member.folder === folder && !teams.isOver(team)) teams.leave(member);
        }
      }
    },
  };
}

module.exports = { createTeamChats };

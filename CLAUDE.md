# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Agent Board is a personal-use VS Code extension that runs Claude Code, Codex and other agents the user connects on the same Git project. Each task is a Git worktree (its own folder and branch) with one agent working in it.

## Commands

```sh
npm test                 # quick tests: throwaway repos and a stand-in for `vscode`
npm run test:vscode      # two real VS Codes with temporary profiles and fake agents; invisible on Linux unless SHOW=1
npm run package          # builds agent-board-<version>.vsix (downloads vsce through npx)

node --test test/git.test.js                                         # one file
node --test --test-name-pattern="double click" test/extension.test.js  # one test
```

There is no build step, no linter and there are no dependencies. Run `npm run test:vscode` after any change to `media/`, `package.json` or a file that imports `vscode`: the stand-in accepts things real VS Code refuses. Where that opens windows (not on Linux), tell the user first; ones that open and close by themselves look like crashes.

## Rules that must not be broken

These come from the owner's brief. Ask before changing anything that touches them.

- **Never handle logins.** Do not read, store or ask for tokens, keys or credential files, and do not use the Claude Agent SDK. Only start the agents' own, unmodified programs, listed in `AGENTS` (`lib/agents.js`). The owner allowed others than `claude` and `codex` on 2026-12-23. A Sign in button starts the program's own sign-in, and nothing it prints is read.
- **No API charges.** Claude is started without the variables in `BILLING_VARIABLES` (`lib/agents.js`), because they outrank the subscription login. Other agents are started without any variable that looks like a key (`withoutKeys`). If a program does not say what it bills, say so to the user before they turn it on.
- **Never push.** The owner pushes. While developing, never merge or delete the owner's work either.
- **Merge, remove and undo only as the owner allowed on 2026-12-22**: always after a confirmation, never with force. A merge or removal needs everything committed and no agent at work. A removal also needs the branch to be merged, and names the ignored files that go with it. An undo first saves a copy of the present files. "Clean up" is the same removal for the tasks the user ticked, with one question that names everything.
- **Commit only from the Changes page** (the owner, 2026-12-25; `lib/commit.js`): on a task's own branch and folder, reserved like a merge, exactly the tree that was shown, the message asked in the panel. Never amend, never push.
- **Keep each agent's safety prompts on.** New chats start in the mode that asks. The user may pick Plan, Accept edits or Auto for one chat. Never pass a program anything that skips all permissions (`bypassPermissions`, `dontAsk`, `never`, `danger-full-access`, `yolo`) or loosens the sandbox. **Allow all** (the owner, 2026-12-25) is Agent Board's own: the program stays in the mode that asks, and `lib/conversation.js` answers each request with a plain `allow`. It is confirmed for each chat, not reached with Shift+Tab, never a default, and off after a reload, a switch or a copy. Questions, plans and unknown requests are never answered for the user.
- **A command that can cost money beyond the plan** (`/ultrareview`, `/fast` and the like, `mayCost` in `lib/chat-actions.js`) is asked about first, and the fast speed is not offered for Claude.
- **Three commands of the user** may be run: "Run checks" and the setup of new tasks (the owner, 2026-12-24) and "Run app" (2026-12-25). Only what the user typed in Agent Board's own question is run (`lib/checks.js`), never what an agent, a page, a setting or a project says; a suggestion from a project's files is only what the input starts with. Without a shell, and without any variable that looks like a key. "Run app" goes on until stopped, one for a task and at most four, and nothing starts it again by itself. Its output is never sent to an agent by itself.
- **Text is never a command.** Programs get an argument list, never a shell string. Prompts start with a fixed word (`Task:`, `Review:`) so that a leading `-` is not read as an option.
- **Everything happens in the panel** (the owner, 2026-12-23: "i want everything done in the extension window"). Ask and tell through `lib/dialogs.js`, show things in the page. There is one view: the tasks and the prompt are one page, and a chat has a way back to it. No quick picks, input boxes, message popups, editor tabs or terminals, unless the owner picks one on purpose.
- **Personal use only.** The package stays `private`, and its name and logo must not use "Claude Code" or "Anthropic".
- Do not install the extension or test on the owner's real projects. Use a throwaway repo.

## Architecture

`extension.js` puts the parts together: the list (`lib/board.js`), what its commands do (`lib/commands.js`), the user's own titles and pins (`lib/task-notes.js`), the chats (`lib/chat.js`, `chat-actions.js`, `chat-pages.js`), the user's three commands (`lib/checks.js` and `lib/run-app.js`, run by `lib/user-command.js`), the questions and messages to the user (`lib/dialogs.js`) and the agents' terminal tabs (`lib/tabs.js`). Only these may import `vscode`, so that the rest can be tested alone.

`lib/git.js` is all Git access, with `lib/checkpoints.js` for undo, `lib/finish.js` for merge and removal and `lib/commit.js` for commit. `lib/agents.js` has the prompts and the exact program arguments. `lib/work-log.js` counts the steps of each agent for the graph (`media/graph.js`), in numbers only.

A chat has three layers, described in `docs/chat-panel.md`; read it before changing any of them. `lib/claude-session.js`, `lib/codex-session.js` and `lib/acp-session.js` each turn one protocol into the same events. The last one speaks the Agent Client Protocol, which Gemini (through Antigravity), Grok and others share. `lib/conversation.js` keeps those events, saves them and starts or ends the program. `lib/chat.js` shows a conversation in any number of pages (`media/`). `media/transcript.js` runs both in the page and in the host.

- **Connecting an agent** is `lib/connect.js`: what is installed and signed in, the sign-in, and which agents the user turned on. Only `connect.available()` may be offered for a task; `AGENTS` also has agents that are not installed. Local models run through Codex with Ollama as its provider (`lib/ollama.js`), and nothing is sent until Codex confirms that provider.
- **Switching the agent of a chat** is `switchAgent` in `lib/chat.js`: the first program ends, and only then does the other agent's conversation take over (`leave` and `takeOver` in `lib/conversation.js`). Nothing is sent by switching. The next message carries the conversation as text (`lib/handover.js`), in which only a line without spaces in front begins a new speaker, so that no agent can pass for the user.
- **Teams** are steps in `lib/team.js`, connected to the chats by `lib/team-chats.js`. A team never sends more messages by itself than `messagesFor` told the user, and waits for the user after a failure, a stop or a reload. It never merges, commits or copies files.
- **A conversation is not its page.** Hiding a page, closing a tab or picking another task stops nothing. A program starts with the first message, not when a chat is shown.
- **Nothing is sent before the plan check** in the session files has passed. An unknown request from a program is refused, never allowed.
- **A question must show everything it allows.** Anything the user cannot see from the title and detail goes in `notes`.
- **A message set for later goes once, or waits for the user** (`lib/later.js`). One window claims it, and the real clock counts: found more than two minutes late, or after a change of agent, it is not sent and says so.
- **A mode belongs to one chat.** It never becomes the default for new ones, unlike model and effort. Another agent in the same chat starts with `ask` again, or `plan` if that was on.
- **An answer only counts if it was offered.** `lib/dialogs.js` compares ids, never labels. What is dangerous never has the focus when a question appears.
- **What an agent writes is untrusted**, also for the next agent, and so is what a page sends. The page never uses `innerHTML` and has a strict content security policy.

- **Git is the only storage of tasks.** They come from `git worktree list`. The agent and base branch are in the repo's local config, as `branch.<name>.agentBoardAgent` and `agentBoardBase`, so every window sees them and Git removes them with the branch.
- **Every Git command goes through `git()`** in `lib/git-run.js`, which refuses anything not in `ALLOWED` and runs at most four at a time. A new command needs an entry there, as narrow as possible.
- **Checks and the setup hold their folder** (`folderLock.reserve` with its reason): no agent, merge, removal, undo or second run there until they end. Their processes are a group that is ended whole, and so are those of "Run app".
- **"Run app" holds nothing:** an agent may work meanwhile. Whatever removes a folder or changes its files back asks `runApp.inTheWay` first, which also knows of other windows.
- **One agent per folder** is checked in `mayStart` (`lib/chat.js`) and `agentAtWork` (`lib/board.js`), and across windows by `lib/folder-lock.js`. Undo, merge and removal reserve the folder there, so that no agent can start meanwhile.
- **Helpers are work.** A chat whose turn is over but whose helpers go on is `background`, not `idle` (`lib/claude-helpers.js`, `docs/chat-panel.md`). Whatever needs the task to be free asks for `idle`; only holding back a message asks for a turn. A program can also begin a turn by itself.
- **What the user confirmed is what happens.** `merge` and `removeTask` check everything again and refuse if the commit or the ignored files are not the ones the user saw.
- **A checkpoint** is a commit on no branch, kept by a ref under `refs/agent-board/`. Making or restoring one never touches the agent's index, HEAD or an ignored file.
- **A task is identified by its folder, not its branch**, because an agent may switch branches while it works. Losing track of an agent could start a second agent in the same folder, which is the one thing this extension exists to prevent.
- **What moves without end** (the light in the graph, spinners) moves only while an agent works, and only with `transform` or `opacity`. Nothing moves with reduced motion.
- **The color of an agent** is `--agent` from `[data-agent]` in `media/chat.css`, checked for contrast and color blindness. Color never says something alone: `ui.mark` has the letters.
- **Rows can be out of date.** Commands read the task from Git again (`reload`) before acting on it.
- **Changes** are the work tree compared with `git merge-base <base> HEAD`, plus untracked files. The panel shows them through `lib/changes-view.js` and `lib/line-diff.js`, one file at a time. **Open in the editor** uses a read-only file system (`agent-board-original:`) that serves raw bytes, so files that are not UTF-8 compare correctly.

## Traps

- The Claude `stream-json` control messages (`initialize`, `can_use_tool`, `interrupt` and others) are not documented by Anthropic, and the Codex app-server is marked experimental. An update of either program can break a chat. `codex app-server generate-json-schema --out <dir>` writes the current Codex messages.
- Never send a real message to test something: it uses the owner's plan. The fakes in `test/fakes` react to words such as `run`, `edit`, `question`, `slow` and `crash`.
- Test a sign-in only with an empty `HOME`, `CLAUDE_CONFIG_DIR` and `CODEX_HOME`, and a fake `BROWSER`. Never with the owner's own.
- Google ended personal sign-in for the Gemini CLI on 2026-06-18. Its replacement is Antigravity (`agy acp`). With an API key the Gemini CLI would cost money per use.
- An agent that speaks ACP names its own modes. `acp-session.js` ends one that has modes but none it knows to ask. One that says nothing about modes starts with a warning to the user.
- VS Code throws a hidden page away. It says `ready` again when it is shown, and gets the whole conversation again.
- `git read-tree -m -u` and `git merge` overwrite ignored files without a word (seen in Git 2.56.1). `ignoredInTheWay` looks for them first.
- `git status` says nothing about files marked "assume unchanged" or "skip worktree", and `git worktree remove` deletes them. `unwatchedFile` refuses.
- Claude's `apply_flag_settings`, `get_settings` and `--effort ultracode` were tried with Claude Code 2.1.358 without a message. `background_tasks_changed`, the `task_*` messages, `stop_task`, `active_goal` and `prompt_suggestion` come from the types of the Agent SDK only; `mcp_status` was tried too.
- Claude's `get_usage`, `set_model` and `set_permission_mode` requests were tried with Claude Code 2.1.357, without sending a message. The shape of an answer to `AskUserQuestion` was not: it comes from public documentation.
- `git diff` ignores `GIT_OPTIONAL_LOCKS=0` (seen in Git 2.56.1) and can lock an agent's index. `withIndexCopy` gives it a copy, which must keep the original's modification time or very recent edits are missed.
- After a window reload VS Code reconnects terminals but forgets their options, so tabs are found by name only.
- After a full restart VS Code starts saved terminals again with their original arguments, so an agent can receive its prompt twice. The task prompt tells it to stop and ask.
- In a submodule, Git reports its own data folder as the main worktree. `startingBranch` refuses this.
- `vscode.changes` loads every file at once; thousands use gigabytes of memory. Hence `MAX_DIFFS`.
- `test/stand-in.js` replaces `vscode` for each test. A new file that imports `vscode` must also be cleared from `require.cache` in its `start()`. It also answers the questions of `lib/dialogs.js` from `board.answers`, unless `realDialogs` is set.

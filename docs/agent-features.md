# Agent features: the plan

Goal: what VS Code's Agents window, `claude agents` and the Claude and Codex extensions offer, in Agent Board, with both subscriptions side by side. This file is the contract between the parts. `docs/chat-panel.md` stays valid; what follows adds to it. The rules in CLAUDE.md apply everywhere.

## Who owns what

| Part | Files |
|---|---|
| Git | `lib/git.js`, `test/git.test.js` |
| Sessions | `lib/claude-session.js`, `lib/codex-session.js`, `lib/agents.js`, `lib/json-process.js`, `test/fakes/*`, their tests |
| Page | `media/*`, `test/page.test.js`, `test/preview/*` |
| Chats | `lib/chat.js`, `lib/conversation.js`, `lib/chat-log.js`, `lib/folder-lock.js`, `test/chat*.test.js` |
| Board | `extension.js`, `package.json`, `lib/tabs.js`, new `lib/board.js` and `lib/task-notes.js`, `test/extension.test.js`, `test/stand-in.js`, `test/vscode/*` |

## Git (`lib/git.js`)

Every new command gets the narrowest possible entry in `ALLOWED`. All functions reject with a message a non-programmer understands.

- `checkpoint(folder)` -> `{ id }`: saves the files as they are now, tracked and untracked but not ignored, as a commit object that no branch has, kept by a ref under `refs/agent-board/<name of the folder>/`. Uses a copy of the index; changes nothing the agent can see. `{ skipped: reason }` if the new files are together over 200 MB. Keeps the last 50 of a folder.
- `restore(folder, id)` -> `{ saved, files }`: first makes a checkpoint of the present state (`saved`), then makes the files equal to checkpoint `id`, including removing files that did not exist then. Never touches ignored files, the index, HEAD or any branch.
- `health(task)` -> `{ uncommitted, ahead, behind }`: compared with the task's base branch.
- `changesSince(folder, id)` -> `{ commit: id, files }`, in the same form as `listChanges`: what changed since that checkpoint.
- `listFiles(folder)` -> paths of all files that Git does not ignore, for `@` completion.
- `mergeCheck(main, task)` -> `{ ok: true, base, commit, commits, files }` (`commits` and `files` are numbers, `commit` is the task's last one) or `{ ok: false, reason, code }`. Codes: `uncommitted`, `mainDirty`, `mainElsewhere` (main folder is not on the base branch), `conflict` (found with `merge-tree`, without touching anything), `nothing`, `busy` (a merge, rebase or similar is under way).
- `merge(main, task, commit)`: checks again, refuses if the task's last commit is no longer `commit`, then a merge commit in the main folder (`--no-ff`, with a plain message). If it fails half-way it aborts and the main folder is as before.
- `removalCheck(main, task)` -> `{ ok: true, base, commit, ignored: [paths, folders collapsed] }` or `{ ok: false, reason, code }`. Codes: `uncommitted`, `unmerged`, `mainElsewhere`, `busy`, `main` (it is the main folder).
- `removeTask(main, task, { commit, ignored })`, with what the user was shown: checks again, refuses if either is different now, then `worktree remove` and `branch -d`, without force, then the task's checkpoint refs.
- `compareFiles(main, taskA, taskB)` -> `[{ path, inA, inB }]`: files that either task changed and that differ between the two folders. `inA` and `inB` say where the file exists.

## Sessions

`start...Session({ ..., options, fork, onEvent })` returns `{ send(text, images), answer(id, choice, more), setOptions(options), stop(), compact(), refresh(), dispose(now) }`.

- `options` = `{ model, effort, mode }`. `null` or missing means the program's own default. `setOptions(options)` returns `true` if the change is in use now or from the next turn, `false` if the program must be started again for it; the host then ends the program when it is idle and resumes. Claude changes model and mode at once with the control requests `set_model` (`{model}`) and `set_permission_mode` (`{mode}`: `default`, `plan`, `acceptEdits`, `auto`); effort needs a restart. Codex takes everything with the next `turn/start`; such values stay for later turns, so going back to `ask` must send the original values that `thread/start` or `thread/resume` reported.
- `mode`: `ask` (default), `plan`, `edits`, `auto`. Claude: `--permission-mode manual | plan | acceptEdits | auto`. Codex: `ask` = the user's own Codex settings, `plan` = read-only sandbox and a first line in the message that asks for a plan only, `auto` = Codex's own automatic reviewer (`approvalPolicy: 'on-request'`, `approvalsReviewer: 'auto_review'`, sandbox unchanged), `edits` not offered (its default already edits inside the folder). A review ignores `mode` and stays read-only.
- `images` = `[{ path, mime }]`, at most 5. Claude: base64 image blocks. Codex: `localImage`.
- `send` while a turn runs hands the text to the running turn (Claude: just written; Codex: `turn/steer`, or the next turn if that fails). The queue lives in the host.
- `fork: true` with `resume`: continues in a new conversation that begins with the old one's history.
- `compact()`: Claude `/compact` as a message, Codex `thread/compact/start`.
- `refresh()`: asks for `limits` and context again. Never sends a message to a model. Claude: control requests `get_usage` (`rate_limits.five_hour` and `.seven_day`, each `{utilization, resets_at}` or `null`; `subscription_type`) and `get_context_usage` (`totalTokens`, `maxTokens`, `percentage`). Codex: `account/rateLimits/read` and its update notification.

New events:

| Event | Meaning |
|---|---|
| `{type:'about', models, modes, commands}` | What the program offers, sent once after the plan check. `models`: `[{id, label, detail, efforts:[ids], defaultEffort, images}]`; `modes`: `[{id, label, detail}]`; `commands`: `[{name, detail, hint}]` without the leading `/` (Codex skills: `name` with `$`) |
| `{type:'options', model, effort, mode}` | What is really in use now, also after the program changed it itself (for example when a plan was approved) |
| `{type:'limits', windows:[{label, usedPercent, resetsAt}], note?}` | Use of the subscription. `label` such as `5 hours` or `7 days`. `resetsAt` in milliseconds. Unknown values are left out, never guessed |
| `{type:'usage', used, size}` | now with `size` for Claude too |

`ask` gets two more kinds:

- `kind:'plan'`: `{title, markdown, choices:[{id:'planAsk'}, {id:'planEdits'}, {id:'deny', label:'Keep planning'}]}` (Claude's `ExitPlanMode`). After `planEdits` the mode is `edits`, after `planAsk` it is `ask`.
- `kind:'question'`: `{title, questions:[{id, header, text, options:[{label, detail}], multi}], choices:[{id:'submit'}, {id:'deny', label:'Skip'}]}` (Claude's `AskUserQuestion`, Codex's `item/tool/requestUserInput`). `more.answers` = `{[question id]: [labels or own text]}`. A question marked secret is refused, because Agent Board never handles passwords.

`more.text` with `deny` is the user's reason; the agent gets it.

## Chats

- A conversation keeps `options`, a queue and a history. The log gets `options`, and `about` and `limits` are kept per agent for the whole window (and `about` in global state), so that the pickers work before a program runs. If nothing is known yet, one short program start without a message fetches them.
- `user` events get an `id`, `images: [{name, src}]` for the page, and `checkpoint` (the id from `git.checkpoint`, taken just before sending, not for reviews; sending never fails because of it).
- Queue: `{type:'queue', items:[{id, text, images}]}` holds what waits. The next one is sent when the turn is done; after Stop or a failure the queue waits until the user sends or presses its send button.
- History: every conversation is a file of its own. `listLogs(storage, where)` -> `[{id, title, at, messages}]`, newest first. `startOver` keeps the old one. The user can open an old one, and fork.
- Exports of `lib/chat.js`: `setUp(context, { onAction, onChange, onLimits })`, `getChat`, `findChat`, `workingChat`, `waiting`, `showChat(task, agent, isReview)`, `startChat(task, agent, isReview, { text, prompt, options, images })`, `showStart()` (the page without a chat), `openSideBySide([{task, agent, isReview}])` (at most 4, in a grid), `insert(text)` (into the chat shown last), `endTask(folder)` (ends its programs and closes its tabs), `closeAll`.
- A chat has `status()` (`needs you`, `working`, `idle`), `summary()` -> `{ unread, failed, lastText, at }`, `markRead()`, `markUnread()`. It becomes unread when a turn ends while no page shows it, and read when it is shown.
- Exports for the limits: `limits()` -> `{claude, astra}` (each `{windows, note, at}` or `null`, kept in global state) and `refreshLimits()`, which asks running programs, and starts a short one without a message for an agent that has none. Only call it when the user asks for it.
- `onAction(name, task, data)` names: `reviewChanges`, `changesSince` with `data = { id }` (a checkpoint), `handOver`, `finish`, `newTask` with `data = { text, agent, options, images }`, where `agent` is `claude`, `astra` or `both`.
- The page can ask the host for: undo (confirmation, then `git.restore`; refused while an agent works; the agent is told with the next message), changes since a message, copy to the other agent's chat, history, export as Markdown.

## The page

Host to page, new: `init` also has `about`, `options`, `limits: {claude, astra}`, `agents: [{id, label}]`; `{type:'completions', key, seq, items:[{label, insert, detail}]}`; `insert` may arrive right after `init`.

Page to host, new:

- `{type:'send', text, images:[{name, mime, data}]}` (base64, png/jpeg/gif/webp, at most 5 of 5 MB)
- `{type:'newTask', text, agent, options, images}` from the start page
- `{type:'setOptions', options}`, `{type:'answer', id, choice, answers, text}`
- `{type:'complete', seq, query}`: file names for `@`
- `{type:'queue', name:'remove'|'edit'|'sendNow', id}`; the host answers `edit` with `insert`
- `{type:'undo', id}`, `{type:'changesSince', id}`, `{type:'toOther', text}`
- actions, new: `finish`, `history`, `fork`, `export`, `compact`, `sideBySide`

What the user sees:

- Start page (no chat): a box "What should be done?", a choice Claude / Astra / Both, model and mode, and Start. The name of the task is made from the first words.
- Message box: attach, `@` and `/` menus while typing, model with effort, mode, context, and the limits of both subscriptions.
- `/` menu: Agent Board's own commands first (`/new`, `/model`, `/plan`, `/compact`, `/history`, `/export`, `/review`), then the program's.
- Each of the user's messages: undo the files to before it, changes since. Each answer: copy, send to the other agent. Queue above the box. Cards for plans and questions. Find in the chat (Ctrl+F).

## The board

- Groups: Needs you, Working, Ready for review (idle, with changes, or unread), Idle, Done. Pinned tasks first in their group. A switch turns groups off. Done is closed at first.
- Row: own title, agent, files, commits, age, and what a review is doing. State icon with colour, dot when unread, tooltip with the last answer.
- Row menu: open, open in tab, changes, hand over, stop, rename, pin, mark unread, mark as done / restore, compare with, finish (merge, then remove), open a terminal there, open the folder in a new window.
- Commands: New Task, Show Agents Side by Side, Next Question, Add to Chat (file or selection), Compare Tasks, Plan Usage.
- Status bar: use of both plans, such as `Claude 34% · Astra 12%`, details in the tooltip.
- A message when a hidden chat finishes or fails (setting `agentBoard.notifyWhenDone`).
- `lib/task-notes.js` keeps title, pinned and done per task folder in VS Code's global state. Git stays the only source of which tasks exist.

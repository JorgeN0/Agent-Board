# How the chats work

A chat is a conversation with one agent about one task, in the side bar or in editor tabs. It runs the unmodified `claude` or `codex` program over stdin and stdout.

```
claude  <->  lib/claude-session.js  \
                                      >  events  >  lib/conversation.js  >  lib/chat.js  <->  media/ (the page)
codex   <->  lib/codex-session.js   /
```

The rules in CLAUDE.md apply everywhere.

| File | Does |
|---|---|
| `lib/claude-session.js`, `lib/codex-session.js` | One program's protocol. No other file knows it |
| `lib/claude-helpers.js` | What Claude has at work beside its answer |
| `lib/conversation.js` | Keeps and saves the events, starts and ends the program, queues messages, takes checkpoints, makes the card of what an answer changed |
| `lib/chat.js` | The set of chats, `mayStart`, what a page is told, what the board may ask for |
| `lib/chat-actions.js` | What the user does in a page |
| `lib/chat-agents.js` | What is true per agent and not per chat: what its program offers, and the limits |
| `lib/chat-content.js` | Pictures, `@` file search, export as Markdown |
| `lib/chat-pages.js` | The side bar page and the tabs, side by side, the content security policy |
| `lib/chat-log.js` | A file for each conversation, and the list of earlier ones |
| `lib/later.js` | The times of "Send later" |
| `lib/handover.js` | A conversation as text for the next agent |
| `lib/prompts.js` | The saved prompts |
| `lib/checks.js`, `lib/user-command.js` | The commands of the user (checks, setup, app), see below |
| `lib/folder-lock.js` | Says to other VS Code windows that an agent works in a folder |
| `media/` | The page. `scripts.json` gives the order of its scripts: each uses those before it. `transcript.js` also runs in the host. `suggest.js`: the grey text and earlier messages. `activity.js`: the card of helpers and the line of the goal. `connected.js`: the connected tools |

A conversation goes on whether or not a page shows it. A program starts with the first message. An idle program that no page shows is ended after 10 minutes, and the next message continues the conversation.

## Sessions

```js
startClaudeSession({ program, args, env, cwd, isReview, options, onEvent })          // resume and fork are in args
startCodexSession({ program, args, env, cwd, model, isReview, resume, fork, options, earlier, onEvent })
// both return { send(text, images), answer(id, choice, more), setOptions(options), stop(), compact(), refresh(), dispose(now) }
// optional: setGoal(text), clearGoal(), review(target), tools()
// Claude also takes `suggestions`, and `send(text, images, { human })`
```

- `send`: before the program is ready, the message waits. During a turn it goes to that turn (Claude: written at once; Codex: `turn/steer`, or the next turn if that fails). `images` is `[{path, mime}]`.
- `answer`: unknown ids and choices are ignored. `more` is `{answers?, text?}`: `answers` maps a question id to a list of strings, `text` is the reason for `deny` (Codex has no field for it, so it is sent as a message).
- `stop`: answers open questions with `deny` and interrupts the turn.
- `compact`: Claude gets `/compact`, Codex `thread/compact/start`, an ACP agent the prompt `/compact` if it offers that command. Without it, `compact` says so in a notice and returns `false`.
- `refresh`: asks for limits and context. It never sends anything to a model.
- `setGoal(text)`, `clearGoal()`: Claude gets `/goal <text>` and `/goal clear` as messages.
- `review(target)`: `'uncommitted'` or `{branch}`. Codex only.
- `tools()`: resolves with `[{name, status, tools?, note?}]`; `status` is `ready`, `failed`, `signIn`, `starting` or `off`. Nothing else of a tool's configuration leaves the session file: it can hold secrets. It sends no message.
- `human`: the user typed this message (not a team's, not a handover). Claude is told so (`origin: {kind:'human'}`), or the word "ultracode" in it does nothing.
- `dispose(now)`: ends the program. No events follow. Resolves when it is gone.

**Plan check.** Nothing is sent before it has passed. Claude: `account` in the reply to `initialize` has a `subscriptionType`, no `apiKeySource`, and `apiProvider` is `firstParty` or missing. Codex: `account/read` gives `type: "chatgpt"`, and the thread's `modelProvider` is `openai` or missing. Read only those fields. Never log, store or emit anything else from `account`.

Unknown messages are ignored. An unknown request gets an error or a refusal, never an approval.

## Options and modes

`options` is `{model, effort, mode, fast, style}`. `null` means the program's default. `fast` (Codex) and `style` (Claude's answer style, one of `about.styles`) belong to one chat and never become a default; a new chat has neither. Claude refuses `fast`, which is billed beyond the plan. `setOptions` returns `false` if the program must be started again. The host then ends it once idle and resumes.

| Mode | Claude | Codex |
|---|---|---|
| `ask` (default) | `manual` | The user's own Codex settings |
| `plan` | `plan` | Read-only sandbox, approvals by the user, and a first line that asks for a plan only |
| `edits` | `acceptEdits` | Not offered |
| `auto` | `auto` | `approvalPolicy: 'on-request'`, `approvalsReviewer: 'auto_review'`, own sandbox |

- Claude takes `--permission-mode` at the start, always. While running: `set_model` and `set_permission_mode` (`ask` is called `default` there).
- Claude takes a level of effort while running (`apply_flag_settings`); `ultracode`, a level after `max` for models with `xhigh`, is `xhigh` with `ultracode: true`. Back to the model's own choice needs a new start, and so does an answer style (`--settings`). After the start and each change `get_settings` says what the model really uses, which is what `options` reports as `effortInUse`. Nothing else of that reply is read.
- Codex takes everything with the next `turn/start`, and **it sticks to later turns**. So model, effort and mode that were changed are sent back as the values `thread/start` reported (the model: the `codexModel` setting if there is one). Without a known effort, only a new start gets back to it.
- A resumed or forked Codex conversation may report a mode as the user's own. So the log keeps `own` (the settings of a new conversation) and `modeUsed`. With `modeUsed` the host passes `earlier`, and those values count.
- `never ask` and `no sandbox` are never sent. If the user's settings have them, the mode shows as `other` until a mode is chosen. `other` is never asked of a program.
- A review ignores the mode and stays read-only. Claude: plan mode, `--disallowedTools`, and `ExitPlanMode` is refused. Codex: a read-only sandbox.

## Events

Plain JSON. A later event with the same `type` and `id` updates the earlier one: `delta` is added to the text so far, other fields replace the old value.

| Event | Meaning |
|---|---|
| `{type:'session', id, model, own?}` | The id to continue with. `own` (new Codex conversations) stays in the host |
| `{type:'busy', busy}` | Whether a turn is under way |
| `{type:'helpers', helpers}` | All helpers of the present activity, replacing the last list: `[{id, name, kind, status, detail?, tokens?, tools?, seconds?, background?}]`, at most 100, running first. `kind`: `agent`, `command`, `workflow`, `other`. `status`: `running`, `done`, `failed`, `stopped`. `background`: goes on without a turn. State, not a row |
| `{type:'goal', goal}` | `null` or `{text, status, rounds?, reason?, seconds?, tokens?}`; `status`: `active`, `paused`, `blocked`, `limited`, `done`. State |
| `{type:'suggestion', text}` | A suggested next message. Live only: never saved, gone with the next `user`, `busy: true`, `agent` or `end`. Claude, with the setting `agentBoard.suggestions`; not for reviews or team members |
| `{type:'user', id, text, images?, checkpoint?}` | Added by the host. `images`: `[{name, file, mime}]` in the log, `[{name, src?}]` for a page |
| `{type:'text', id, delta}` or `{type:'text', id, text}` | The answer, in Markdown |
| `{type:'thinking', id, delta}` or `{type:'thinking', id, text}` | The reasoning |
| `{type:'tool', id, kind, title, detail?, notes?, status, output?, files?}` | Something the agent does. `kind`: `command`, `edit`, `read`, `other`. `status`: `running`, `done`, `failed`, `declined`. An update may have only some fields |
| `{type:'output', id, delta}` | More output for a tool |
| `{type:'plan', steps:[{text, status}]}` | The to-do list, one per turn. `status`: `pending`, `active`, `done` |
| `{type:'ask', id, kind, title, detail?, notes?, reason?, files?, markdown?, questions?, choices:[{id, label}]}` | A question to the user, see below |
| `{type:'asked', id, choice, answers?, text?}` | Answered, or withdrawn (`'none'`). `answers` of a question, `text`: the reason for `deny` |
| `{type:'usage', used, size?, compactsAt?, parts?:[{name, tokens}]}` | Tokens in the conversation and how many fit. `compactsAt`: with this many the program sums up by itself. `parts`: what fills it (Claude) |
| `{type:'compact', status, auto?, error?}` | The conversation is summed up to make room. `status`: `running`, `done`, `failed`, `stopped`. `auto`: the agent did it by itself. The host adds `running` when the user asks |
| `{type:'notice', level, text, undo?}` | `level`: `info`, `warning`, `error`. `undo` is the checkpoint made before an undo |
| `{type:'agent', agent, label, from, fromLabel, text, unseen?}` | Added by the host: another agent goes on. `unseen`: the one before had not got the conversation |
| `{type:'check', id, kind, status, command, output, seconds, note?, tree?}` | Added by the host: a command of the user. `kind`: `checks`, `setup`. `status`: `running`, `passed`, `failed`, `stopped`. Each update has all fields |
| `{type:'changes', id, message, from, to, files, added, removed, more?}` | Added by the host: what a turn changed, see below. `message`: the `user` event that began the turn. `from`, `to`: the checkpoints before and after it. `files`: `[{path, status, added?, removed?, note?}]`, at most 200; `more` is how many are left out. `added` and `removed` count all files |
| `{type:'turn', status, error?}` | A turn ended: `done`, `stopped`, `failed` |
| `{type:'end', error?}` | The program ended. The next message starts it again |
| `{type:'about', models, modes, commands}` | What the program offers, after the plan check. `models`: `[{id, label, detail, efforts, defaultEffort?, images}]`. `modes`: `[{id, label, detail}]`. `commands`: `[{name, detail, hint}]`, without `/` (Codex skills start with `$`). `styles`: names of answer styles (Claude). `can`: of `goal`, `review`, `tools`, `suggest`. A model with a fast speed has `fast: {label, detail}`. `images: false` if the program takes no pictures at all |
| `{type:'options', model, effort, mode, modelInUse, effortInUse, revert?}` | `model` and `effort` are the choice (`null`: none), the `InUse` values what the program reports, `mode` as it really is. `revert` is what a program that refused a change tells the host to put back |
| `{type:'limits', windows:[{label, usedPercent, resetsAt?}], note?}` | Use of the subscription. `resetsAt` in milliseconds. Unknown values are left out |
| `{type:'queue', items:[{id, text, images, at?, due?}]}` | Added by the host: the messages that wait. With `at` it is sent then; with `due` its time passed, or it was set for another agent, and it waits for the user. See "Send later" below |

**The room left.** A chat whose program says `size` has a meter under the message box: `1 - used / (compactsAt or size)` is left, and it opens to the `parts`. Its button sends the `compact` action; an agent that cannot be asked (`task.canCompact`, or no `/compact` command) has none. `media/transcript.js` keeps one `compact` entry for each compaction, with `before` and `size` (`compactsAt`, else `size`, as the meter measures) from the usage when it began and `after` from the first lower one that follows, and closes one that is still `running` when the turn or the program ends. The handover to another agent leaves it out, the saved file has one line for a done one.

`about` and `limits` are not part of a conversation. `lib/chat-agents.js` keeps them in global state and pages get them with `agent` added (`limits` also with `at`). If `about` is not known when a page opens, a program is started without a message to ask, in the extension's storage folder.

| `ask` kind | Carries | Choices |
|---|---|---|
| `command`, `edit`, `read`, `other` | | `allow`, `allowSession` (Claude: only with a suggestion its label can state), `deny` |
| `plan` (Claude) | `markdown` | `planAsk` (then mode `ask`), `planEdits` (then `edits`), `deny` |
| `question` | `questions:[{id, header, text, options:[{label, detail}], multi}]` | `submit`, `deny` |

- `files` is `[{path, diff}]`: a path relative to the task folder when inside it, and a unified diff without file headers.
- A question shows all it allows. What the title and detail do not show goes in `notes`, such as `Outside the task folder`. The `detail` of an `ask` is never cut.
- A secret question from Codex is refused: Agent Board never handles passwords.
- A question or a plan is shown as its card only, with no tool row. A `Write` whose old file cannot be compared (not text, too large) says `Replaces the whole file`.
- Every `ask` gets exactly one `asked`. `output` is cut to its last 20,000 characters.

## Send later, and the start page

A page sends `send` with `later: {when, at?}`; `when`: `hour`, `tomorrow`, `reset` (`at` is the `resetsAt` of a limit of that agent used to 80% or more) or `time` (the host asks for HH:MM). The page never decides another time, and at most 7 days ahead. The message waits in the queue with `at`, and no other message waits for it. At its time it is sent, or joins the queue if the agent works. Found more than 2 minutes late (VS Code closed, computer asleep), after a switch of agent, or if it cannot leave, it gets `due` instead and waits for the user. A file `later-<id>-<time>` beside the conversations lets only one window send it; those with a time more than 8 days ago are deleted when the extension starts. The question before a task is removed says how many messages with `at` are dropped with it. The workspace state `agentBoard.later` names the chats to open after a reload, once the extension is active.

The start page asks `branches` and is answered `{type:'branches', usual, names}`; the `tasks` message has `from`, the usual one. `newTask` may carry `base` (one of the names) and `background: true`, which shows no chat and is answered `started`. The branch of another task is not offered.

## Helpers that go on without a turn

Claude can go on after its answer: subagents, commands in the background, workflows. So can the helpers of Codex. Files can then change although no turn is under way, so a chat has a fourth status:

| `conversation.status()` | Means |
|---|---|
| `needs you` | A question is open |
| `working` | A turn is under way |
| `background` | No turn, but a helper with `background` runs |
| `idle` | Nothing |

- Everything that needs the task to be free asks for `idle`: merge, removal, undo, checks, a switch of agent, another agent in the folder, compact, copy, a team step, ending the program for being unused or for new options. `lib/agents.js` has the words (`helpersAtWork`).
- Only a turn holds messages: they are sent at once in `background`, and waiting ones leave.
- `lib/claude-helpers.js` follows `system/background_tasks_changed` (the whole set each time) and `task_started`, `task_progress`, `task_updated`, `task_notification`. That something runs in the background is told at once, the rest at most twice a second.
- A helper of Codex is a thread of its own (`fromHelper` in `lib/codex-session.js`). What it writes is not an answer, so only what it does is shown, in its line of the card. What it asks is shown under its name (`Helper "name": …`), and its questions stay when the turn ends. Stop interrupts each one, pauses an active goal first, and ends the program if a helper is left after 5 seconds.
- When a task ends by itself, Claude begins a turn about it. Until it does, for at most 1.5 seconds, the list keeps a line "Claude takes in the results", so that nothing slips in between.
- A turn that the program begins by itself (`system/init`, a stream event or an answer of its own) is busy, has an end, and its own card of changes, compared with the copy after the turn before. Its card has no user message, so `message` is its own `id`, which Undo accepts. If the folder is reserved just then, the turn is stopped.
- **Stop** interrupts the turn, clears an active goal (within the same turn) and sends `stop_task` for each task. If one is left after 5 seconds, the program is ended. Without a turn it reports a stopped turn, so that a team waits. A turn that begins after it is interrupted.
- The list is emptied when the program ends for whatever reason, and a turn before it then counts as `failed` or `stopped`.
- A permission question of a helper (`agent_id`) stays open when the turn ends.

## The page

Host to page:

| Message | Meaning |
|---|---|
| `{type:'init', place, key, task?, chat?, events, about, options, limits, agents}` | Draw from the start. `place`: `sideBar`, `tab`. `task`: `{name, branch, agent, agentLabel, isReview, canTerminal, canCopy, canCompact}`; without it, this is the start page, and `about` is per agent. `chat`: `{task, agent, isReview}`, kept by `setState` for a reload. `limits`: `{claude, astra}` (the id of Codex: tasks from before 0.6 have it stored). `agents`: `[{id, label}]`. `suggestions`: whether to suggest in an empty box |
| `{type:'event', event}` | One new event |
| `{type:'tools', key, tools}` or `{type:'tools', key, error}` | The answer to the action `tools` |
| `{type:'insert', key, text, images?, add?}` | Put this into the message box. `images`: `[{name, mime, data}]`. With `add` it goes at the end, after a blank line, also into the kept box of a chat that is not shown, and the focus stays |
| `{type:'noted', seq, name, error?}` | The answer to `note`, to the page that asked |
| `{type:'notSent', key, text}` | The box gets the message back |
| `{type:'completions', key, seq, items:[{label, insert, detail}]}` | Files for `@` |
| `{type:'turnDiff', key, id, path, diff?, note?}` | The answer to `turnDiff` |
| `{type:'agents', agents, offers, others}` | The set of agents changed while a chat or the start page is shown. The conversation stays. `others`: `[{id, label}]`, on this computer but not turned on; `init` has it too |
| `{type:'used', id}` | The answer to `connect` with name `use`: the page stops waiting, and picks the agent if it is on now |
| `{type:'prompts', prompts:[{name, text}]}` | The saved prompts, when they have changed. `init` has them too |

Page to host. All but `ready` carry the `key` of their chat. A message with another key is dropped.

| Message | Meaning |
|---|---|
| `{type:'ready'}` | Send `init` |
| `{type:'send', text, images}` | `images`: `[{name, mime, data}]`, base64, at most 5 of 5 MB, checked by content. The page makes a larger picture smaller first (longest side 2576 px), except a GIF. An agent or model that takes no pictures refuses the message before it is in the conversation, and `notSent` gives it back |
| `{type:'stop'}`, `{type:'answer', id, choice, answers?, text?}` | |
| `{type:'note', name, seq, id?, view?, path, line, side, content, text}` | A note on a line of a diff, see below. `name`: `send`, `insert`. `id`: the card of changes. Without it, from the side bar page and without a `key`: the Changes view `view` |
| `{type:'prompts', name, text?}` | `save` (with what is in the box) or `remove`. The host asks for the name, or which one. The `key` does not matter |
| `{type:'setOptions', options}` | Changed model and effort become the agent's default for new chats. The mode does not |
| `{type:'complete', seq, query}` | Ask for files |
| `{type:'turnDiff', id, path}` | A file of a card of changes was unfolded. The host takes the copies from the card `id` in its own log, never from the page |
| `{type:'queue', name, id}` | `remove`, `edit` (answered with `insert`), `sendNow` |
| `{type:'undo', id}`, `{type:'changesSince', id}` | `id` of a `user` event, or the `undo` of a notice |
| `{type:'toOther', text}` | Show the other agent's chat (usually its review) with the answer in its box. Nothing starts |
| `{type:'openFile', path}`, `{type:'openLink', url}` | A file opens only if it is inside the task folder (links resolved) or the conversation names it in `files`. Only `http:` and `https:` links open |
| `{type:'action', name}` | `reviewChanges`, `handOver`, `finish`, `openInTab`, `openInTerminal`, `newChat`, `workChat`, `history`, `fork`, `export`, `compact`, `sideBySide`, `runChecks`, `stopChecks`, `newTask` (from a chat: show the start page, running chats go on), `goal` (the host asks for the text; not in reviews or teams), `clearGoal`, `ownReview` (the host asks what to look at), `tools` (answered with `tools`), `toggleSuggestions`, `runApp`, `stopApp` |
| `{type:'openApp', url}` | "Open page" on the card of the app. It opens only if `url` is the one the host gave that card and the app still runs |
| `{type:'newTask', text, agent, options, images, name?}` | From the start page, `key` is empty. `agent`: `claude`, `astra`, `both`. A second one while a task is made is ignored. If the user cancels, `notSent` gives the text back. With several agents, `models` (`{ [agent]: id }`) has the models that were picked |

VS Code throws a hidden page away. It says `ready` again when shown. What an agent writes is untrusted: the page never uses `innerHTML` and loads nothing from the internet.

### Notes on a line

The lines of a card of changes and of the Changes view of one task can be picked (`media/notes.js`). Compare, questions and the steps of an agent take no notes. The Changes view can do so when `changes` has `notes: {of, agent}`: the folder of the task and the name of its working agent.

The host checks every part of `note`: `path` must be a file of that card (from the log) or of the open view, `line` a positive whole number, `side` one of `added`, `removed`, `same`. Anything else is dropped without an answer (a view that is not open any more is answered with an error). `content` is the line as the user saw it, since the file may have changed. The host makes the message (`noteText` in `lib/chat-content.js`): it begins with "About", so it is never a command, and neither the path nor the line can leave its place. `send` is the normal send of the chat, with its checks and queue. `insert` adds to the box and sends nothing. For the Changes view the task is read from Git again, and its working agent gets the note.

## Everything happens in the panel

The owner wants no popups, editor tabs, diff editors or terminals unless they choose one on purpose. So the page in the side bar also shows the list of tasks, every question of the extension itself, its messages and the changes. `lib/dialogs.js` is the only file that asks or tells the user something; no other file calls `showQuickPick`, `showInputBox` or `show...Message`. The save dialog of the export stays, and a VS Code message is used only for news while the panel is hidden.

These messages belong to the page, not to a chat, so they carry no `key` that must match.

Host to page:

| Message | Meaning |
| --- | --- |
| `{type:'dialog', id, kind:'confirm', title, detail?, buttons:[{id, label, danger?}], cancel?}` | A question over the page. The page adds Cancel (`cancel` is its label). `detail` may have several lines |
| `{type:'dialog', id, kind:'pick', title, detail?, items:[{id, label, detail?}], many?, most?, button?}` | Choose one, or with `many` up to `most`, and then press `button` (default `Show`). More than 8 items get a filter box |
| `{type:'dialog', id, kind:'input', title, detail?, value?, placeholder?, error?, lines?}` | A line of text, or several with `lines` (Shift+Enter). The same `id` again, with `error`: the text was refused, and what was typed stays |
| `{type:'dialogGone', id}` | The question is withdrawn |
| `{type:'toast', id, level, text, button?}` | A short message. `info` goes away by itself, `warning` and `error` stay until closed |
| `{type:'toastGone', id}` | The chat it was about is on the page now |
| `{type:'tasks', groups:[{id, title, tasks:[...]}], message?}` | The list. A task is `{id, name, branch, agent, agentLabel, state, detail, current?, pinned?, done?, unread?, busy?, merged?, team?, also?}`; `state` is `needs`, `working`, `ready`, `idle` or `done`. `also` says which other tasks changed the same files (`also in "dark-mode"`); the files are named in `hint`. `message` says why there is no list |
| `{type:'live', tasks:[{id, live}]}` | What changed of `live`, see below. At most one a second: the first at once, the last never lost |
| `{type:'work', now, isAll, minutes, hours, busy}` | How much each agent did, see below |
| `{type:'changes', id, title, detail?, files:[{path, status, note?, reviewed?}], uncommitted?:{detail, files}}` | Show these changes over the conversation. `status`: `A`, `M`, `D`. A file with a `note` has no diff. `uncommitted`, only for the changes of one task, is what is not committed (compared with HEAD); with it the page has the switch, the ticks and, when it has files, Commit... |
| `{type:'reviewed', id, path, head, on}` | The same file in the other list is ticked or not |
| `{type:'fileDiff', id, path, head?, diff?, note?, reviewable?, reviewed?}` | The answer to `fileDiff`: a unified diff without file headers, or why there is none |

Page to host:

| Message | Meaning |
| --- | --- |
| `{type:'dialog', id, value}` | The `id` of a button or item, a list of them with `many`, the text, or `null` for Cancel and Escape |
| `{type:'toast', id}` | Its button was pressed |
| `{type:'board', name, id}` | Run a command of the list on the task `id`: `openAgent`, `reviewChanges`, `handOver`, `stop`, `rename`, `pin`, `unpin`, `markUnread`, `markDone`, `restore`, `compare`, `finish`, `removeTask`, `openTerminal`, `openFolder`, `runChecks`. Without an `id`: `refresh`, `compare`, `usage`, `nextQuestion`, `checksCommand`, `setupCommand`, `cleanUp` |
| `{type:'fileDiff', id, path, head?}` | A file was unfolded; `head`: in the list of what is not committed. The answer has `diff` or `note`, and `reviewable` and `reviewed` when the file can be ticked |
| `{type:'reviewed', id, path, head, on}` | Tick or untick "Reviewed". Only counts for a file the page was sent the lines of; the mark is for that content |
| `{type:'commit', id}` | Commit what the view shows. The host asks for the message, and refuses and sends a new view when the branch, HEAD or a file is no longer the same |
| `{type:'openDiffs', id}` | Show the same changes in VS Code's own diff editor |
| `{type:'changesClosed', id}` | Back to the conversation |

Only the page in the side bar gets `tasks`, `live` and `work`. No Git is read for the last two, and nothing is computed for them while that page is not there.

Every task of `tasks` has `live: {line?, kind?, helpers?, queued?, model?, effort?}`, and each `live` is whole: a field that is missing is gone. It is that of the chat that waits for the user, also a review, else of the task's own chat.

- `line`: what the chat does, in one line of at most 120 characters; missing when nothing goes on. `kind` says which: `ask` (`Asks: <title of the question>`), `tool` (the title of the newest tool that runs), `think` (also after a tool: nobody knows yet what comes), `write`, `helpers` (`Helpers go on`), `asked` (`Asked: <line>`: the last turn ended by itself and the last line of its answer ends with a question mark, until the next message; not while the chat's team goes on; it counts nowhere and moves no task). With a `line`, `detail` does not say `working`, `needs you` or `helpers at work`.
- `helpers`, `queued`: how many helpers run and messages wait, left out when 0.
- `model`: the label that `about.models` has for the chosen model, else for the one in use; or its id, which `modelName` makes readable for Claude. `effort`: the id of the level.

`work`: `minutes` and `hours` are `{[agent]: {[slot]: steps}}`, a slot being `Math.floor(ms / 60000)` or `Math.floor(ms / 3600000)`, for the last 24 hours and 7 days. `isAll` has everything and follows `tasks` whenever the page says `ready`; otherwise only the slots that changed, each with its whole number. `busy`: the agents with a chat that is `working` or `background`. At most one a second.

A **step** is one tool an agent used or one answer it wrote: a new `tool` or `text` id, counted by the host as events come in (`lib/chat.js`), also in reviews. Loading a conversation counts nothing. `lib/work-log.js` keeps the numbers, no names and no text, for this project in workspace state (`agentBoard.work`), saved at most every 10 seconds and when VS Code closes.

How the page shows them:

- A row (`media/tasks.js`) keeps its last `line` when a `live` comes without one, so that it does not jump between two tools. Only `tasks` takes the line away.
- The strip (`media/strip.js`) has the other tasks that are `needs`, `working`, or `ready` and unread. A chip asks for `openAgent`, as a row does.
- The graph (`media/graph.js`) adds the slots up for the chosen time. The time goes on while nobody works, so it is drawn again every 20 seconds, but only when it is visible. The curve never goes above or below the points it connects. The light over the lines is a window that moves over a finished picture: nothing is drawn again for it.
- Rows glide to a new place (`ui.glide`), with at most 40 of them, and never with reduced motion.

- An answer only counts if it names something that was offered. The host never acts on a label.
- A question must not be answered by accident: no button that does something has the focus when a question appears, and Enter is ignored for its first 400 ms.
- One question at a time; the next waits. After the page was hidden, the host sends the open question, the list and the changes again.

## Rules in the conversation

- **One agent per folder** (`mayStart`): no other work chat with a running program, even an idle one, no terminal tab, and the folder not reserved (`reserve` and `isReserved` in `folder-lock.js`: the files are being changed). `folder-lock.js` also covers other windows. Reviews are read-only and counted apart.
- **What costs money beyond the plan is asked about.** A message to Claude that begins with `/ultrareview`, `/fast`, `/usage-credits`, `/extra-usage`, or `/code-review` with the word `ultra` needs a yes (`mayCost` in `chat-actions.js`); Cancel gives the text back.
- **Nothing is sent twice.** A message waits in the host's queue while the agent works, and leaves the queue before it is sent. The next goes when a turn is done. After Stop or a failure the queue waits for the user. The queue is saved with the conversation; after a reload it waits for the user too.
- **A mode never carries over to another chat.** New and copied conversations start in `ask`, unless the user picked a mode on the start page. Only model and effort are remembered as defaults.
- **A terminal and a chat never share a conversation.** Moving to a terminal ends the program first.
- A task's first message is wrapped in the task prompt (`Task:`), but not a `/` or `$` command and not in a review.
- A program that does not tell its limits in a chat but has a command for it (`usage` in `AGENTS`, such as `agy usage --json`) is run for them (`lib/usage.js`). It starts no conversation and sends nothing to a model.
- The limits are asked for after the plan check and after each turn, at most once a minute per agent and window. What a turn used within that minute is read when it is over.
- The plans are also used outside Agent Board, so the limits are read again (`freshenLimits` in `lib/chat.js`) when a page opens, when a period was reset, and every 5 minutes (15 while no page shows). A running program is asked, or else one is started without a message, but only while the window has the focus.
- Limits read more than 20 minutes ago, or for a period that was reset since, are not shown.
- Codex's `account/rateLimits/updated` names only what changed, and may be about another limit than the plan's own (`limitId`). It is merged field by field.
- `openInTab` moves only that chat. Side by side opens new columns when the open ones hold other things.
- Pages, tabs, popups and the export use the task's title; `redrawTitles()` follows a rename.
- History: `newChat` keeps the old conversation. A saved one is tied to the folder's creation time, so a new task of the same name does not get it.

## Checkpoints, undo, merge and removal

All Git goes through `git()` in `lib/git-run.js`: a list of allowed forms, no shell, four at a time. Commands that touch an index only get a copy (`withIndexCopy`).

- **Checkpoint** (`lib/checkpoints.js`): taken before each message of a work chat, and after each turn. If the files are those of the newest checkpoint, that one is used, so the copy after a turn is also the one before the next message. A commit on no branch, under `refs/agent-board/`, of all files that are not ignored. No hooks run. The last 50 per folder are kept. Skipped when the new files are over 200 MB. A failure never stops the message.
- **What an answer changed**: when a turn ends (done, stopped or failed), or the program does, `conversation.js` saves the files and compares them with the checkpoint of the message that began the turn (not one that joined it). No difference, no checkpoint before, a review or a compaction: no card, and an error here is silent. No message leaves in that folder and no undo begins until the copy is made. A message that joined a turn and then gets one of its own is compared from the copy between them. The card shows both sides from Git, so later changes, commits and renamed branches change nothing. Another agent is not told of it, and the saved Markdown gets one line.
- **Undo** asks first, needs every agent in the folder to be idle, and saves a checkpoint of the present files (a note offers to get them back). It refuses to overwrite an ignored file. HEAD, branches, the index and ignored files stay. No popup afterwards. The agent, not the chat bubble, gets a sentence about it with the next message.
- **Merge** (`lib/finish.js`): checks that both folders are on the expected branches, nothing is uncommitted or half done, and `merge-tree` finds no conflict. After the user agrees it checks again, then merges that commit with `--no-ff`. A failed merge is aborted.
- **Removal**: only a task whose commits are all in the base branch. The user sees the ignored files that will be lost. After checking again: `worktree remove` and `branch -d`, without force, then the checkpoint refs.

## Checks, and the setup of new tasks

Two of the three commands that the user typed (`lib/checks.js`; the third is [Run app](#run-app)). They are kept in global state by the path of the main folder. A page can only say "run the checks of this task", "stop" and "ask for the command"; no message carries a command.

- `lib/user-command.js` makes argument lists of the text, one command per line, and refuses what only a shell understands. Each command is spawned without a shell as the leader of a process group. Stop, the 30 minutes, closing VS Code and the end of the command itself end the whole group (`SIGTERM`, after 3 seconds `SIGKILL`). The last 20,000 characters of both streams are kept, without colour codes. A program that makes a group of its own is not reached.
- The environment is that of other agents (`withoutKeys`).
- While one runs, the folder is reserved (`reserve` in `folder-lock.js`, with the sentence that is shown): no message, review, switch, terminal, undo, merge or removal there, in this window or another. It does not start while an agent works.
- The card is in the work chat of the task's agent. A card that is still `running` when a conversation is opened and nothing runs becomes `stopped`. The page builds "Give this to …" itself: command and output in a fence that they cannot close, put into the box, not sent.
- `tree` is what the files were when the checks began. **Finish task** compares it with the tree of the commit it merges.
- **Setup**: `commands.js` makes the folders, shows the chats and returns; the rest goes on by itself. The first message waits in the chat's queue (`prepareChat` in `chat.js`), so it is saved with the conversation. It leaves when the folder is ready. After "Do Not Start" it goes into the box if a page shows that chat, and else stays in the queue. A team starts when all folders are done; with its lead missing, or alone, those that are ready start as to compare. Without a chat (`openIn: terminal`) the description is kept in `agentBoard.unsent` and offered by "Start fresh".

## Run app

The third command of the user (`lib/run-app.js`), kept and asked for like the checks, run by the same `user-command.js` without the time limit. One for a task, at most 4. It reserves nothing, so an agent may work meanwhile.

- The card is not part of a conversation: every chat of the task shows it below the messages, also after "New conversation" or a switch of agent. `init` carries `app`, and later `{type:'app', key, app}` follows, at most four times a second. `app` is null or `{id, command, status, note, output, url, seconds}`; `status` as for checks. Nothing is saved: after a reload there is no card and nothing runs.
- `output` is the last 200 lines, at most 64 kB, without escape codes.
- `url` is the first address of this computer in a whole line of the output: `http` or `https`, then `localhost`, `127.0.0.1` or `[::1]` written out, with a port. Anything else gets no button.
- Removal and undo are refused while it runs (`inTheWay`). It marks its folder for other windows with a lock file of its own, which keeps no agent out. A merge goes on.
- Stop, the end of the command and closing VS Code end its whole process group. The extension does not run in an untrusted project, and VS Code reloads the window when trust is taken away.

## The board

`lib/board.js` draws the list, `lib/commands.js` does its commands.

- Groups, the first that fits: Needs you; Working; Done (marked by the user); Working, for a task with an open terminal; Ready for review (changed files or unread); Idle. Pinned tasks come first.
- `lib/task-notes.js` keeps `{title, pinned, done, repo}` per task folder in global state. Which tasks exist comes only from Git. `done` is cleared when the work chat starts again or a terminal is opened.
- A chat is **unread** when a turn ends, or the program ends with an error, while no page shows it, or when the user marks it. Showing it reads it.

## One view, and more agents (version 0.4.0)

What the owner asked for on 2026-12-23: one screen that holds the tasks and the prompt, with a way back out of a chat, and a way to connect more AI models. They allowed other agents than Claude and Codex. The rules about logins, billing and safety prompts did not change, and hold for every agent.

### One view

- There is one container, `agentBoard`, in the activity bar, with one view, the webview `agentBoard.chat`. The native list (`agentBoard.tasks`) is gone. The user can drag the view to the other side; VS Code remembers that.
- Without a chat the page is the home page: the tasks, and under them the box for a new one. A task opens its chat in the same place, and the arrow in the head goes back. Escape does not go back, because it stops the agent.
- `lib/board.js` keeps the rows and what `summary()` says about them. It has no VS Code view of its own. The badge, the progress line and the title belong to the webview view.
- The view's title bar has New Task (`+`). Its `...` menu has what is not about one task: group the list, next question, compare, side by side, plan usage, connect.

### Agents

`AGENTS` in `lib/agents.js` is the only list. Each entry:

| Field | Meaning |
|---|---|
| `label`, `tool` | What the user reads: the agent, and the program behind it |
| `kind` | `claude`, `codex` or `acp`: which session file talks to it |
| `prefixes`, `pathSetting`, `program` | Branch names, the setting with its path, and its usual name |
| `args` | For `acp`: the arguments that start it as a server |
| `isLocal` | The model runs on this computer, through Codex and Ollama |
| `canReview` | It can be held to reading only. Otherwise it is never asked for a review |
| `hasTerminal` | It can also run in a terminal tab |
| `asksFirst` | It has to be connected by the user before it can be picked |

- `claude` and `astra` are always there. The others are off until the user connects them on the Connect page, which is remembered in `agentBoard.connected` (global state).
- A task keeps its agent in the repo's config as before, so a task of an agent that is not connected any more is still shown, and can be opened.
- Whoever did the work, the review goes to `astra` for Claude's work and to `claude` for all others.

### Messages for it

Host to page:

| Message | When |
|---|---|
| `init.agents` | `[{id, label, isLocal?}]`: those that can be picked now, in this order |
| `{type:'connect', programs, open?}` | Something on the Connect page changed. With `open` the page also shows it, for when it was asked for from elsewhere |

A program: `{id, label, tool, state, detail, isOn, isFixed, signIn?: [{id, label}], install?: {text, command?}, models?: number}`.
`state` is `checking`, `ready`, `signedOut`, `signingIn`, `missing` or `failed`. `detail` is one or two sentences for the user. `isFixed` is true for Claude and Codex, which cannot be switched off.

Page to host, only accepted from the page in the side bar:

| Message | Meaning |
|---|---|
| `{type:'connect', name:'open'}` | The Connect page is shown: check every program |
| `{type:'connect', name:'close'}` | It is not shown any more |
| `{type:'connect', name, id, method?}` | `name` is `check`, `signIn` (`method` is one of the offered ones), `cancel`, `on`, `off`, `use` (check it and ask to turn it on, from the home page; answered with `used`) or `help` (opens the program's own page about installing it) |
| `{type:'newTask', agents: [id, ...], ...}` | One task for each of these agents, at most 4. It replaces `agent` |

### Rules for connecting

- **Agent Board never sees a login.** Signing in is done by the program itself, in the browser. Its output is not read, kept or shown. Only ways to sign in with an account are offered: never one that takes a key.
- **No API charges.** An agent other than Claude and Codex is started without every variable that looks like a key (`KEY_VARIABLE` in `lib/agents.js`). What it bills cannot be seen, so the user is told so and has to say yes before it is switched on.
- **Local means local.** A model that Ollama itself runs somewhere else is not offered, and nothing is sent unless Codex says that it uses Ollama.
- **It starts in the mode that asks.** If a program starts in another mode, it is put in its asking mode before anything is sent. If it has modes but none that is known to ask, nothing is sent. Modes of a program that skip every question are never offered. "Allow all" (`all`) is not one of them: the program hears `ask`, and the host answers `allow`. Such an `ask` event has `auto: true`: it never counts as open, so the page shows only its outcome.
- **Unknown requests are refused**, and an answer that would last longer than one conversation is not offered.

Local models, found by trying them with Codex and Ollama for real:

- Codex has to be started for the provider (`-c model_provider="ollama"`). Asking for it with the thread alone is accepted, but every message is then refused.
- Ollama gives a conversation about 4,000 tokens and Codex cannot ask for more. So a model gets a copy with `num_ctx` before its first turn (`makeRoom`). Only Codex sees the name of the copy.
- With the apps and plugins of the ChatGPT account Codex sends about 68,000 tokens before the user has said anything, without them about 4,000. `NOT_LOCAL` in `lib/agents.js` switches off everything that goes online.
- `approvalPolicy` is `untrusted`. With `on-request` a small model finds that it may not write and gives up, because it does not know that it can ask.

A program gets 60 seconds to be ready (`START_LIMIT`), and one that closes its stdout is ended.

## Switching agents, and teams (version 0.5.0)

The owner, 2026-12-23: "easier to switch between the models for example if your in a chat already make sure you can switch between whatever ai model you want", and "make sure it does have the capability to run models simoltanuisly to make them work with each other".

### Switching the agent of a chat

One menu under the message box lists the models of every agent that is turned on. A model of the same agent is an option, as before. A model of another agent hands the chat over:

- The program of the first agent ends before anything else happens, so there are never two in one folder. If it is at work, the user is asked first. A question that was open is closed without an answer.
- The new agent has a conversation of its own (`agent` is part of the key), which begins with everything said so far and a line `{ type: 'agent', agent, label, from, fromLabel, text }`. The page draws that line as a divider. Undo keeps working for the messages above it.
- Nothing is sent by switching. The next message of the user carries what the new agent has not seen, as text: who said what, which files were changed and which commands ran. It is marked as information, not instructions, and cut to what fits. The page shows only the message of the user, and the divider says what goes along with it.
- An agent that was in this chat before goes on in its own session and gets only what was said since.
- The mode goes back to `ask`, except that `plan` stays. The task's agent in Git's config is changed, so that every window shows the right one. A review can only go to an agent with `canReview`.
- The conversation that was left is not lost: it stays in the history of its agent. Going back replaces it if nothing was added to it.

### Teams

`lib/team.js` holds the steps: everyone does the task at the same time, each in a folder of their own; the lead puts the best of it together; the others check that; the lead fixes what they found. A team of the kind `check` has only the last two, for a chat that is already there: another agent reviews its work, and the findings go back by themselves.

- The user starts a team and sees before that how many messages it can take (`messagesFor`). It never sends more than that by itself.
- After a failure, a stop or a reload it waits for the user. A message that the user sends in between is just another message.
- It uses the same chats as everything else, so every permission question is asked as always. It never merges, commits or copies files itself.

`lib/team-chats.js` connects the steps with the chats:

- A conversation saves how the turn of its last message ended (`lastTurn`, read with `outcome()`). A member that is idle, has its message and has no outcome was interrupted: the team waits. If its conversation is another one than the step's message went to, Try Again sends the whole step, not "Go on".
- "Nothing found" is what the checker wrote last, and only if it wrote nothing else in that text.
- A step that has not left yet is dropped by End, a switch of its agent and a reload, and never waits in line. A waiting message of the user that does not go by itself pauses the team. Try Again sends the whole step if nothing has come back for it.
- A team sends only to an idle chat, never into the queue. A review gets a new conversation, without being shown; asked to go on, it goes on in the same one. A team never changes what the panel shows, except that a new team shows its lead first (all of them side by side if chats open as tabs).
- Teams are kept per workspace (`agentBoard.teams`); what has not the right shape is dropped. Pictures of a first message that has to be tried again after a reload are not sent again.
- A switched member goes on under its new agent and gets the step with Try Again. Removing a task's folder ends its team.
- `newTask` with `together` needs 2 to 4 different agents and a `lead` among them, and is refused while `openIn` is `terminal`. If not every folder can be made, those made form the team, provided the lead is one and there are two; otherwise they start as with Compare.
- While a team runs, a member that finishes its step does not lead to "has finished". Questions, failures and the end of the team do.

### Messages for both

Host to page: `init` gets `offers` (`{ [agent]: about }` for every agent that is turned on), `cameFrom` (the key of the chat that was handed over, whose draft the page moves here) and `team` (or null). `init.agents` also has `canReview`. An `about` event names its `agent`. `{ type: 'event', event: { type: 'team', team } }` replaces the team that a page shows.

A `team` is `{ id, kind, step, steps, status, reason, members }`. `status` is `running`, `paused`, `done` or `ended`; `reason` is one line for the user. A member is `{ key, agent, label, isLead, isReview, isOut, isActive, status }`, with the `status` of its chat (`idle`, `working`, `needs you`).

Page to host: `switchAgent` (`agent`, and `model` or null), `team` (`name`: `retry`, `skip`, `end` or `show`; `member`: a key, for `show`), `checkWith` (`agent`: starts a `check` team on this chat). The page without a chat sends `newTask` with `together: true` and the `lead` (one of `agents`) to start a team.

### On the page

- One model menu (`media/pickers.js`), in the box for a new task and in a chat: a heading for each agent of `init.agents`, its models from `offers` below (`Default model` while they are not known), and `Connect more AIs…` last (only in the side bar). Above 10 entries it has a search box. The button reads agent and model; the agent's name is never cut.
- The effort is a slider above the buttons of both boxes (`effortSlider` in `media/pickers.js`), with a stop for each of the model's `efforts`. It is hidden if there are fewer than two. It sends the choice when the user lets go, not while it moves. `ultracode` is never remembered as a default (`remember` in `lib/chat.js`). `max`, `ultra`, `ultracode` and the last stop of any model show all colors (`peak`); sparks fly only when the user gets there, and nothing moves with "reduce motion". Without a choice it shows `effortInUse` or `defaultEffort`, or `Default` if the program tells neither. A click on the name leaves it to the model again (`effort: null`). The home page keeps the picked model and effort in the page's state (`who.picked`), never the mode.
- After `switchAgent` the button reads `Switching…` and nothing can be sent. The next `init`, `dialogGone` or `toast` ends that, or 10 seconds.
- With `cameFrom`, the draft and pictures of that chat move to the new one, once, if it has none of its own.
- Home has `Use several AIs`: 2 to 4 check boxes, `Work together` (with a lead) or `Compare`, and the most messages it sends. With one agent it opens the Connect page. After the tasks are made one AI is chosen again.
- Saved prompts (`media/prompts.js`, `lib/prompts.js`): a row above the box of the home page and a menu in a chat's tools row. A click inserts at the cursor, with a blank line around it, and puts the cursor after the first `: .` of the text. It never sends. They are kept in `globalState`, for all projects: at most 30, a name of one line and 40 characters, a text of 4,000. Another window shows a change when its page is next drawn. Up to 240 px the chat hides the attach button to make room.
- The grey text (`media/suggest.js`) shows in an empty box what the agent suggested (`suggestion`), else what `freeSuggestion` makes of the last answer, else nothing. Text of three characters or more is completed from earlier messages and saved prompts. Tab writes it into the box and never sends; Escape puts it away. A list of commands or files that is open keeps the keys. The host saves the switch (`toggleSuggestions`), and `init.suggestions` is `false` when it is off.
- Fast is a button beside the model for one with `fast`. `options` has `fast` and `style` only once they were set.
- The team strip is `media/team.js`. `step` is a name and `steps` the list of them. A click on a member posts `team` with `name: 'show'` and `member`, its `key`.
- A task of the list may have `team`, a short string that begins its second line.
- A `user` event with `team: true` is marked `Sent by the team` (the host does not set it yet).


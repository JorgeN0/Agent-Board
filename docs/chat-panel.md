# Chat panel: how the parts fit together

The chat shows a conversation with one agent, in the side bar or in an editor tab. It starts the unmodified `claude` or `codex` program and talks to it over stdin and stdout.

```
claude  <->  lib/claude-session.js  \
                                      >  events  >  lib/conversation.js  >  lib/chat.js (host)  <->  media/chat.js (the page)
codex   <->  lib/codex-session.js   /
```

A conversation goes on whether or not a page shows it. The page in the side bar shows the chat the user picked last; hiding a page or picking another task stops nothing. A program that is idle and not shown for 10 minutes is ended, and the next message starts it again.

Only the two session files know how an agent's program talks. Everything else uses the events below. The rules in CLAUDE.md apply everywhere.

## Sessions

Both files export one function with the same shape. They do not import `vscode`, and use `startJsonProcess` from `lib/json-process.js`.

```js
startClaudeSession({ program, args, env, cwd, onEvent })
startCodexSession({ program, args, env, cwd, model, isReview, resume, onEvent })
// both return { send(text), answer(id, choice), stop(), dispose() }
```

- `send(text)`: sends a user message. Called before the program is ready, it waits. Called while the agent is busy, it is sent when the turn ends.
- `answer(id, choice)`: answers an `ask` event. `choice` is `allow`, `allowSession` or `deny`. An unknown or already answered id is ignored.
- `stop()`: interrupts the current turn. The session stays usable. Open questions are answered with `deny` first.
- `dispose(now)`: ends the program, without waiting for its turn if `now`. No events follow. Resolves when it is gone.

**Plan check.** Before the first message is sent, a session checks how the program is signed in. If it is not the user's plan, it sends nothing, emits `end` with a clear message and stops the program.

- Claude: the reply to `initialize` has `account`. It must have a `subscriptionType`, no `apiKeySource`, and `apiProvider` must be `firstParty` or missing.
- Codex: `account/read` must return an `account` with `type: "chatgpt"`.

Read only those fields. Never log, store or emit anything else from `account`.

**Unknown messages** are ignored, because both programs add new ones often. An unknown *request* gets an error reply, so the agent never waits for ever. Nothing is ever approved without the user.

## Events

Plain JSON. An event with the same `type` and `id` as an earlier one updates it: `delta` is added to the text so far, any other field replaces the old value.

| Event | Meaning |
|---|---|
| `{type:'session', id, model?}` | The conversation's id, for continuing it later |
| `{type:'busy', busy}` | Whether the agent is working |
| `{type:'user', text}` | A message from the user (added by the host) |
| `{type:'text', id, delta}` or `{type:'text', id, text}` | The agent's answer, in Markdown: a new piece, or the whole text |
| `{type:'thinking', id, delta}` or `{..., text}` | The agent's reasoning, in the same way |
| `{type:'tool', id, kind, title, detail?, notes?, status, output?, files?}` | Something the agent does. `kind`: `command`, `edit`, `read` or `other`. `status`: `running`, `done`, `failed` or `declined` |
| `{type:'output', id, delta}` | More output for the tool with this id |
| `{type:'plan', steps:[{text, status}]}` | The agent's to-do list, one per turn. `status`: `pending`, `active` or `done` |
| `{type:'ask', id, kind, title, detail?, notes?, reason?, files?, choices}` | A permission question. `choices` is a list of `{id, label}`, with `allow` first and `deny` last |
| `{type:'asked', id, choice}` | A question was answered, or withdrawn before that (`choice: 'none'`) |
| `{type:'usage', used, size?}` | Tokens in the conversation, and how many fit |
| `{type:'notice', level, text}` | A short message. `level`: `info`, `warning` or `error` |
| `{type:'turn', status, error?}` | A turn ended: `done`, `stopped` or `failed` |
| `{type:'end', error?}` | The program ended. The next message the user sends starts it again, in the same conversation |

- `files` is a list of `{path, diff}`. `path` is relative to the task folder when it is inside it. `diff` is a unified diff without file headers.
- `title` is one short line, such as `Run npm test` or `Edit src/app.js`. `detail` is the full command or input.
- `notes` are short facts the user must see before allowing something, such as `Outside the task folder`. The `detail` of an `ask` is never cut.
- Long `output` is cut to its last 20,000 characters.
- Every `ask` gets exactly one `asked`.

## The page

Host to page:

- `{type:'init', place, key, task:{name, branch, agent, agentLabel, isReview}, chat, events}`: draws everything again from the start. `place` is `sideBar` or `tab`, and `key` names the chat. Without `task` no chat is picked. The page keeps `chat` unchanged in `setState({chat, drafts})`: after a window reload VS Code hands it back to the host, which needs it to find the conversation
- `{type:'event', event}`: one new event
- `{type:'insert', key, text}`: puts text in the message box at the cursor
- `{type:'notSent', key, text}`: a message could not be sent, so the box gets it back

Page to host. All but `ready` also have the `key` of the chat they are about, so that a click never reaches another chat:

- `{type:'ready'}`
- `{type:'send', text}`, `{type:'stop'}`, `{type:'answer', id, choice}`
- `{type:'pickFile'}`: the host lets the user choose a file and replies with `insert`
- `{type:'openFile', path}`, `{type:'openLink', url}`
- `{type:'action', name}`: `reviewChanges`, `handOver`, `openInTerminal`, `openInTab`, `newChat`, `workChat` (from a review to the chat that does the work) or, without a chat, `newTask`

The page never uses `innerHTML`: everything an agent writes is untrusted text. It has a strict content security policy, loads nothing from the internet, and only `http:` and `https:` links can be opened.

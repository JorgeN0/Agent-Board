# Agent Board

A small VS Code extension for running two coding agents on the same Git project at the same time, without them overwriting each other. Each task gets its own folder and branch, with one agent working in it.

You talk to both agents in a chat inside VS Code. Behind it run the normal `claude` and `codex` programs, with your own sign-in. Agent Board never sees your logins and never pushes. It merges, removes or undoes something only when you press the button for it and confirm.

For personal use. It is not made or endorsed by Anthropic or OpenAI.

## What you need

- VS Code 1.151 or newer
- Git
- `claude` and `codex`, installed and already signed in

Only Linux has been tried.

## Install

Build the package, then install it:

```sh
npm run package
code --install-extension agent-board-0.3.0.vsix
```

`npm run package` downloads Microsoft's packaging tool the first time. You can also install the file from inside VS Code: Extensions view, `...` menu, **Install from VSIX...**

## Use

Open your project folder and click the Agent Board icon on the left. Your tasks are listed there. The chat opens on the right; you can drag it to another place, as with any VS Code panel.

### Start a task

Press **+**, write what should be done, choose **Claude**, **Astra** or **Both**, and press **Start**. "Astra" is Codex.

Each task gets a branch and a folder of its own. "Fix login" given to Claude in a project called `shop` becomes the branch `claude/fix-login` in the folder `shop-fix-login`, beside `shop`. With **Both**, each agent gets its own copy of the same task. Compare the results with **Compare Tasks** and keep the one you like.

### The task list

Tasks are grouped: **Needs you**, **Working**, **Ready for review**, **Idle** and **Done**. A blue dot means that an agent finished while you were looking elsewhere. A number on the Agent Board icon says how many questions wait for you.

Right-click a task for everything you can do with it:

| Action | What it does |
|---|---|
| **Open Agent** (or click the row), **Open in a Tab** | Shows the chat of that task. |
| **Review Changes** | Opens everything the task changed as diffs: committed, uncommitted and new files. |
| **Hand Over for Review** | Asks the other agent to review the work, read-only. |
| **Compare Tasks** | Shows the differences between two tasks. |
| **Finish Task** | Merges the task into the branch it started from, then offers to remove its folder and branch. |
| **Rename**, **Pin**, **Mark as Unread**, **Mark as Done** | Keep the list tidy. Renaming changes only the title you see. |
| **Stop** | Stops the agent. |

The status bar shows how much of both plans is used. Click it for details.

### The chat

- **Agents keep working** when you look at another task or hide the chat.
- **Questions**: before an agent does something that needs permission, you see exactly what it wants, with buttons to allow or deny it. "Allow for this conversation" lasts until its program ends, so it may ask again later.
- **Enter** sends, **Shift+Enter** makes a new line, **Esc** stops the agent. A message you send while it works waits above the box until it is done; you can change it, remove it or send it right away.
- Type **/** for commands and **@** for files. Paste or drop pictures into the box. To add code, select it in the editor and use **Add to Chat** from the right-click menu.
- **Model and mode** are below the box. Every new chat starts in the mode that asks:

| Mode | Claude | Astra |
|---|---|---|
| **Ask** | Asks before it changes files or runs commands | Your own Codex settings |
| **Plan** | Reads and makes a plan, changes nothing | The same |
| **Accept edits** | Edits files in the task without asking; most commands still ask | Not offered: it already edits inside the task's folder |
| **Auto** | Claude decides what is safe to do without asking | Codex's own reviewer decides |

- **Undo**: point at one of your messages and choose to change the files back to before it. A copy of the present files is saved first, so you can get them back. Commits stay. What Git ignores is not touched.
- **Send to the other agent** puts an answer into the other agent's message box. You decide whether to send it.
- The **...** menu has a new task, earlier conversations, continuing in a copy, export, and moving the conversation to a terminal.
- Closing or reloading VS Code stops the agents. The conversations are still there afterwards; send a message to continue.
- An agent that is idle and not shown for 10 minutes is ended to save memory. Your next message starts it again. Something it had left running, such as a development server, ends too.

Conversations and pictures are kept on your computer, in VS Code's own storage.

### Finish a task

**Finish Task** merges only when everything is committed, both in the task and in the main folder. If something is missing it says what, and can ask the agent to commit for you. If both sides changed the same lines, nothing is touched. It never pushes.

After that it offers to remove the task's folder and branch, and lists the files Git ignores, such as `.env`, because those are saved nowhere else. Git itself refuses to remove anything that is not merged.

### Good to know

- A new task starts from the last commit on the main folder's current branch. Files Git ignores, such as `.env` or `node_modules`, are not copied into it.
- Worktrees you made by hand are listed too. If the branch name does not say which agent it belongs to, you are asked once.
- Codex asks before it commits, because a task's Git data lives in the main folder. In a terminal both agents also ask once whether you trust the folder.
- A reviewer starts read-only, but it can still ask for permission to change something. Say no.
- Two VS Code windows on the same project cannot both have an agent in one task.
- Undo keeps the last 50 copies of each task, inside the project's Git data. You may see them as `refs/agent-board/...` in `git log --all`. They go away with the task. No copy is made while a task has more than 200 MB of new files. If Git converts line endings in your project, a file that mixes both kinds comes back with one kind, as after a commit.
- Terminal tabs are matched to tasks by name. If you rename one yourself, Agent Board loses track of it after a window reload.
- During a rebase a task disappears from the list, because it is not on a branch. It comes back when the rebase is finished.
- If several folders are open in one window, only the first is used.
- **Review Changes** opens at most 300 files, your edits first, because thousands of diffs can freeze VS Code. If you hit this, a generated folder is probably missing from `.gitignore`.
- Submodules are counted as changes but not shown as diffs. You cannot create tasks inside a submodule.

### If you use terminals: turn off terminal revival

When you quit VS Code completely and open it again, it restarts the terminals that were open, using their original arguments. For an agent in a terminal, that means the task description is sent a second time. Agents are told to stop and ask if that happens, but it is safer to switch it off in your VS Code settings:

```json
"terminal.integrated.persistentSessionReviveProcess": "never"
```

This applies to all terminals. Reloading a window is not affected: tabs stay connected.

## Settings

These can only be set for your computer, not by a project, so a project cannot change which program runs.

| Setting | Default |
|---|---|
| `agentBoard.openIn`: where agents open, `sideBar`, `tab` or `terminal` | `sideBar` |
| `agentBoard.claudePath` | `claude` |
| `agentBoard.codexPath` | `codex` |
| `agentBoard.astraModel` | `gpt-6.3-astra` |

If Agent Board says it could not find a program, put its full path here (`command -v claude` prints it).

## Billing

Claude starts without `ANTHROPIC_API_KEY` and the other environment variables that make Claude Code bill something other than your plan.

Before a chat sends your first message, it also asks the program how it is signed in. If that is not your Claude or ChatGPT plan, nothing is sent and the chat says why. It warns you when the program reports that you are using paid extra usage or credits.

The chat runs Claude Code in its `-p` mode. Late 2026 reports say this counts against the plan like normal use, but Anthropic has changed its rules for this mode before. Check your usage page now and then.

Terminals have no such check. Type `/status` in a Claude terminal to see which account it is using.

## Remove the extension

```sh
code --uninstall-extension local.agent-board
```

Your task folders and branches stay. Each task also keeps two lines in the project's `.git/config` (`agentBoardAgent` and `agentBoardBase`). They do nothing without the extension, and Git removes them when you delete the branch.

## Develop

Plain JavaScript, with no dependencies and no build step.

- `extension.js` puts everything together. `lib/board.js` is the task list, `lib/commands.js` what its commands do.
- `lib/git.js`, with `lib/checkpoints.js` (undo) and `lib/finish.js` (merge and remove), is all Git access. `lib/git-run.js` has the fixed list of allowed Git commands. Push is not on it, and nothing that forces.
- `lib/agents.js`: prompts, and the exact arguments for each agent.
- `lib/tabs.js`: starting, finding and placing terminal tabs.
- `lib/chat.js`, `lib/conversation.js`, `lib/claude-session.js`, `lib/codex-session.js` and `media/`: the chats. `docs/chat-panel.md` explains how they fit together.

Tests:

- `npm test`: quick tests on throwaway repos, with a stand-in for VS Code.
- `npm run test:vscode`: opens two real VS Code windows for about 15 seconds, with temporary profiles, throwaway repos and fake agents. Your own settings and logins are not used.

# Agent Board

A small VS Code extension for running two coding agents on the same Git project at the same time, without them overwriting each other. Each task gets its own folder and branch, with one agent working in it.

You talk to both agents in a chat inside VS Code. Behind it run the normal `claude` and `codex` programs, with your own sign-in. Agent Board never sees your logins, and it never pushes, merges or deletes your work.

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
code --install-extension agent-board-0.2.0.vsix
```

`npm run package` downloads Microsoft's packaging tool the first time. You can also install the file from inside VS Code: Extensions view, `...` menu, **Install from VSIX...**

## Use

Open your project folder and click the Agent Board icon on the left. Your tasks are listed there. The chat with the agent opens on the right; you can drag it to another place, as with any VS Code panel.

| Action | What it does |
|---|---|
| **New Task** (`+`) | Asks for a name, an agent and an optional description. Creates the branch and folder, then gives the agent your description. |
| **Open Agent** (click the row) | Shows the chat of that task, with the last conversation. |
| **Review Changes** | Opens everything the task changed as diffs: committed, uncommitted and new files. |
| **Hand Over for Review** | Opens the other agent on the same folder, read-only, and asks it to review the work. |
| **Refresh** | Reloads the list. File counts do not update by themselves while an agent works. |

A task called "Fix login" given to Claude in a project called `shop` becomes the branch `claude/fix-login` in the folder `shop-fix-login`, beside `shop`. "Astra" is Codex; its branches start with `astra/`.

### The chat

- **Agents keep working** when you look at another task or hide the chat. A number on the Agent Board icon says how many questions wait for you.
- **Questions**: before an agent does something that needs permission, you see exactly what it wants, with buttons to allow or deny it. "Allow for this conversation" lasts until its program ends, so it may ask again later.
- **Enter** sends, **Shift+Enter** makes a new line, **Esc** stops the agent. A message you send while it works waits until it is done.
- The buttons at the top show the changes, hand over for review, start a new conversation, move the conversation to a terminal, or open the chat in an editor tab. Use tabs to see two chats side by side. Closing such a tab stops nothing.
- Closing or reloading VS Code stops the agents. The conversation is still there afterwards; send a message to continue.
- An agent that is idle and not shown for 10 minutes is ended to save memory. Your next message starts it again. Something it had left running, such as a development server, ends too.
- Conversations are kept on your computer, in VS Code's own storage: the last one for each task and agent.

### Good to know

- A new task starts from the last commit on the main folder's current branch. Files Git ignores, such as `.env` or `node_modules`, are not copied into it.
- Worktrees you made by hand are listed too. If the branch name does not say which agent it belongs to, you are asked once.
- Both agents ask whether you trust a new folder the first time. Codex also asks before it commits, because a task's Git data lives in the main folder. Both are expected.
- A reviewer starts read-only, but it can still ask for permission to change something. Say no.
- For a second review, hand over again and choose **Review again**.
- Two VS Code windows on the same project cannot both have a chat agent in one task. Terminals are not checked across windows.
- Terminal tabs are matched to tasks by folder, so a task keeps its tab even if the agent switches branch. If you rename a tab yourself, Agent Board loses track of it after a window reload. Two worktrees you made by hand with the same folder name can also be mixed up after a reload.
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

## Finish or remove a task

Agent Board has no button for this on purpose. After you have merged what you want to keep, run this in the main folder:

```sh
git worktree remove ../shop-fix-login
git branch -d claude/fix-login
```

Git refuses if the folder has uncommitted or new files, or if the branch is not merged. It does **not** warn about files Git ignores, such as `.env`: those are deleted with the folder, so copy out any you need first.

## Remove the extension

```sh
code --uninstall-extension local.agent-board
```

Your task folders and branches stay. Each task also keeps two lines in the project's `.git/config` (`agentBoardAgent` and `agentBoardBase`). They do nothing without the extension, and Git removes them when you delete the branch.

## Develop

Plain JavaScript, with no dependencies and no build step.

- `lib/git.js`: all Git access. It has a fixed list of allowed Git commands; push, merge and delete are not on it.
- `lib/agents.js`: prompts, and the exact arguments for each agent.
- `lib/tabs.js`: starting, finding and placing terminal tabs.
- `lib/chat.js`: the chats in the side bar and in tabs. `lib/conversation.js` is one conversation, `lib/claude-session.js` and `lib/codex-session.js` talk to the programs, and `media/` is the page. `docs/chat-panel.md` explains how they fit together.
- `extension.js`: the task list and its commands.

- `npm test`: quick tests on throwaway repos, with a stand-in for VS Code.
- `npm run test:vscode`: opens two real VS Code windows for about 15 seconds, with temporary profiles, throwaway repos and fake agents. Your own settings and logins are not used.

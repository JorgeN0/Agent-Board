# Agent Board

A small VS Code extension for running two coding agents on the same Git project at the same time, without them overwriting each other. Each task gets its own folder and branch, with one agent working in it.

It opens the normal `claude` and `codex` programs in VS Code tabs. It never sees your logins, and it never pushes, merges or deletes your work.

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
code --install-extension agent-board-0.1.0.vsix
```

`npm run package` downloads Microsoft's packaging tool the first time. You can also install the file from inside VS Code: Extensions view, `...` menu, **Install from VSIX...**

## Use

Open your project folder and click the Agent Board icon in the sidebar.

| Action | What it does |
|---|---|
| **New Task** (`+`) | Asks for a name, an agent and an optional description. Creates the branch and folder, then opens the agent there. |
| **Open Agent** (click the row) | Shows the agent's tab. If it is closed, offers to continue the last conversation or start fresh. |
| **Review Changes** | Opens everything the task changed as diffs: committed, uncommitted and new files. |
| **Hand Over for Review** | Opens the other agent on the same folder, read-only, and asks it to review the work. |
| **Refresh** | Reloads the list. File counts do not update by themselves while an agent works. |

A task called "Fix login" given to Claude in a project called `shop` becomes the branch `claude/fix-login` in the folder `shop-fix-login`, beside `shop`. "Astra" is Codex; its branches start with `astra/`.

Good to know:

- A new task starts from the last commit on the main folder's current branch. Files Git ignores, such as `.env` or `node_modules`, are not copied into it.
- Worktrees you made by hand are listed too. If the branch name does not say which agent it belongs to, you are asked once.
- Both agents ask whether you trust a new folder the first time. Codex also asks before it commits, because a task's Git data lives in the main folder. Both are expected.
- A reviewer starts read-only, but it can still ask for permission to change something. Say no.
- For a second review, close the review tab and hand over again.
- Tabs are matched to tasks by folder, so a task keeps its tab even if the agent switches branch. If you rename a tab yourself, Agent Board loses track of it after a window reload. Two worktrees you made by hand with the same folder name can also be mixed up after a reload.
- During a rebase a task disappears from the list, because it is not on a branch. It comes back when the rebase is finished.
- If several folders are open in one window, only the first is used.
- **Review Changes** opens at most 300 files, your edits first, because thousands of diffs can freeze VS Code. If you hit this, a generated folder is probably missing from `.gitignore`.
- Submodules are counted as changes but not shown as diffs. You cannot create tasks inside a submodule.

### Turn off terminal revival

When you quit VS Code completely and open it again, it restarts the terminals that were open, using their original arguments. For an agent tab, that means the task description is sent a second time. Agents are told to stop and ask if that happens, but it is safer to switch it off in your VS Code settings:

```json
"terminal.integrated.persistentSessionReviveProcess": "never"
```

This applies to all terminals. Reloading a window is not affected: tabs stay connected.

## Settings

These can only be set for your computer, not by a project, so a project cannot change which program runs.

| Setting | Default |
|---|---|
| `agentBoard.claudePath` | `claude` |
| `agentBoard.codexPath` | `codex` |
| `agentBoard.astraModel` | `gpt-6.3-astra` |

If Agent Board says it could not find a program, put its full path here (`command -v claude` prints it).

## Billing

Claude tabs start without `ANTHROPIC_API_KEY` and the other environment variables that make Claude Code bill something other than your plan. Agent Board does not look inside Claude Code's own settings, so a key configured there would still be used. Type `/status` in a Claude tab to see which account it is using.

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
- `lib/tabs.js`: starting, finding and placing the agent tabs.
- `extension.js`: the task list and its commands.

- `npm test`: quick tests on throwaway repos, with a stand-in for VS Code.
- `npm run test:vscode`: opens a real VS Code window for a few seconds, with a temporary profile, a throwaway repo and fake agents. Your own settings and logins are not used.

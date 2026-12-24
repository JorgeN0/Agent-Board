# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Agent Board is a personal-use VS Code extension that runs Claude Code and Codex on the same Git project. Each task is a Git worktree (its own folder and branch) with one agent working in it.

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

- **Never handle logins.** Do not read, store or ask for tokens, keys or credential files, and do not use the Claude Agent SDK. Only start the unmodified `claude` and `codex` programs.
- **No API charges.** Claude is started without the variables in `BILLING_VARIABLES` (`lib/agents.js`), because they outrank the subscription login.
- **Never push.** The owner pushes. While developing, never merge or delete the owner's work either.
- **Merge, remove and undo only as the owner allowed on 2026-12-22**: always after a confirmation, never with force. A merge or removal needs everything committed and no agent at work. A removal also needs the branch to be merged, and names the ignored files that go with it. An undo first saves a copy of the present files.
- **Keep each agent's safety prompts on.** New chats start in the mode that asks. The user may pick Plan, Accept edits or Auto for one chat. Never offer or pass anything that skips all permissions (`bypassPermissions`, `dontAsk`, `never`, `danger-full-access`) or loosens the sandbox.
- **Text is never a command.** Programs get an argument list, never a shell string. Prompts start with a fixed word (`Task:`, `Review:`) so that a leading `-` is not read as an option.
- **Everything happens in the panel** (the owner, 2026-12-23: "i want everything done in the extension window"). Ask and tell through `lib/dialogs.js`, show things in the page. No quick picks, input boxes, message popups, editor tabs or terminals, unless the owner picks one on purpose.
- **Personal use only.** The package stays `private`, and its name and logo must not use "Claude Code" or "Anthropic".
- Do not install the extension or test on the owner's real projects. Use a throwaway repo.

## Architecture

`extension.js` puts the parts together: the list (`lib/board.js`), what its commands do (`lib/commands.js`), the user's own titles and pins (`lib/task-notes.js`), the chats (`lib/chat.js`, `chat-actions.js`, `chat-pages.js`), the questions and messages to the user (`lib/dialogs.js`) and the agents' terminal tabs (`lib/tabs.js`). Only these may import `vscode`, so that the rest can be tested alone.

`lib/git.js` is all Git access, with `lib/checkpoints.js` for undo and `lib/finish.js` for merge and removal. `lib/agents.js` has the prompts and the exact program arguments.

A chat has three layers, described in `docs/chat-panel.md`; read it before changing any of them. `lib/claude-session.js` and `lib/codex-session.js` each turn one program's protocol into the same events. `lib/conversation.js` keeps those events, saves them and starts or ends the program. `lib/chat.js` shows a conversation in any number of pages (`media/`). `media/transcript.js` runs both in the page and in the host.

- **A conversation is not its page.** Hiding a page, closing a tab or picking another task stops nothing. A program starts with the first message, not when a chat is shown.
- **Nothing is sent before the plan check** in the session files has passed. An unknown request from a program is refused, never allowed.
- **A question must show everything it allows.** Anything the user cannot see from the title and detail goes in `notes`.
- **A mode belongs to one chat.** It never becomes the default for new ones, unlike model and effort.
- **An answer only counts if it was offered.** `lib/dialogs.js` compares ids, never labels. What is dangerous never has the focus when a question appears.
- **What an agent writes is untrusted**, and so is what a page sends. The page never uses `innerHTML` and has a strict content security policy.

- **Git is the only storage of tasks.** They come from `git worktree list`. The agent and base branch are in the repo's local config, as `branch.<name>.agentBoardAgent` and `agentBoardBase`, so every window sees them and Git removes them with the branch.
- **Every Git command goes through `git()`** in `lib/git-run.js`, which refuses anything not in `ALLOWED` and runs at most four at a time. A new command needs an entry there, as narrow as possible.
- **One agent per folder** is checked in `mayStart` (`lib/chat.js`) and `agentAtWork` (`lib/board.js`), and across windows by `lib/folder-lock.js`. Undo, merge and removal reserve the folder there, so that no agent can start meanwhile.
- **What the user confirmed is what happens.** `merge` and `removeTask` check everything again and refuse if the commit or the ignored files are not the ones the user saw.
- **A checkpoint** is a commit on no branch, kept by a ref under `refs/agent-board/`. Making or restoring one never touches the agent's index, HEAD or an ignored file.
- **A task is identified by its folder, not its branch**, because an agent may switch branches while it works. Losing track of an agent could start a second agent in the same folder, which is the one thing this extension exists to prevent.
- **Rows can be out of date.** Commands read the task from Git again (`reload`) before acting on it.
- **Changes** are the work tree compared with `git merge-base <base> HEAD`, plus untracked files. The panel shows them through `lib/changes-view.js` and `lib/line-diff.js`, one file at a time. **Open in the editor** uses a read-only file system (`agent-board-original:`) that serves raw bytes, so files that are not UTF-8 compare correctly.

## Traps

- The Claude `stream-json` control messages (`initialize`, `can_use_tool`, `interrupt` and others) are not documented by Anthropic, and the Codex app-server is marked experimental. An update of either program can break a chat. `codex app-server generate-json-schema --out <dir>` writes the current Codex messages.
- Never send a real message to test something: it uses the owner's plan. The fakes in `test/fakes` react to words such as `run`, `edit`, `question`, `slow` and `crash`.
- VS Code throws a hidden page away. It says `ready` again when it is shown, and gets the whole conversation again.
- `git read-tree -m -u` and `git merge` overwrite ignored files without a word (seen in Git 2.56.1). `ignoredInTheWay` looks for them first.
- `git status` says nothing about files marked "assume unchanged" or "skip worktree", and `git worktree remove` deletes them. `unwatchedFile` refuses.
- Claude's `get_usage`, `set_model` and `set_permission_mode` requests were tried with Claude Code 2.1.357, without sending a message. The shape of an answer to `AskUserQuestion` was not: it comes from public documentation.
- `git diff` ignores `GIT_OPTIONAL_LOCKS=0` (seen in Git 2.56.1) and can lock an agent's index. `withIndexCopy` gives it a copy, which must keep the original's modification time or very recent edits are missed.
- After a window reload VS Code reconnects terminals but forgets their options, so tabs are found by name only.
- After a full restart VS Code starts saved terminals again with their original arguments, so an agent can receive its prompt twice. The task prompt tells it to stop and ask.
- In a submodule, Git reports its own data folder as the main worktree. `startingBranch` refuses this.
- `vscode.changes` loads every file at once; thousands use gigabytes of memory. Hence `MAX_DIFFS`.
- `test/stand-in.js` replaces `vscode` for each test. A new file that imports `vscode` must also be cleared from `require.cache` in its `start()`. It also answers the questions of `lib/dialogs.js` from `board.answers`, unless `realDialogs` is set.

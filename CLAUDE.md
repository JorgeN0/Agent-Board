# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Agent Board is a personal-use VS Code extension that runs Claude Code and Codex on the same Git project. Each task is a Git worktree (its own folder and branch) with one agent working in it.

## Commands

```sh
npm test                 # quick tests: throwaway repos and a stand-in for `vscode`
npm run test:vscode      # opens a real VS Code window for ~15 s, with a temporary profile and fake agents
npm run package          # builds agent-board-<version>.vsix (downloads vsce through npx)

node --test test/git.test.js                                         # one file
node --test --test-name-pattern="double click" test/extension.test.js  # one test
```

There is no build step, no linter and there are no dependencies. Run `npm run test:vscode` after any change to `extension.js`, `lib/tabs.js` or `package.json`: the stand-in accepts things real VS Code refuses. Tell the user before opening windows; ones that open and close by themselves look like crashes.

## Rules that must not be broken

These come from the owner's brief. Ask before changing anything that touches them.

- **Never handle logins.** Do not read, store or ask for tokens, keys or credential files, and do not use the Claude Agent SDK. Only start the unmodified `claude` and `codex` programs.
- **No API charges.** Claude is started without the variables in `BILLING_VARIABLES` (`lib/agents.js`), because they outrank the subscription login.
- **Never push, merge or delete work**, in the extension or while developing it. The owner pushes.
- **Keep each agent's safety prompts on.** No flags that skip permissions or loosen the sandbox.
- **Text is never a command.** Programs get an argument list, never a shell string. Prompts start with a fixed word (`Task:`, `Review:`) so that a leading `-` is not read as an option.
- **Personal use only.** The package stays `private`, and its name and logo must not use "Claude Code" or "Anthropic".
- Do not install the extension or test on the owner's real projects. Use a throwaway repo.

## Architecture

`extension.js` (the list and the commands) uses `lib/tabs.js` (the agents' terminal tabs), `lib/git.js` (all Git access) and `lib/agents.js` (prompts and exact program arguments). `lib/git.js` and `lib/agents.js` must never import `vscode`, so they can be tested alone.

- **Git is the only storage.** Tasks come from `git worktree list`. The agent and base branch are in the repo's local config, as `branch.<name>.agentBoardAgent` and `agentBoardBase`, so every window sees them and Git removes them with the branch.
- **Every Git command goes through `git()`**, which refuses anything not in `ALLOWED` and runs at most four at a time. A new command needs an entry there, as narrow as possible.
- **A task is identified by its folder, not its branch**, because an agent may switch branches while it works. Losing track of a tab could start a second agent in the same folder, which is the one thing this extension exists to prevent.
- **Rows can be out of date.** Commands read the task from Git again (`reload`) before acting on it.
- **Changes** are the work tree compared with `git merge-base <base> HEAD`, plus untracked files. The left side of each diff comes from a read-only file system (`agent-board-original:`) that serves raw bytes, so files that are not UTF-8 compare correctly.

## Traps

- `git diff` ignores `GIT_OPTIONAL_LOCKS=0` (seen in Git 2.56.1) and can lock an agent's index. `withIndexCopy` gives it a copy, which must keep the original's modification time or very recent edits are missed.
- After a window reload VS Code reconnects terminals but forgets their options, so tabs are found by name only.
- After a full restart VS Code starts saved terminals again with their original arguments, so an agent can receive its prompt twice. The task prompt tells it to stop and ask.
- In a submodule, Git reports its own data folder as the main worktree. `startingBranch` refuses this.
- `vscode.changes` loads every file at once; thousands use gigabytes of memory. Hence `MAX_DIFFS`.
- `test/extension.test.js` replaces `vscode` for each test. A new file that imports `vscode` must also be cleared from `require.cache` in `start()`.

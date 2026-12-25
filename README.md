# Agent Board

A small VS Code extension for running several coding agents on the same Git project at the same time, without them overwriting each other. Each task gets its own folder and branch, with one agent working in it.

You talk to the agents in a chat inside VS Code. Behind it run their normal programs, such as `claude` and `codex`, with your own sign-in. Agent Board never sees your logins and never pushes. It merges, removes or undoes something only when you press the button for it and confirm.

Free for everyone under the [MIT license](LICENSE): use it however you want, and keep the copyright and license notice. A link back to this repository is appreciated.

You use your own accounts and plans, under the terms of their makers. Agent Board is not made or endorsed by Anthropic, OpenAI, Google, xAI or any other maker of these programs.

## What you need

- VS Code 1.151 or newer
- Git
- At least one agent's program, such as `claude` or `codex`. You can sign in from Agent Board.

Only Linux has been tried.

## Install

Download the `.vsix` file from the [latest release](https://github.com/JorgeN0/Agent-Board/releases/latest). In VS Code open the Extensions view, click `...` and choose **Install from VSIX...**

Or build the package yourself, then install it:

```sh
npm run package
code --install-extension agent-board-0.10.0.vsix
```

`npm run package` downloads Microsoft's packaging tool the first time. You can also install the file from inside VS Code: Extensions view, `...` menu, **Install from VSIX...**

## Use

Open your project folder and click the Agent Board icon on the left. Everything happens in that one panel: your tasks are at the top, with a box to write a new one at the bottom. Click a task to open its chat, and the arrow at the top left to go back. The agent keeps working meanwhile. The changes and every question Agent Board asks appear there too. Nothing opens in an editor tab or a terminal unless you choose that.

If you would rather have the panel on the right, drag its icon to the bar on that side.

### Start a task

Write what should be done and press Enter. The button in the box, such as **Claude**, shows which AI gets it. Click it to choose another AI or model.

Each task gets a branch and a folder of its own. "Fix login" given to Claude in a project called `shop` becomes the branch `claude/fix-login` in the folder `shop-fix-login`, beside `shop`.

**Start in the background** (the button under the box, or Alt+Enter) starts the task and leaves you on this page, ready for the next one.

A new task starts from the branch your main folder is on. **From main** above the box picks another one, for this task only. To finish such a task, the main folder has to be on that branch. The branches of other tasks are not offered.

### Saved prompts

Above the box are buttons for things you ask often: **Write tests**, **Explain this code**, **Find bugs** and **Tidy up**. In a chat the same are behind the bookmark button under the message box. A click writes the text into the box, where you can finish it. Nothing is sent until you send it.

To add your own, write the text in the box, click **+** (or the bookmark) and choose **Save as a button…**. **Remove a button…** there takes one away, also one of the first four. There are at most 30, and they are the same in all your projects.

### Switch to another AI in a chat

The same button is in every chat, with every model you have connected. If you pick one of another AI, that AI takes over the chat:

- The first one stops, and you are asked before that if it is still working. Two AIs never work in one folder at the same time.
- Nothing is sent when you switch. Your next message takes along what was said so far, shortened if it is very long. So you can plan with one AI and build with another.
- If you go back, the first AI still knows its own part and gets only what it missed.
- The chat goes back to the mode that asks, unless it was in Plan.

The new AI's maker gets that conversation. This also counts for a chat that ran on a local model before.

### Use several AIs at once

**Use several AIs** above the box gives one task to two, three or four of them. Each works in a folder of its own, all at the same time.

Tick the ones you want, and choose a model for each if you do not want its default. An AI whose program is on your computer but that is still off has a **Turn on** button there. **Connect another AI...** shows the rest.

There are two ways:

- **Compare**: each does it alone. Look at the results with **Compare with...** and keep the one you like.
- **Work together**: they are a team, and one of them leads.
  1. Everyone does the task.
  2. The lead gets what the others wrote and changed, and puts the best of it together in its own folder.
  3. The others check the result.
  4. The lead fixes what they found. If they found nothing, this step is left out.

The result is in the lead's task. The other tasks stay in the list until you remove them. A team uses your plans more than one agent does: at most 5 messages for two AIs, 7 for three and 9 for four. You see the number before you start. A bar at the top of the chat shows the step and who is at work. If one of them fails or you stop it, the team waits until you choose **Try Again**, **Go On Without It** or **End**. After **End** nothing more is sent, but an AI that is in the middle of something finishes it, unless you stop it in its chat. It also waits after you reload VS Code.

To have work checked that is already there, choose **Have Another AI Check This...** in the **...** menu of its chat. Claude or Codex reads the changes, and what it finds goes back to the first AI, which fixes it. That takes at most 2 messages.

### Connect AI models

**Connect more AIs...** at the end of the model menu shows which AI programs are on your computer and whether they are signed in. It is in the **...** menu above your tasks too.

| Name | Program | What it uses |
|---|---|---|
| **Claude** | Claude Code | Your Claude plan |
| **Codex** | Codex CLI, `codex` | Your ChatGPT plan |
| **Gemini** | Antigravity, `agy` | Your Google account. Google ended personal sign-in for the older Gemini CLI on 18 June 2026. |
| **Grok** | Grok Build, `grok` | Your Grok account. Not tried yet. |
| **Local** | Ollama, through Codex | Models on this computer. Free. |

GitHub Copilot, Cursor, Qwen, Kimi and Mistral Vibe appear too if their programs are installed. They have not been tried yet.

- **Sign in** starts the program's own sign-in, in your browser. Agent Board does not see your password or keys.
- Claude and Codex are always on. The others stay off until you turn them on, and you can turn them off again. An agent that you turn off finishes what it is doing first.
- Agent Board can check that Claude, Codex and Gemini use a plan. For the others it cannot see what they charge, so look at your account there first. Environment variables that look like keys are not passed on to any agent but Claude and Codex.
- Every agent sends your code to its maker, except Local.
- Agents other than Claude and Codex have no terminal, cannot continue in a copy of a chat, and cannot review, because nothing holds them to reading only. In a team they check the result from a folder of their own.

**Local** needs [Ollama](https://ollama.com/download) and a model that can use tools, for example `ollama pull qwen3.5`. Ollama gives a model too little room for this work, so Agent Board adds a copy with more room of each model you use. The copies start with `agent-board/`, take almost no space, and go away when you turn Local off. It asks before every command, also one that only reads. The parts of Codex that go online, such as your ChatGPT apps, plugins and web search, are switched off.

Expect weaker work than from the others, and answers that take a minute or more on a laptop. In a small test `qwen3.5:9b` found and fixed a bug in two minutes, and the older `qwen2.5:7b` looked at the same file and said that it was fine.

### Your tasks

Tasks are grouped: **Needs you**, **Working**, **Ready for review**, **Idle** and **Done**. A blue dot means that an agent finished while you were looking elsewhere. A number on the Agent Board icon says how many questions wait for you.

Every AI has its own color and two letters, such as `Cl` for Claude and `Cx` for Codex. They are the same everywhere. Under the name of a task you see what its agent does right now, such as the command it runs, with the model and how hard it thinks. An agent whose last answer ended with a question says `Asked:` and the question, until you send your next message.

The magnifier above the list searches your tasks: it keeps those whose name, branch, agent or current line has every word you type. Escape shows all again.

The **...** menu above the list has **Clean up finished tasks…**. It lists the tasks that can be removed now: merged, everything committed, nobody at work there. Tick the ones you want gone. It then names every folder, branch and ignored file, and asks once more.

While you are in a chat, a strip at the top shows the other tasks that need you, are being worked on, or have just finished. Click one to go there.

Click a task to open its chat. Its **...** menu has everything else:

| Action | What it does |
|---|---|
| **Changes** | Shows everything the task changed, file by file, or only what is not committed. Tick **Reviewed** on the files you have read, and press **Commit...** to commit. See [Look at the changes and commit](#look-at-the-changes-and-commit). |
| **Hand over for review** | Asks the other agent to review the work, read-only. |
| **Run checks** | Runs your own command, such as your tests, in the task's folder. See [Checks](#checks-and-setup-of-new-tasks). |
| **Run app** | Starts your app in the task's folder, so that you can try the work. See [Run app](#run-app). |
| **Compare with...** | Shows the differences between two tasks. |
| **Finish task...** | Merges the task into the branch it started from, then offers to remove its folder and branch. |
| **Rename...**, **Pin**, **Mark as unread**, **Mark as done** | Keep the list tidy. Renaming changes only the title you see. |
| **Stop** | Stops the agent. |
| **Open a terminal here**, **Open the folder in a new window** | The only two that lead outside the panel. |

### Activity

The graph above your tasks shows how much each AI did, with a glowing line for each. While an AI works, a light runs along its line and the dot at the end sends out rings.

- **1h**, **24h** and **7d** choose the time. Point at the graph, or use the arrow keys on it, to see the numbers.
- The numbers below count **steps**: one step is one tool the agent used or one answer it wrote. They say how busy an AI was, not how much of your plan it used. Click one to see only that line.
- Click **Activity** to fold the graph away.

It starts empty and fills from the moment you have this version. Only the numbers are kept, on this computer, for each project by itself: a day by the minute and a week by the hour.

### Effort and plan usage

The **Effort** bar in the message box sets how hard the AI thinks. It has a stop for each level of the chosen model, warms up as you go higher and shows all colors at the top. It is not there for a model without levels. More effort takes longer and uses more of your plan. `Default` means that the model decides; click the name of the level to go back to that. Claude Code takes a new level at once; going back to `Default` it takes with your next message, for which it starts again by itself. **Ultracode**, on models that have it, is the highest level: Claude then also sends out helpers of its own, which uses much more of your plan. So picked in a chat, it stays with that chat. The box for a new task keeps the model and effort you picked there until you change them.

The bottom of the panel shows on one line how much of your Claude, ChatGPT and Gemini plans is used. For each it is the period that is closest to its limit: `5h` is the current 5 hours and `7d` the week. Click the line to see every period. The status bar shows them too. Gemini is there once you have turned it on. The numbers come from the programs themselves. They are read again when you open the panel, after each answer and every few minutes, because you may also use your plans elsewhere. That sends no message and uses nothing of the plan. A dash means that nothing recent is known. The other programs do not say.

While the panel is hidden, VS Code shows a short message when an agent finishes or needs an answer. You can switch off the first kind with `agentBoard.notifyWhenDone`.

### The chat

- **Agents keep working** when you look at another task or hide the chat.
- **Helpers**: Claude and Codex can send out helpers, and Claude can run commands, that go on after the answer. A card above the message box lists them and what each is doing. While one is at work, the task is not free: it cannot be merged, removed, undone, checked or given to another AI. **Stop** ends them too.
- **Suggestions**: after an answer the empty box may show what you could say next, in grey. **Tab** takes it, and you still press Enter to send it. While you type, the grey text completes one of your earlier messages or saved prompts. **Arrow up** in an empty box brings back what you sent before. Claude writes its own suggestions, which uses a little of your plan; for the other AIs simple rules on your computer make them, for free. Switch it off in the chat's **...** menu, or with `agentBoard.suggestions`.
- **Fast**: Codex models that have a fast speed get a **Fast** button. It uses more of your plan. Claude's fast speed is not offered, because it costs money beyond the plan.
- **Goals**: Claude and Codex can work towards a goal that you set, going on by themselves until it is reached. That uses your plan the whole time; **Stop** ends it.
- **Answer styles** (Claude), **Connected tools** (what Claude or Codex can use besides its own tools) and **Codex's own review** are in the chat's menu.
- A command that can cost money beyond your plan, such as `/fast` or `/ultrareview`, is asked about first.
- **Questions**: before an agent does something that needs permission, you see exactly what it wants, with buttons to allow or deny it. "Allow for this conversation" lasts until its program ends, so it may ask again later.
- **Enter** sends, **Shift+Enter** makes a new line, **Esc** stops the agent. A message you send while it works waits above the box until it is done; you can change it, remove it or send it right away.
- **Send later...** (the clock beside Send, or the **...** menu) sends the message in an hour, tomorrow at 9:00, at a time you type, or when a nearly full plan limit resets. At most 7 days ahead. It waits above the box. If VS Code was closed or the computer asleep at that time, it is not sent: it says so and waits for you. After you restart VS Code, open the Agent Board once so that it can send. If you hand the chat to another AI, it also waits for you.
- Type **/** for commands and **@** for files. To send a screenshot, press **Ctrl+V** (on a Mac, Cmd+V), drop the file on the panel, or use the paperclip. If VS Code opens a dropped file instead, hold Shift while you drop it. A picture that is too large is made smaller, and a click on its small copy shows it large. To add code, select it in the editor and use **Add to Chat** from the right-click menu.
- **Mode and model** are below the box. Every new chat starts in the mode that asks:

| Mode | Claude | Codex |
|---|---|---|
| **Ask** | Asks before it changes files or runs commands | Your own Codex settings |
| **Plan** | Reads and makes a plan, changes nothing | The same |
| **Accept edits** | Edits files in the task without asking; most commands still ask | Not offered: it already edits inside the task's folder |
| **Auto** | Claude decides what is safe to do without asking | Codex's own reviewer decides |
| **Allow all** | Does everything without asking you | The same |

**Allow all** is for work you trust an AI with completely. It can then run any command, change or delete files outside the task too, and use the internet. You confirm it first. It counts for that one chat, ends when you pick another mode or close VS Code, and never becomes the default. The AI's questions and plans still come to you, and everything that was allowed is listed in the chat. The message box has a red border as long as it is on.

Gemini and the others have the modes that their own programs offer. If one changes by itself to a mode that asks you less, Agent Board changes it back, and ends the chat if that does not work.

- **Context**: an AI can only keep so much of one conversation in mind. The bar under the message box shows how much room is left; click it to see what fills it. **Compact** has the AI sum up the conversation to make room. That counts as a message to it, and small details can get lost, but you still see the whole conversation. The AIs also do this by themselves when it is full, and the chat shows where it happened. Not every AI reports how much room it has.
- **What an answer changed**: when an answer changed files, a card under it says how many and how many lines, such as **3 files changed +42 −7**. Open a file to see its lines, added ones green and removed ones red, with line numbers. Small changes are open already. **All changes of this task** shows everything since the task began, and **Undo** changes the files back to before that answer. The card counts everything that changed in the folder while the AI was at work, also what you edited yourself meanwhile. A review gets no card.
- **A note on a line**: in those lines, and in the **Changes** view of a task, click a line to write a note under it (by keyboard: Tab to the lines, arrows, then Enter). **Send to Claude** (or whichever AI works on the task) sends it at once, or after what the AI is doing. **Add to my message** puts it into the message box, so that you can collect several and send them together. The AI gets the file, the line number and the line along with your words.
- **Undo**: point at one of your messages and choose to change the files back to before it. A copy of the present files is saved first, so you can get them back. Commits stay. What Git ignores is not touched.
- **Send to the other agent** puts an answer into the message box of the agent that works on or reviews the same task. You decide whether to send it.
- The **...** menu has a new task, a check by another AI, earlier conversations, continuing in a copy, and saving the chat as a file. Under **Elsewhere** it can show chats side by side in the editor, or move the conversation to a terminal.
- Closing or reloading VS Code stops the agents. The conversations are still there afterwards; send a message to continue.
- An agent that is idle and not shown for 10 minutes is ended to save memory. Your next message starts it again. Something it had left running, such as a development server, ends too.

Conversations and pictures are kept on your computer, in VS Code's own storage.

### Two tasks that change the same files

A task whose files are changed in another task too says so in the list, such as `also in "dark-mode"`. Point at it to see which files. **Finish task...** says it again before the merge: the second of the two merges may then need more care. It is only a remark, and tasks of one team, or made together to compare, are left out. It only compares file names, so it cannot see that changes in two different files do not fit together.

### Checks, and setup of new tasks

You can give each project your own commands, in the **...** menu above your tasks. Two are for testing and setup, and one is for [running your app](#run-app):

- **Checks...**: what shows that the work is fine, such as `npm test`. **Run checks** in the menu of a task or of its chat runs it in the task's folder. It asks for the command the first time. A card in the chat shows whether it passed, how long it took and its output. A failed one has **Give this to Claude** (or whoever works there), which puts the end of the output into the message box for you to send.
- **Setup of new tasks...**: what a new folder needs before work can start, such as `npm ci`. It runs in each new task before the AI gets your message. If it fails or you stop it, you choose **Start Anyway** or **Do Not Start**; your message is not lost.

Good to know:

- **These commands run on your computer with your rights, and they run what an AI wrote in the task's folder**, such as its tests. Run them when you would run that code yourself. The safety prompts of the agents do not apply to them.
- Only what you typed is run. A suggestion from your project's files is just what the box starts with.
- One command per line; they run in order and stop at the first that fails. There is no shell, so `&&`, `|`, `>` and `$VARIABLES` do not work: put such things in a script.
- Environment variables that look like keys are not passed on. A command ends after 30 minutes, when you press **Stop** and when VS Code closes, with everything it started.
- While one runs, no agent can work in that folder, and the task cannot be merged, removed or undone.
- **Finish task...** says whether the checks passed and whether anything changed since, and offers **Run Checks First**. It does not stop you from merging.
- Only Linux has been tried. On Windows, commands such as `npm` are not found this way.

### Run app

**Run app** in the menu of a task or of its chat starts your app in the task's folder, such as `npm run dev`. It asks for the command the first time; **Run app: the command...** above your tasks changes it. A card in the chat shows what the app prints, with **Stop**, and **Run again** after it ended.

- When the app prints an address on this computer, such as `http://localhost:5173/`, **Open page** opens it in your browser. Nothing opens by itself.
- The AI can go on working while the app runs. To remove the task or undo its changes, stop the app first.
- It runs on your computer with your rights, and it runs what an AI wrote. It is typed by you, runs without a shell and without variables that look like keys, like the checks.
- At most 4 apps run at once, one for each task. All of them stop when you close VS Code, and none starts again by itself.
- A program that puts itself in the background may not be stopped with the rest.

### Look at the changes and commit

**All changes** compares the task with where it started, **Not committed** with its last commit. Test files come last. **Reviewed** folds a file away and counts it; the tick goes away when the file changes again. It is only a note for you: Git does not know about it.

**Commit...** asks for a message and commits all that is not committed, on the task's own branch. It warns about new files that look private, such as `.env`. If anything changed since you looked, or an agent is at work, nothing is committed. Your project's Git hooks run, and your commit signing applies. Agent Board never uploads anything.

### Finish a task

**Finish task...** merges only when everything is committed, both in the task and in the main folder. If something is missing it says what, and can ask the agent to commit for you. If both sides changed the same lines, nothing is touched. It never pushes.

After that it offers to remove the task's folder and branch, and lists the files Git ignores, such as `.env`, because those are saved nowhere else. Git itself refuses to remove anything that is not merged.

### Good to know

- A new task starts from the last commit on the main folder's current branch. Files Git ignores, such as `.env` or `node_modules`, are not copied into it.
- Worktrees you made by hand are listed too. If the branch name does not say which agent it belongs to, you are asked once.
- Codex asks before it commits, because a task's Git data lives in the main folder. In a terminal both agents also ask once whether you trust the folder.
- A reviewer starts read-only, but it can still ask for permission to change something. Say no.
- Two VS Code windows on the same project cannot both have an agent in one task.
- Undo keeps the last 50 copies of each task (one before each message and one after each answer, where the files changed). A card of an older answer then cannot show its lines any more. They are kept inside the project's Git data. You may see them as `refs/agent-board/...` in `git log --all`. They go away with the task. No copy is made while a task has more than 200 MB of new files. If Git converts line endings in your project, a file that mixes both kinds comes back with one kind, as after a commit.
- Terminal tabs are matched to tasks by name. If you rename one yourself, Agent Board loses track of it after a window reload.
- During a rebase a task disappears from the list, because it is not on a branch. It comes back when the rebase is finished.
- If several folders are open in one window, only the first is used.
- **Changes** lists at most 1,000 files, edits to existing files first. If you hit this, a generated folder is probably missing from `.gitignore`. Its button **Open in the editor** shows the same in VS Code's own diff editor, at most 300 files.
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
| `agentBoard.openIn`: where agents open: `sideBar` (the panel), `tab` or `terminal` | `sideBar` |
| `agentBoard.claudePath` | `claude` |
| `agentBoard.codexPath` | `codex` |
| `agentBoard.codexModel`: the model Codex uses. If empty, Codex picks its own default | empty |
| `agentBoard.programs`: where the other agents' programs are, such as `{ "gemini": "/home/you/bin/agy" }` | empty |
| `agentBoard.suggestions`: suggest your next message | on |
| `agentBoard.groupTasks`: sort the tasks into groups | on |
| `agentBoard.notifyWhenDone`: say so when an agent finishes | on |

Keys: `Alt+Shift+N` new task, `Alt+Shift+Q` next question, `Alt+Shift+K` add the selected code to the chat. While the panel has the focus, `Alt+Shift+J` opens the next task and `Alt+Shift+U` the one before.

If Agent Board says it could not find a program, put its full path here (`command -v claude` prints it).

## Billing

This is about Claude and Codex. For the others, see [Connect AI models](#connect-ai-models).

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
- `lib/git.js`, with `lib/checkpoints.js` (undo), `lib/finish.js` (merge and remove) and `lib/commit.js` (commit), is all Git access. `lib/git-run.js` has the fixed list of allowed Git commands. Push is not on it, and nothing that forces.
- `lib/agents.js`: prompts, and the exact arguments for each agent.
- `lib/tabs.js`: starting, finding and placing terminal tabs.
- `lib/connect.js`: which agents are installed, signed in and turned on. `lib/ollama.js`: the local models.
- `lib/dialogs.js`: every question and message to you, shown in the panel. `lib/changes-view.js`: the changes.
- `lib/chat.js`, `lib/conversation.js`, `lib/claude-session.js`, `lib/codex-session.js`, `lib/acp-session.js` (Gemini, Grok and others) and `media/`: the chats. `docs/chat-panel.md` explains how they fit together.
- `lib/prompts.js`: the saved prompts.
- `lib/handover.js`: what the next AI is told when you switch. `lib/team.js`: the steps of a team, connected to the chats by `lib/team-chats.js`. `lib/changes-text.js`: the changes of a task as text for another AI.

Tests:

- `npm test`: quick tests on throwaway repos, with a stand-in for VS Code.
- `npm run test:vscode`: runs two real VS Codes for about 15 seconds, with temporary profiles, throwaway repos and fake agents. On Linux you see no windows, unless you set `SHOW=1`. Your own settings and logins are not used.

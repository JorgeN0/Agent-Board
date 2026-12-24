'use strict';

// What only the list knows about a task: its own title, whether it is pinned and whether it is
// done. Which tasks exist is for Git alone to say. Nothing here imports `vscode`.

const fs = require('node:fs');

const KEY = 'agentBoard.taskNotes';

/** `memory` is VS Code's global state: `get(key)` and `update(key, value)`. */
function openNotes(memory) {
  const all = () => ({ ...memory.get(KEY) });

  return {
    get: (folder) => memory.get(KEY)?.[folder] || {},
    /** Changes some notes of one task. `repo` is the main folder of its project. */
    set(folder, repo, patch) {
      const notes = all();
      const note = { ...notes[folder], ...patch, repo };
      if (note.title || note.pinned || note.done) notes[folder] = note;
      else delete notes[folder];
      return memory.update(KEY, notes);
    },
    /**
     * Forgets the tasks of this one project that are gone. `folders` are the ones Git just listed.
     * A folder that still exists is kept: during a rebase Git does not list it as a task.
     */
    prune(repo, folders) {
      const notes = all();
      const gone = Object.keys(notes)
        .filter((folder) => notes[folder].repo === repo && !folders.includes(folder) && !fs.existsSync(folder));
      if (!gone.length) return;
      for (const folder of gone) delete notes[folder];
      return memory.update(KEY, notes);
    },
  };
}

module.exports = { openNotes };

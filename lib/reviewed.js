'use strict';

// Which changed files the user has ticked as reviewed. A mark belongs to the exact content that was
// shown (a hash of both sides), so it is gone when the file changes. It never affects Git. Nothing
// here imports `vscode`.

const fs = require('node:fs');
const { hashOf } = require('./changes-view');

const KEY = 'agentBoard.reviewed';
const MAX_MARKS = 500; // Of one task.

/** `memory` is VS Code's workspace state: `get(key)` and `update(key, value)`. */
function openReviewed(memory) {
  const marksOf = (folder) => memory.get(KEY)?.[folder] || [];
  const has = (folder, name, hash) => marksOf(folder).some(([file, seen]) => file === name && seen === hash);

  function keep(folder, marks) {
    const all = { ...memory.get(KEY), [folder]: marks.slice(-MAX_MARKS) };
    // Also tasks that were removed by hand.
    for (const each of Object.keys(all)) if (!all[each].length || !fs.existsSync(each)) delete all[each];
    return memory.update(KEY, all);
  }

  /**
   * Gives the view of one task its marks: sets `reviewed` on its files and on those of `view.head`
   * (the files not committed), and adds `seen` and `review`.
   */
  async function track(view, folder) {
    const lists = [view, view.head];
    const marked = new Set(marksOf(folder).map(([name]) => name));
    for (const list of lists) {
      list.hashes = new Map(); // path -> of what the page was shown
      for (const file of list.files.filter((one) => marked.has(one.path) && !one.note)) {
        const hash = await hashOf(list, file.path).catch(() => undefined);
        file.reviewed = Boolean(hash) && has(folder, file.path, hash);
      }
    }
    /** The page was shown this content. Says whether it is marked. */
    view.seen = (name, isHead, hash) => {
      const list = lists[Number(isHead)];
      list.hashes.set(name, hash);
      const file = list.files.find((one) => one.path === name);
      file.reviewed = has(folder, name, hash);
      return file.reviewed;
    };
    /** Ticks or unticks a file the page was shown. Resolves with what the other list shows now. */
    view.review = async (name, isHead, on) => {
      const list = lists[Number(isHead)];
      const hash = list.hashes.get(name);
      if (!hash) return undefined; // Never shown, so it cannot have been reviewed.
      const rest = marksOf(folder).filter(([file, seen]) => file !== name || seen !== hash);
      await keep(folder, on ? [...rest, [name, hash]] : rest);
      list.files.find((one) => one.path === name).reviewed = on;
      const other = lists[Number(!isHead)];
      const file = other.files.find((one) => one.path === name && !one.note);
      if (!file) return undefined;
      const same = await hashOf(other, name).catch(() => undefined);
      file.reviewed = Boolean(same) && has(folder, name, same);
      return file.reviewed;
    };
  }

  return { track, forget: (folder) => keep(folder, []) };
}

module.exports = { openReviewed };

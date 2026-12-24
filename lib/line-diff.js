'use strict';

// Compares two texts line by line (the algorithm of Myers) and writes the result as a unified diff.

const MAX_EDITS = 1500; // Beyond this many the search is given up and the middle is shown as replaced.

const linesOf = (text) => {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
};

/** The shortest way from `a` to `b` as [sign, line], or undefined if it takes too many edits. */
function shortest(a, b) {
  const size = Math.min(a.length + b.length, MAX_EDITS);
  const reach = new Int32Array(2 * size + 3); // Per diagonal, how far down `a` it got.
  const steps = [];
  for (let edits = 0; edits <= size; edits += 1) {
    steps.push(reach.slice(size + 1 - edits - 1, size + 1 + edits + 2));
    for (let k = -edits; k <= edits; k += 2) {
      const at = size + 1 + k;
      const isDown = k === -edits || (k !== edits && reach[at - 1] < reach[at + 1]);
      let x = isDown ? reach[at + 1] : reach[at - 1] + 1;
      while (x < a.length && x - k < b.length && a[x] === b[x - k]) x += 1;
      reach[at] = x;
      if (x >= a.length && x - k >= b.length) return walkBack(a, b, steps);
    }
  }
  return undefined;
}

function walkBack(a, b, steps) {
  const found = [];
  let x = a.length;
  let y = b.length;
  for (let edits = steps.length - 1; edits >= 0; edits -= 1) {
    const reach = (k) => steps[edits][k + edits + 1];
    const k = x - y;
    const isDown = k === -edits || (k !== edits && reach(k - 1) < reach(k + 1));
    const from = edits === 0 ? 0 : isDown ? reach(k + 1) : reach(k - 1);
    const startX = edits === 0 ? 0 : isDown ? from : from + 1;
    while (x > startX) {
      found.push([' ', a[x - 1]]);
      x -= 1;
      y -= 1;
    }
    if (edits === 0) break;
    if (isDown) {
      found.push(['+', b[y - 1]]);
      y -= 1;
    } else {
      found.push(['-', a[x - 1]]);
      x -= 1;
    }
  }
  return found.reverse();
}

/** A unified diff without file headers, or '' if no line differs. */
function lineDiff(before, after, context = 3) {
  const a = linesOf(before);
  const b = linesOf(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a.at(-1 - end) === b.at(-1 - end)) end += 1;
  const [oldPart, newPart] = [a.slice(start, a.length - end), b.slice(start, b.length - end)];
  if (!oldPart.length && !newPart.length) return '';
  const middle = shortest(oldPart, newPart) || [...oldPart.map((line) => ['-', line]), ...newPart.map((line) => ['+', line])];
  const all = [
    ...a.slice(Math.max(0, start - context), start).map((line) => [' ', line]),
    ...middle,
    ...a.slice(a.length - end, a.length - end + context).map((line) => [' ', line]),
  ];

  const out = [];
  let oldLine = Math.max(0, start - context) + 1;
  let newLine = oldLine;
  let index = 0;
  while (index < all.length) {
    const first = all.findIndex(([sign], i) => i >= index && sign !== ' ');
    if (first < 0) break;
    // A hunk goes on until there are more unchanged lines than the context of two hunks.
    let stop = first;
    for (let i = first, quiet = 0; i < all.length && quiet <= 2 * context; i += 1) {
      quiet = all[i][0] === ' ' ? quiet + 1 : 0;
      if (!quiet) stop = i + 1;
    }
    const from = Math.max(index, first - context);
    oldLine += from - index;
    newLine += from - index;
    const hunk = all.slice(from, Math.min(all.length, stop + context));
    const count = (sign) => hunk.filter(([own]) => own === ' ' || own === sign).length;
    const place = (line, lines) => `${lines ? line : line - 1}${lines === 1 ? '' : `,${lines}`}`;
    out.push(`@@ -${place(oldLine, count('-'))} +${place(newLine, count('+'))} @@`, ...hunk.map(([sign, line]) => sign + line));
    oldLine += count('-');
    newLine += count('+');
    index = from + hunk.length;
  }
  return out.join('\n');
}

module.exports = { lineDiff };

'use strict';

// A small Markdown parser: text in, a tree of plain objects out. No DOM.
// Agents write whatever they like, so it must never hang: every scan moves forwards, the searches
// that fail are remembered, nesting is limited, and no regular expression repeats a repetition.
//
// Blocks: paragraph, heading{level}, code{lang, text, open}, list{ordered, start, items},
// quote, table{align, head, rows}, hr. Inline: text, code, strong, em, link{href}, br.

(() => {
  const MAX_DEPTH = 16;
  // A bigger table is shown as text: its cells are slow to make, and rows times columns has no end.
  const MAX_COLUMNS = 50;
  const MAX_CELLS = 2000;
  // Characters that cannot be seen but change what is read: controls, direction marks, zero widths.
  const HIDDEN = /(?![\t\n])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u115F\u1160\u3164\uFFA0]/gu;
  const FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
  const HEADING = /^ {0,3}(#{1,6})(?=\s|$)/;
  const QUOTE = /^ {0,3}> ?/;
  const ITEM = /^( *)([-*+]|\d{1,9}[.)])(?: +|$)/;
  const WEB = /^https?:\/\//i;
  const PUNCTUATION = /[!-/:-@[-`{-~]/;
  const WORD = /[\p{L}\p{N}]/u;

  const indentOf = (line) => line.length - line.trimStart().length;
  const isBlank = (line) => line.trim() === '';

  function isRule(line) {
    if (indentOf(line) > 3) return false;
    const marks = line.replaceAll(' ', '').trimEnd();
    return /^(?:-{3,}|\*{3,}|_{3,})$/.test(marks);
  }

  function cells(line) {
    let row = line.trim();
    if (row.startsWith('|')) row = row.slice(1);
    if (row.endsWith('|') && !row.endsWith('\\|')) row = row.slice(0, -1);
    return row.split(/(?<!\\)\|/).map((cell) => cell.trim().replaceAll('\\|', '|'));
  }

  function tableAlign(lines, i) {
    const rule = lines[i + 1];
    if (!lines[i].includes('|') || rule === undefined || !rule.includes('-') || !rule.includes('|')) return null;
    const marks = cells(rule);
    if (marks.length !== cells(lines[i]).length || !marks.every((m) => /^:?-+:?$/.test(m))) return null;
    return marks.map((m) => (m.endsWith(':') ? (m.startsWith(':') ? 'center' : 'right') : 'left'));
  }

  /** Whether this line ends a paragraph by starting something else. */
  function startsBlock(lines, i) {
    const line = lines[i];
    const item = ITEM.exec(line);
    return FENCE.test(line) || HEADING.test(line) || QUOTE.test(line) || isRule(line)
      // Only a list that starts at 1 may interrupt a sentence, so "in\n1999. Then" stays text.
      || (item !== null && (!/\d/.test(item[2]) || parseInt(item[2], 10) === 1))
      || tableAlign(lines, i) !== null;
  }

  /** `starts`, if given, gets the line each block begins on. */
  function parseBlocks(lines, depth, starts) {
    if (depth > MAX_DEPTH) return [{ type: 'paragraph', children: [{ type: 'text', text: lines.join('\n') }] }];
    const blocks = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      let match;
      if (isBlank(line)) {
        i += 1;
        continue;
      }
      starts?.push(i);
      if ((match = FENCE.exec(line)) && !(match[2][0] === '`' && match[3].includes('`'))) {
        const [, indent, fence, info] = match;
        const body = [];
        let open = true;
        for (i += 1; i < lines.length; i += 1) {
          const end = lines[i].trim();
          if (indentOf(lines[i]) <= 3 && end.startsWith(fence) && end === fence[0].repeat(end.length)) {
            open = false;
            i += 1;
            break;
          }
          body.push(lines[i].slice(Math.min(indent.length, indentOf(lines[i]))));
        }
        blocks.push({ type: 'code', lang: info.trim().split(/\s/)[0], text: body.join('\n'), open });
      } else if ((match = HEADING.exec(line))) {
        let text = line.slice(match[0].length).trim();
        let end = text.length;
        while (text[end - 1] === '#') end -= 1;
        if (end === 0 || /\s/.test(text[end - 1])) text = text.slice(0, end).trimEnd();
        blocks.push({ type: 'heading', level: match[1].length, children: parseInline(text) });
        i += 1;
      } else if (isRule(line)) {
        blocks.push({ type: 'hr' });
        i += 1;
      } else if (QUOTE.test(line)) {
        const inner = [];
        for (; i < lines.length && !isBlank(lines[i]); i += 1) {
          if (QUOTE.test(lines[i])) inner.push(lines[i].replace(QUOTE, ''));
          else if (!startsBlock(lines, i)) inner.push(lines[i]);
          else break;
        }
        blocks.push({ type: 'quote', children: parseBlocks(inner, depth + 1) });
      } else if (ITEM.test(line)) {
        i = parseList(lines, i, depth, blocks);
      } else if (tableAlign(lines, i)) {
        const align = tableAlign(lines, i);
        const from = i;
        for (i += 2; i < lines.length && !isBlank(lines[i]) && lines[i].includes('|'); i += 1);
        if (align.length > MAX_COLUMNS || align.length * (i - from - 1) > MAX_CELLS) {
          blocks.push({ type: 'code', lang: '', text: lines.slice(from, i).join('\n'), open: false });
          continue;
        }
        const head = cells(line).map((cell) => parseInline(cell));
        const rows = lines.slice(from + 2, i).map((text) => {
          const row = cells(text);
          return align.map((_, column) => parseInline(row[column] || ''));
        });
        blocks.push({ type: 'table', align, head, rows });
      } else {
        const text = [line.trim()];
        for (i += 1; i < lines.length && !isBlank(lines[i]) && !startsBlock(lines, i); i += 1) text.push(lines[i].trim());
        blocks.push({ type: 'paragraph', children: parseInline(text.join('\n')) });
      }
    }
    return blocks;
  }

  function parseList(lines, i, depth, blocks) {
    const first = ITEM.exec(lines[i]);
    const ordered = /\d/.test(first[2]);
    const list = { type: 'list', ordered, start: ordered ? parseInt(first[2], 10) : 1, items: [] };
    let match = first;
    while (match) {
      const marker = match[1].length;
      const content = match[0].length;
      const body = [lines[i].slice(content)];
      for (i += 1; i < lines.length; i += 1) {
        if (isBlank(lines[i])) {
          let next = i + 1;
          while (next < lines.length && isBlank(lines[next])) next += 1;
          if (next === lines.length || indentOf(lines[next]) < marker + 2) {
            i = next;
            break;
          }
          for (; i < next; i += 1) body.push('');
        }
        const indent = indentOf(lines[i]);
        if (indent >= marker + 2) body.push(lines[i].slice(Math.min(indent, content)));
        else if (!isBlank(body[body.length - 1]) && !ITEM.test(lines[i]) && !startsBlock(lines, i)) body.push(lines[i]);
        else break;
      }
      let task = null;
      const box = /^\[([ xX])\](?: |$)/.exec(body[0]);
      if (box) {
        task = box[1] !== ' ';
        body[0] = body[0].slice(box[0].length);
      }
      list.items.push({ task, children: parseBlocks(body, depth + 1) });
      match = i < lines.length && !isRule(lines[i]) ? ITEM.exec(lines[i]) : null;
      if (match && /\d/.test(match[2]) !== ordered) match = null;
    }
    blocks.push(list);
    return i;
  }

  const runLength = (text, i) => {
    let end = i + 1;
    while (text[end] === text[i]) end += 1;
    return end - i;
  };

  /**
   * A copy of the text of the same length in which code spans and escaped characters are blanked,
   * so that nothing inside them opens or closes anything. Also returns where the code spans are.
   */
  function mask(text) {
    const runs = new Map(); // length -> positions of backtick runs of that length
    for (let i = text.indexOf('`'); i !== -1; i = text.indexOf('`', i)) {
      const length = runLength(text, i);
      if (!runs.has(length)) runs.set(length, { at: [], next: 0 });
      runs.get(length).at.push(i);
      i += length;
    }
    const spans = new Map();
    const parts = [];
    let copied = 0;
    const blank = (from, to) => {
      parts.push(text.slice(copied, from), 'x'.repeat(to - from));
      copied = to;
    };
    for (let i = 0; i < text.length; i += 1) {
      if (text[i] === '\\' && PUNCTUATION.test(text[i + 1] || '')) {
        blank(i, i + 2);
        i += 1;
      } else if (text[i] === '`') {
        const length = runLength(text, i);
        const same = runs.get(length);
        let end;
        if (same) {
          while (same.next < same.at.length && same.at[same.next] <= i) same.next += 1;
          end = same.at[same.next];
        }
        if (end !== undefined) {
          spans.set(i, { from: i + length, to: end, end: end + length });
          blank(i, end + length);
          i = end + length - 1;
        } else {
          i += length - 1;
        }
      }
    }
    parts.push(text.slice(copied));
    return { masked: parts.join(''), spans };
  }

  function pairs(text, open, close) {
    const found = new Map();
    const stack = [];
    for (let i = 0; i < text.length; i += 1) {
      if (text[i] === open) stack.push(i);
      else if (text[i] === close && stack.length) found.set(stack.pop(), i);
    }
    return found;
  }

  /** Where the emphasis opened with `need` marks ends, or -1. */
  function findCloser(masked, from, mark, need) {
    for (let i = masked.indexOf(mark, from); i !== -1; i = masked.indexOf(mark, i)) {
      const length = runLength(masked, i);
      const fits = need === 1 ? length === 1 || length === 3 : length >= 2;
      if (fits && !/\s/.test(masked[i - 1]) && !(mark === '_' && WORD.test(masked[i + length] || ''))) {
        return i + length - need;
      }
      i += length;
    }
    return -1;
  }

  /** The end of a bare web address that starts at `i`, without the punctuation that follows it. */
  function addressEnd(text, i) {
    let end = i;
    let spare = 0; // closing brackets without an opening one
    for (; end < text.length && !/[\s<>"`]/.test(text[end]); end += 1) {
      if (text[end] === '(') spare -= 1;
      if (text[end] === ')') spare += 1;
    }
    for (; end > i; end -= 1) {
      const last = text[end - 1];
      if (last === ')' && spare > 0) spare -= 1;
      else if (!'.,;:!?*_\'['.includes(last)) break;
    }
    return end;
  }

  function parseInline(text, depth = 0) {
    if (depth > MAX_DEPTH) return [{ type: 'text', text }];
    const { masked, spans } = mask(text);
    const brackets = pairs(masked, '[', ']');
    const parens = pairs(masked, '(', ')');
    const failed = new Set();
    const nodes = [];
    let plain = '';
    const add = (node) => {
      if (plain) nodes.push({ type: 'text', text: plain });
      plain = '';
      if (node) nodes.push(node);
    };
    const link = (href, children) => add({ type: 'link', href, children });

    let i = 0;
    while (i < text.length) {
      const char = text[i];
      if (char === '\n') {
        plain = plain.trimEnd();
        add({ type: 'br' });
        i += 1;
      } else if (char === '\\' && PUNCTUATION.test(text[i + 1] || '')) {
        plain += text[i + 1];
        i += 2;
      } else if (char === '`') {
        const span = spans.get(i);
        if (span) {
          let code = text.slice(span.from, span.to).replaceAll('\n', ' ');
          if (code.startsWith(' ') && code.endsWith(' ') && code.trim()) code = code.slice(1, -1);
          add({ type: 'code', text: code });
          i = span.end;
        } else {
          const length = runLength(text, i);
          plain += text.slice(i, i + length);
          i += length;
        }
      } else if (char === '*' || char === '_') {
        const length = runLength(text, i);
        const need = Math.min(length, 2);
        const next = text[i + length];
        const opens = length <= 3 && next !== undefined && !/\s/.test(next)
          && !(char === '_' && WORD.test(text[i - 1] || ''));
        const key = char + need;
        const close = opens && !failed.has(key) ? findCloser(masked, i + length, char, need) : -1;
        if (close !== -1) {
          add({ type: need === 2 ? 'strong' : 'em', children: parseInline(text.slice(i + need, close), depth + 1) });
          i = close + need;
        } else {
          if (opens) failed.add(key);
          plain += text.slice(i, i + length);
          i += length;
        }
      } else if (char === '[') {
        const label = brackets.get(i);
        const end = label !== undefined && text[label + 1] === '(' ? parens.get(label + 1) : undefined;
        if (end === undefined) {
          plain += char;
          i += 1;
          continue;
        }
        let href = text.slice(label + 2, end).trim().split(/\s/)[0];
        if (href.startsWith('<') && href.endsWith('>')) href = href.slice(1, -1);
        if (WEB.test(href)) {
          if (plain.endsWith('!')) plain = plain.slice(0, -1); // An image is shown as a link to it.
          const words = text.slice(i + 1, label);
          // A link inside a link would be two places to go.
          const children = parseInline(words, depth + 1).map((n) => (n.type === 'link' ? { type: 'text', text: n.href } : n));
          link(href, children.length ? children : [{ type: 'text', text: href }]);
        } else {
          plain += text.slice(i, end + 1); // Not a web address: show it as written.
        }
        i = end + 1;
      } else if ((char === 'h' || char === 'H') && !WORD.test(text[i - 1] || '') && WEB.test(text.slice(i, i + 8))) {
        const end = addressEnd(text, i);
        const href = text.slice(i, end);
        link(href, [{ type: 'text', text: href }]);
        i = end;
      } else {
        plain += char;
        i += 1;
      }
    }
    add();
    return nodes;
  }

  const linesOf = (source) => String(source).replace(/\r\n?/g, '\n').replaceAll('\t', '    ').split('\n');
  const parse = (source) => parseBlocks(linesOf(source), 0);

  /**
   * For text that is still arriving. The first `done` blocks are finished: they come from the first
   * `length` characters, and nothing added later changes them, so only the rest need parsing again.
   */
  function parseStreaming(source) {
    const lines = linesOf(source);
    const starts = [];
    const blocks = parseBlocks(lines, 0, starts);
    for (let done = starts.length - 1; done > 0; done -= 1) {
      const at = starts[done];
      // A whole line, after a blank one, that cannot belong to a list before it.
      if (at === lines.length - 1 || !isBlank(lines[at - 1]) || indentOf(lines[at]) || ITEM.test(lines[at])) continue;
      const newline = /\r\n?|\n/g;
      for (let i = 0; i < at; i += 1) newline.exec(source);
      return { blocks, done, length: newline.lastIndex };
    }
    return { blocks, done: 0, length: 0 };
  }

  const visible = (text, hidden = HIDDEN) => String(text).replace(/\r\n/g, '\n')
    .replace(hidden, (c) => `\\u${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`);

  const api = { parse, parseStreaming, parseInline, visible };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else window.AgentBoardMarkdown = api;
})();

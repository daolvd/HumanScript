'use strict';

const { tokensOf } = require('./editor-java');

const PAIRS = { '{': '}', '(': ')', '[': ']' };
const CLOSERS = new Set(Object.values(PAIRS));

/** Indent structural lines without rewriting expressions, prose, or multiline literals. */
function formatIndentation(text, options, proseSpans) {
  const tabSize = Number.isInteger(options?.tabSize) && options.tabSize > 0 && options.tabSize <= 32
    ? options.tabSize : 4;
  const indentSize = Number.isInteger(options?.indentSize) && options.indentSize > 0 && options.indentSize <= 32
    ? options.indentSize : tabSize;
  const indentation = (columns) => options?.insertSpaces === false
    ? '\t'.repeat(Math.floor(columns / tabSize)) + ' '.repeat(columns % tabSize)
    : ' '.repeat(columns);
  const width = (prefix) => [...prefix].reduce((column, c) => column + (c === '\t' ? tabSize - column % tabSize : 1), 0);
  const tokens = tokensOf(text, true);
  const spans = [...proseSpans].sort((a, b) => a.off - b.off);
  const stack = [];
  const lines = [];
  let offset = 0;
  let tokenIndex = 0;
  let spanIndex = 0;
  for (const line of text.split('\n')) {
    const start = offset;
    offset += line.length + 1;
    const end = start + line.length;
    const prefix = /^[\t ]*/.exec(line)[0];
    const content = start + prefix.length;
    if (/^\s*$/.test(line)) continue;
    while (tokens[tokenIndex]?.end <= start) tokenIndex++;
    const insideLiteral = tokens[tokenIndex]?.off < start;
    const code = [];
    while (spans[spanIndex]?.off + spans[spanIndex]?.len <= content) spanIndex++;
    const prose = spans[spanIndex]?.off === content;
    while (tokens[tokenIndex]?.off < end) {
      const token = tokens[tokenIndex];
      if (!token.word.startsWith('//') && !token.word.startsWith('/*')
          && !(spans[spanIndex]?.off <= token.off && token.off < spans[spanIndex].off + spans[spanIndex].len)) {
        code.push(token.word);
      }
      if (token.end > end) break;
      tokenIndex++;
    }
    const firstNonClosing = code.findIndex((word) => !CLOSERS.has(word));
    const closings = firstNonClosing < 0 ? code.length : firstNonClosing;
    for (const word of code.slice(0, closings)) {
      if (stack.at(-1) === word) stack.pop();
    }
    lines.push({ start, prefix, insideLiteral, prose, base: stack.length * indentSize });
    for (const word of code.slice(closings)) {
      if (Object.hasOwn(PAIRS, word)) stack.push(PAIRS[word]);
      else if (stack.at(-1) === word) stack.pop();
    }
  }
  const edits = [];
  for (let i = 0; i < lines.length;) {
    const first = lines[i];
    let end = i + 1;
    while (first.prose && lines[end]?.prose && lines[end].base === first.base) end++;
    let minimum = width(first.prefix);
    for (let next = i + 1; next < end; next++) minimum = Math.min(minimum, width(lines[next].prefix));
    for (; i < end; i++) {
      const line = lines[i];
      // Shift a whole prose group together because relative indentation identifies substeps.
      const columns = line.base + width(line.prefix) - minimum;
      const newText = indentation(columns);
      if (!line.insideLiteral && newText !== line.prefix) {
        edits.push({ off: line.start, len: line.prefix.length, newText });
      }
    }
  }
  return edits;
}

module.exports = { formatIndentation };

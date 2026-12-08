'use strict';

const { matchClose } = require('./brace');

/** Recognize statement-level arrows without consuming Java lambda or switch-rule arrows. */
function scanBranches({ m, out }, member, bodyOpen) {
  const end = member.end - 1;
  const tokens = /[\p{L}\p{N}\p{M}_$]+|->|[^\s]/gu;
  tokens.lastIndex = bodyOpen;
  const braces = [];
  const parens = [];
  const elseArrows = [];
  let previous = '';
  let closedCall = '';
  let closedIfBlock = false;
  for (let token; (token = tokens.exec(m)) && token.index < end;) {
    const [word] = token;
    let call = '';
    let ifBlock = false;
    if (word === '{') {
      braces.push(closedCall === 'if');
      if (previous === 'intent' || previous === 'purpose') {
        const close = matchClose(m, token.index);
        if (close > token.index && close < end) tokens.lastIndex = close;
      }
    } else if (word === '}') {
      ifBlock = braces.pop();
    } else if (word === '(') {
      parens.push(previous);
    } else if (word === ')') {
      call = parens.pop();
    } else if (word === '->') {
      if (closedIfBlock && /^\s*\{/.test(m.slice(tokens.lastIndex, end))) {
        elseArrows.push(token.index - member.start);
      } else if (closedIfBlock || closedCall === 'if' || closedCall === 'purpose'
          || ['{', '}', ';', 'return'].includes(previous)
          || (!parens.length && previous === '.')) {
        const message = closedIfBlock
          ? 'Expected a block after the else arrow. Write `-> { ... }`.'
          : 'An else arrow must follow a braced if branch. To return a value, write `return`.';
        (out.errors ??= []).push({ code: 'SYN002', message, start: token.index, end: tokens.lastIndex });
      }
    }
    previous = word;
    closedCall = call;
    closedIfBlock = ifBlock;
  }
  if (elseArrows.length) member.elseArrows = elseArrows;
}

/** Give translators ordinary else syntax. Offsets and hashes always use the original source. */
function lowerElseArrows(member) {
  return (member.elseArrows ?? []).reduceRight(
    (text, offset) => text.slice(0, offset) + 'else' + text.slice(offset + 2),
    member.text,
  );
}

module.exports = { scanBranches, lowerElseArrows };

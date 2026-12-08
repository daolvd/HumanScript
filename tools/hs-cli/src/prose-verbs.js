'use strict';

function syllables(text) {
  return [...text.matchAll(/[\p{L}\p{M}\p{N}_]+|[^\s]/gu)].map((m) => ({
    word: m[0].normalize('NFC').toLowerCase(), off: m.index, len: m[0].length,
  }));
}

function verbFeatures(words, index, previousTag) {
  const word = words[index];
  const prev = words[index - 1] ?? '^';
  const next = words[index + 1] ?? '$';
  return [
    'bias', `w:${word}`, `p:${prev}`, `n:${next}`,
    `pw:${prev} ${word}`, `wn:${word} ${next}`,
    `pt:${previousTag}`, `wt:${word} ${previousTag}`,
    `s:${word.slice(-2)}`, `s3:${word.slice(-3)}`,
  ];
}

function predict(weights, words, index, previousTag) {
  const scores = [0, 0, 0]; // other, verb start, verb continuation
  for (const feature of verbFeatures(words, index, previousTag)) {
    const row = weights[feature];
    if (!row) continue;
    for (let tag = 0; tag < scores.length; tag++) scores[tag] += row[tag];
  }
  if (previousTag === 0) scores[2] = -Infinity;
  return scores.indexOf(Math.max(...scores));
}

function proseStyles(text, span) {
  const content = text.slice(span.off, span.off + span.len);
  if (!/[đĐ\p{M}]/u.test(content.normalize('NFD'))) return [span];
  const terms = syllables(content);
  const words = terms.map((term) => term.word);
  const { weights } = require('./models/vietnamese-verbs.json');
  const parts = [];
  const append = (from, to, type) => {
    if (to > from) parts.push({ off: span.off + from, len: to - from, type, mods: 0 });
  };
  let end = 0;
  let previousTag = 0;
  for (const [index, term] of terms.entries()) {
    const tag = /\p{L}/u.test(term.word) ? predict(weights, words, index, previousTag) : 0;
    if (tag === 1) {
      append(end, term.off, 'humanProse');
      append(term.off, term.off + term.len, 'humanProseVerb');
      end = term.off + term.len;
    } else if (tag === 2 && parts.at(-1)?.type === 'humanProseVerb') {
      parts.at(-1).len += term.off + term.len - end;
      end = term.off + term.len;
    }
    previousTag = tag;
  }
  append(end, span.len, 'humanProse');
  return parts;
}

module.exports = { proseStyles, syllables, verbFeatures, predict };

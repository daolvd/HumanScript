'use strict';

// Usage: node scripts/train-vietnamese-verbs.js TRAIN.conllu DEV.conllu TEST.conllu > src/models/vietnamese-verbs.json
const fs = require('node:fs');
const { syllables, verbFeatures, predict } = require('../src/prose-verbs');

function sentences(file) {
  return fs.readFileSync(file, 'utf8').trim().split(/\n\n+/).map((sentence) => {
    const words = [];
    const labels = [];
    for (const line of sentence.split('\n')) {
      if (!/^\d+\t/.test(line)) continue;
      const [, form, , upos] = line.split('\t');
      for (const [i, term] of syllables(form).entries()) {
        words.push(term.word);
        labels.push(upos === 'VERB' ? (i ? 2 : 1) : 0);
      }
    }
    return { words, labels };
  });
}

function train(rows) {
  const counts = new Map();
  for (const { words, labels } of rows) {
    for (const [i] of words.entries()) {
      for (const feature of verbFeatures(words, i, labels[i - 1] ?? 0)) {
        counts.set(feature, 1 + (counts.get(feature) ?? 0));
      }
    }
  }
  const weights = Object.create(null);
  const totals = Object.create(null);
  const touched = Object.create(null);
  let step = 0;
  let seed = 457;
  for (let epoch = 0; epoch < 12; epoch++) {
    for (let i = rows.length - 1; i > 0; i--) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const j = seed % (i + 1);
      [rows[i], rows[j]] = [rows[j], rows[i]];
    }
    for (const { words, labels } of rows) {
      for (const [i, expected] of labels.entries()) {
        step++;
        const prev = labels[i - 1] ?? 0;
        const actual = predict(weights, words, i, prev);
        if (expected === actual) continue;
        for (const feature of verbFeatures(words, i, prev)) {
          if ((counts.get(feature) ?? 0) < 2) continue;
          const row = weights[feature] ??= [0, 0, 0];
          const sum = totals[feature] ??= [0, 0, 0];
          const last = touched[feature] ??= [0, 0, 0];
          for (const tag of [actual, expected]) {
            sum[tag] += row[tag] * (step - last[tag]);
            last[tag] = step;
            row[tag] += tag === actual ? -1 : 1;
          }
        }
      }
    }
  }
  for (const [feature, row] of Object.entries(weights)) {
    weights[feature] = row.map((value, tag) =>
      Math.round(10 * (totals[feature][tag] + value * (step - touched[feature][tag])) / step));
    if (weights[feature].every((w) => w === 0)) delete weights[feature];
  }
  return Object.fromEntries(Object.entries(weights).sort(([a], [b]) => a < b ? -1 : 1));
}

const [trainFile, ...evaluationFiles] = process.argv.slice(2);
const examples = fs.readFileSync(`${__dirname}/vietnamese-editor-examples.txt`, 'utf8').trim().split('\n').map((sentence) => {
  const words = [];
  const labels = [];
  for (const match of sentence.matchAll(/\[([^\]]+)\]|([^\[\]]+)/g)) {
    for (const [index, term] of syllables(match[1] ?? match[2]).entries()) {
      words.push(term.word);
      labels.push(!match[1] ? 0 : index === 0 ? 1 : 2);
    }
  }
  return { words, labels };
});
const weights = train([...sentences(trainFile), ...examples, ...examples, ...examples]);
for (const file of evaluationFiles) {
  let correct = 0, predicted = 0, gold = 0;
  for (const { words, labels } of sentences(file)) {
    let previous = 0;
    for (const [i, expected] of labels.entries()) {
      previous = predict(weights, words, i, previous);
      predicted += Number(previous > 0);
      gold += Number(expected > 0);
      correct += Number(previous > 0 && expected > 0);
    }
  }
  console.error(`${file}: verb syllable precision ${(correct / predicted).toFixed(3)}, recall ${(correct / gold).toFixed(3)}, F1 ${(2 * correct / (predicted + gold)).toFixed(3)}`);
}
const model = {
  source: 'https://github.com/UniversalDependencies/UD_Vietnamese-VTB/tree/r2.17',
  license: 'CC BY-SA 4.0',
  changes: 'Averaged perceptron weights trained on verb syllables and additional editor examples',
};
console.log(JSON.stringify({ ...model, weights }));

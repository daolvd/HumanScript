const { Calc } = require('./calc');
const c = new Calc();
if (c.add(2, 3) !== 5) throw new Error('add');
if (c.multiply(4, 5) !== 20) throw new Error('multiply');
console.log('DEMO PASS');

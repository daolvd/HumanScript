const { subtotal, withTax, formatVnd } = require('./invoice');

const items = [
  { name: 'Coffee', price: 50000, quantity: 2 },
  { name: 'Sandwich', price: 30000, quantity: 1 },
];

const sub = subtotal(items);
const total = withTax(sub, 0.1);

if (sub !== 130000) throw new Error(`subtotal: ${sub}`);
if (Math.round(total) !== 143000) throw new Error(`total: ${total}`);
console.log('DEMO PASS');
console.log(`Subtotal: ${formatVnd(sub)}`);
console.log(`Total (with 10% VAT): ${formatVnd(total)}`);

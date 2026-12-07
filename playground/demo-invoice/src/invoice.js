// Invoice calculations for a small shop.

// Sum of price times quantity over all line items.
function subtotal(items) {
  let sum = 0;
  for (const item of items) {
    sum += item.price * item.quantity;
  }
  return sum;
}

// Add tax to an amount. rate is a fraction, for example 0.1 for 10%.
function withTax(amount, rate) {
  return amount + amount * rate;
}

// Format an amount in VND, rounded to the nearest dong.
function formatVnd(amount) {
  return `${Math.round(amount)} VND`;
}

module.exports = { subtotal, withTax, formatVnd };

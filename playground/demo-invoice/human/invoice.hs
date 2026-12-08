/** Purpose: calculations for a small shop invoice. */
class invoice {
    purpose("Calculate the subtotal, the tax and the printed amount of an invoice.")

    Any subtotal(items) {
        purpose("Add up price times quantity for every line item.")
        Start sum at 0.
        For each item in items, add item.price * item.quantity to sum.
        return sum
    }

    Any withTax(amount, rate) {
        purpose("Add tax to an amount.")
        return amount + amount * rate
    }

    Any formatVnd(amount) {
        purpose("Show an amount in VND, rounded to the nearest dong.")
        Round amount to a whole number and show it followed by the text " VND".
    }
}

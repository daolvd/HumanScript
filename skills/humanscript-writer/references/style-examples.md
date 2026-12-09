# HumanScript writing examples

## Show the rule and the result

The function sums accepted item prices, skips rejected entries and returns a total in cents. The comment explains where callers use the result and gives an edge case. The body shows each decision where it occurs.

```hs
/**
 * Total accepted item prices in cents for the invoice preview.
 * Example: [450, -100, 200] → 650 cents.
 */
int totalAcceptedPrice(int[] pricesInCents) {
    int totalInCents = 0;
    for (int priceInCents : pricesInCents) {
        if (priceInCents >= 0) {
            totalInCents = totalInCents + priceInCents;
        }
    }
    return totalInCents;
}
```

## Use your team's words for domain context

This Vietnamese example assumes `OrderConfirmation.create` and `MessageQueue.enqueue` are existing calls. It shows which inputs create the confirmation and which call receives it.

```hs
/** Xếp thông báo vào hàng đợi sau khi đơn được xác nhận. */
void notifyIfConfirmed(Order order) {
    if (!order.isConfirmed()) {
        return;
    }

    let notification = OrderConfirmation.create(order.id, order.recipientAddress);
    // Chuyển thông báo xác nhận sang hàng đợi gửi.
    MessageQueue.enqueue(notification);
}
```

Choose examples from your own project. State a boundary case in the comment when it helps readers predict the outcome. Keep the branch, return or state change in the body.

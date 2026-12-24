# Expense review 🧾

Expenses of $100 or more require review. Amounts are in cents.

```forma
(signature needs-review (-> Int Bool))
(define needs-review [amount] (>= amount 10000))
```

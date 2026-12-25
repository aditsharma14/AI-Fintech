// What a person can decide for each kind of refund or capture review, and what each choice does.

/** What a person can decide for a hold, and what it does. Anything else takes a note only. */
export const OUTCOMES = /** @type {Record<string, Array<[string, string]>>} */ ({
  capture_mismatch: [
    ['customer_refunded_at_gateway', 'The customer was refunded at the gateway'],
    ['not_charged', 'The customer was not charged'],
    ['recorded_elsewhere', 'Charged another way, handled outside this system: book nothing'],
  ],
  refund_mismatch: [
    ['settle', 'The gateway refunded what we asked: book the refund'],
    ['release', 'The gateway did not refund: release the reservation'],
    ['book_gateway_amount', 'The gateway refunded another amount: book what it refunded'],
    ['recorded_elsewhere', 'Refunded in another currency or way, handled outside: book nothing'],
  ],
  refund_after_release: [
    ['book_refund', 'The gateway really refunded it: book the amount it refunded'],
    ['not_refunded', 'The gateway did not refund: nothing to book'],
    ['recorded_elsewhere', 'Handled outside this system: book nothing'],
  ],
  refund_unknown: [
    ['book_external_refund', 'The gateway really made this refund: record it'],
    ['not_refunded', 'The gateway did not refund: nothing to book'],
    [
      'recorded_elsewhere',
      'It was made but cannot be booked here (another currency, or more than the payment can take): book nothing',
    ],
  ],
  refund_repeated: [
    ['book_external_refund', 'The gateway really made this second refund: record it'],
    ['not_refunded', 'The gateway did not refund again: nothing to book'],
    ['recorded_elsewhere', 'It was made but cannot be booked here: book nothing'],
  ],
});
export const OUTCOME_HELP = /** @type {Record<string, string>} */ ({
  capture_mismatch:
    'This books no money. It closes the payment, so the order can be paid again, and ends the hold.',
  refund_mismatch:
    'Settle books the refund as requested. Release cancels it and makes the money refundable again. The third books the amount the gateway says it refunded (same currency only) and frees the rest.',
  refund_after_release:
    'Book refund puts the refund back at the amount the gateway made, if the payment can still take it and the currency matches. The other two book nothing.',
  refund_unknown:
    "Record it books the refund at the gateway's id and amount, if the payment can still take it. It is never sent to the gateway again. The other choice books nothing.",
  refund_repeated:
    "Record it books the second refund at the gateway's id and amount, if the payment can still take it. The other choice books nothing.",
});

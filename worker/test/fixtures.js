// Stripe event fixtures (shapes from Stripe's API docs, TEST-mode ids, trimmed).
export const checkoutCompleted = (acctId) => ({
  id: 'evt_test_checkout_1', object: 'event', type: 'checkout.session.completed',
  data: { object: { id: 'cs_test_a1B2c3D4e5', object: 'checkout.session', mode: 'subscription', status: 'complete',
    payment_status: 'paid', client_reference_id: acctId, metadata: { account_id: acctId },
    customer: 'cus_test_123', subscription: 'sub_test_123', customer_email: 'angler@example.com' } },
});
export const invoicePaid = (periodEndSec) => ({
  id: 'evt_test_invoice_1', object: 'event', type: 'invoice.paid',
  data: { object: { id: 'in_test_1', object: 'invoice', customer: 'cus_test_123',
    parent: { type: 'subscription_details', subscription_details: { subscription: 'sub_test_123', metadata: {} } },
    lines: { data: [{ period: { start: periodEndSec - 365 * 86400, end: periodEndSec } }] } } },
});
export const subDeleted = (acctId) => ({
  id: 'evt_test_subdel_1', object: 'event', type: 'customer.subscription.deleted',
  data: { object: { id: 'sub_test_123', object: 'subscription', customer: 'cus_test_123', status: 'canceled', metadata: { account_id: acctId } } },
});
export const chargeRefunded = (full = true) => ({
  id: 'evt_test_refund_' + (full ? 'full' : 'part'), object: 'event', type: 'charge.refunded',
  data: { object: { id: 'ch_test_1', object: 'charge', customer: 'cus_test_123', amount: 199, amount_refunded: full ? 199 : 50 } },
});
export const disputeCreated = () => ({
  id: 'evt_test_dispute_1', object: 'event', type: 'charge.dispute.created',
  data: { object: { id: 'dp_test_1', object: 'dispute', charge: 'ch_test_1', amount: 199 } },
});

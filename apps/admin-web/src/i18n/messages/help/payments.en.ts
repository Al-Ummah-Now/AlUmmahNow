/** Card and sign help for Payments and a user's payments, English (`payments.*` in lib/help/ids.ts); payments.ar.ts has the same keys. */
const payments = {
  area: {
    title: 'Payments',
    intro: 'Paid tiers: the payment providers, the prices, the subscriptions and what was paid. The money itself is handled by the provider.',
  },
  items: {
    active: {
      label: 'Active subscriptions',
      tip: 'Subscriptions that are paid up and give their tier now.',
      body: 'Open the Subscriptions tab to see them.',
    },
    'past-due': {
      label: 'Past due',
      tip: 'Subscriptions whose last renewal payment failed. The provider keeps trying.',
      body: 'They keep their tier while the provider retries. If the provider stops trying, the subscription ends.',
    },
    'failed-events': {
      label: 'Failed webhook events',
      tip: 'Messages from a provider that could not be processed.',
      body: 'Each one is on the Errors page with a Retry. Until it is applied, a subscription or payment may show an old state.',
    },
    provider: {
      label: 'Provider',
      tip: 'One payment provider: whether it is on, its mode, settings, keys and webhook address.',
      body: 'Test mode uses the provider’s sandbox, so no real money moves. A provider can be on only when everything its mode needs is set; what is missing is listed in the card.',
    },
    'provider-state': {
      label: 'On or off',
      tip: 'Whether this provider takes payments now.',
      body: 'While no provider is on, the Upgrade page shows the request form instead of prices, if requests are allowed.',
    },
    'provider-mode': {
      label: 'Mode',
      tip: 'Test uses the provider’s sandbox; Live takes real payments.',
      body: 'Each mode has its own keys and prices at the provider.',
    },
    'credential-state': {
      label: 'Key',
      tip: 'Whether this key is set for the current mode, and when it was set.',
      body: 'Keys are stored in the Secrets Store and never shown again. Enter a new value to replace one.',
    },
    sync: {
      label: 'Sync to providers',
      tip: 'Creates or updates each price at the provider, in the mode it is in now.',
      body: 'Run it after adding or changing prices. Each price then shows whether it is synced.',
    },
    'add-price': {
      label: 'Add or change a price',
      tip: 'A tier’s price for a billing period and currency.',
      body: 'Saving the same tier, period and currency again changes that price. Sync it to the providers afterwards.',
    },
    'tier-prices': {
      label: 'Tier prices',
      tip: 'This tier’s prices, whether each is active, and how it is synced to each provider.',
      body: 'Only active prices are offered on the Upgrade page.',
    },
    'price-link': {
      label: 'Sync state',
      tip: 'Synced, Synced at an older amount, Sync failed, or Not synced, for one provider and mode.',
      body: 'Sync to providers fixes an older amount or a price that is not synced. If a sync failed, its error shows below the tag.',
    },
    subscriptions: {
      label: 'Subscriptions',
      tip: 'Subscriptions with their user, tier, provider, status, amount and when the period ends.',
      body: 'Filter by status, or show complimentary tiers given by admins. Open one for its payments and events.',
    },
    'subscription-status': {
      label: 'Subscription status',
      tip: 'Pending, Active, Past due, Canceled or Ended.',
      body: 'Pending waits for the first payment. Past due means a renewal failed and the provider is retrying. Canceled stops renewing, and the tier is held until the period ends. Ended means the tier is no longer given.',
    },
    details: {
      label: 'Details',
      tip: 'The subscription’s user, tier, provider, amount, dates and, for a complimentary tier, who granted it and why.',
      body: 'Payments and webhook events from the provider are listed below it.',
    },
    'payment-status': {
      label: 'Payment status',
      tip: 'Paid, Failed, Refunded or Partly refunded.',
      body: 'A paid payment has a receipt, and can be refunded from the subscription: in full, or in part where the provider allows it.',
    },
    'event-status': {
      label: 'Event status',
      tip: 'Queued, Processed, Ignored or Failed: what happened to a message from the provider.',
      body: 'Ignored means the event did not change anything here. A failed event is on the Errors page with a Retry. Event contents are not shown, because they can hold personal data.',
    },
    comp: {
      label: 'Complimentary subscription',
      tip: 'Give a user access to a tier without charging them.',
      body: 'Choose the tier, enter the reason and optionally set an end date. Access starts when you submit the form.',
    },
    refund: {
      label: 'Refund a payment',
      tip: 'Return the remaining refundable amount or enter a partial amount when available.',
      body: 'Enter a reason and review the amount before confirming. Confirmation queues the refund for processing.',
    },
    cancel: {
      label: 'Cancel subscription',
      tip: 'Stop the subscription at the end of the paid period, or now.',
      body: 'At the end of the period, renewal stops and they keep the tier until then. Now stops billing at once; a refund is a separate step. The status changes when the provider confirms.',
    },
    tax: {
      label: 'Tax & seller details',
      tip: 'The seller details shown on receipts.',
      body: 'They are needed when the provider is not the merchant of record. Changing them needs the billing manage permission.',
    },
    'user-billing': {
      label: 'Payments',
      tip: 'This user’s subscriptions and payments.',
      body: 'Open a subscription for its details. With the billing permission you can grant a complimentary tier here.',
    },
  },
};

export default payments;

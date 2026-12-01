// Cutover bridge Worker for the Cloudflare account move.
//
// After the cutover the source account's work queues stay paused with messages in them, and some of those messages
// are delayed (up to 12 h) where Cloudflare's backlog count cannot see them. This Worker replaces each source queue's
// consumer and sends every message it receives, unchanged, to the matching queue in the target account through the
// Queues REST API. A message is acknowledged only after the target accepted it, so nothing is dropped: a failed send
// is retried, and after the consumer's retries it lands in the queue's original dead-letter queue. A duplicate is
// harmless because every consumer is idempotent. Nothing logs message bodies.

const MAX_BATCH_BYTES = 200 * 1024;
const MAX_BATCH_COUNT = 100;

function base64(bytes) {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/** The REST form of one message. Every producer sends JSON (compatibility dates after 2024-03-18); bytes are kept as bytes. */
function restMessage(body) {
  if (body instanceof ArrayBuffer) return {body: base64(new Uint8Array(body)), content_type: 'bytes'};
  if (ArrayBuffer.isView(body)) return {body: base64(new Uint8Array(body.buffer, body.byteOffset, body.byteLength)), content_type: 'bytes'};
  return {body, content_type: 'json'};
}

/** Splits messages into REST batches under the 100-message and 256 KB limits. */
function chunks(items) {
  const out = [];
  let current = [];
  let size = 0;
  for (const item of items) {
    const bytes = JSON.stringify(item.rest).length + 16;
    if (current.length && (current.length >= MAX_BATCH_COUNT || size + bytes > MAX_BATCH_BYTES)) {
      out.push(current);
      current = [];
      size = 0;
    }
    current.push(item);
    size += bytes;
  }
  if (current.length) out.push(current);
  return out;
}

async function forward(batch, env) {
  const map = JSON.parse(env.BRIDGE_MAP ?? '{}');
  const target = map[batch.queue];
  if (typeof target !== 'string' || !/^[a-f0-9]{32}$/.test(target) || typeof env.TARGET_TOKEN !== 'string') {
    // Never acknowledged without a destination: kept for a corrected bridge.
    batch.retryAll({delaySeconds: 300});
    return {sent: 0, retried: batch.messages.length};
  }
  const url = `https://api.cloudflare.com/client/v4/accounts/${env.TARGET_ACCOUNT}/queues/${target}/messages/batch`;
  let sent = 0;
  let retried = 0;
  for (const group of chunks(batch.messages.map(message => ({message, rest: restMessage(message.body)})))) {
    let ok = false;
    try {
      const reply = await fetch(url, {
        method: 'POST',
        headers: {authorization: 'Bearer ' + env.TARGET_TOKEN, 'content-type': 'application/json'},
        body: JSON.stringify({messages: group.map(item => item.rest)}),
      });
      const data = await reply.json().catch(() => null);
      ok = reply.ok && data?.success === true;
    } catch {
      ok = false;
    }
    for (const {message} of group) {
      if (ok) message.ack();
      else message.retry({delaySeconds: 60});
    }
    if (ok) sent += group.length;
    else retried += group.length;
  }
  return {sent, retried};
}

export default {
  async queue(batch, env) {
    return forward(batch, env);
  },
};

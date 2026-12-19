import type { SocketModeReceiver } from '@slack/bolt';
import { record } from './config.ts';

// Socket Mode 3.0.1 reads payload.event.type before Bolt middleware runs.
// Wrap its bound listener once, before start(), including across reconnects.
export function guardSocketEvents(client: SocketModeReceiver['client']) {
  const listeners = client.listeners('ws_message');
  const dispatch = listeners[0];
  if (listeners.length !== 1 || !dispatch || typeof client['send'] !== 'function') {
    throw new Error('Unexpected Slack Socket Mode API. Check the installed SDK.');
  }
  client.off('ws_message', dispatch);
  client.on('ws_message', async (data: string | Uint8Array, binary: boolean) => {
    if (binary) return dispatch(data, binary);
    let frame: unknown;
    try {
      frame = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data));
    } catch {
      return dispatch(data, binary);
    }
    const envelope = record(frame);
    if (envelope.type !== 'events_api') return dispatch(data, binary);
    const type = record(record(envelope.payload).event).type;
    if (typeof type === 'string' && type.length) return dispatch(data, binary);

    console.warn('Ignoring Slack events_api envelope without event.type');
    const id = envelope.envelope_id;
    if (typeof id === 'string' && id.length) {
      // Same empty acknowledgement used by the SDK. Avoid redelivery loops.
      try { await client['send'](id); }
      catch { console.warn('Failed to acknowledge ignored Slack envelope'); }
    }
  });
}

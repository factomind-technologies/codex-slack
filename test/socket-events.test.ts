import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SocketModeReceiver } from '@slack/bolt';
import { guardSocketEvents } from '../src/socket-events.ts';

test('missing event is acknowledged without delivery, then normal dispatch continues', async () => {
  const { client } = new SocketModeReceiver({ appToken: 'xapp-test' });
  const sent: string[] = [];
  client['send'] = async (id: string) => { sent.push(id); };
  guardSocketEvents(client);
  const delivered: string[] = [];
  client.on('slack_event', ({ envelope_id }) => delivered.push(envelope_id));
  const receive = client.listeners('ws_message')[0]!;
  for (const payload of [{}, null, { event: null }, { event: {} }]) {
    await receive(JSON.stringify({ type: 'events_api', envelope_id: 'bad', payload }), false);
  }
  await receive(JSON.stringify({ type: 'events_api', payload: {} }), false);
  assert.deepEqual(sent, Array(4).fill('bad'));
  await receive(Buffer.from(JSON.stringify({ type: 'events_api', envelope_id: 'ok',
    payload: { event: { type: 'message' } } })), false);
  await receive(JSON.stringify({ type: 'interactive', envelope_id: 'action', payload: {} }), false);
  assert.deepEqual(delivered, ['ok', 'action']);
});

test('a failed acknowledgement does not reject the socket listener', async () => {
  const { client } = new SocketModeReceiver({ appToken: 'xapp-test' });
  client['send'] = async () => { throw new Error('disconnected'); };
  guardSocketEvents(client);
  await client.listeners('ws_message')[0]!(JSON.stringify({
    type: 'events_api', envelope_id: 'bad', payload: {},
  }), false);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createDeviceStates } from '../device-state.js';
import { monitorValvePositions } from '../valve-positions.js';

const KEY = '04-87-27-FF-FE-18-D8-D3';

function fakeClient() {
  const client = new EventEmitter();
  client.published = [];
  client.publishAsync = async (topic, payload, options) => {
    client.published.push({ topic, payload, retain: options?.retain });
  };
  client.subscribeAsync = async () => {};
  client.retained = (topic, payload) => client.emit('message', topic, Buffer.from(payload), { retain: true });
  return client;
}

const settle = () => new Promise(resolve => setImmediate(resolve));

test('a value is published as part of the device state object and removed again', async () => {
  const client = fakeClient(), states = createDeviceStates(client, 'ViLocal');
  await states.set(KEY, 'addr', '0x4947');
  await states.set(KEY, 'valve_position', { low: 100, high: 700 });
  await states.set(KEY, 'valve_position', undefined);
  await states.set(KEY, 'addr', undefined);
  assert.deepEqual(client.published.map(({ payload }) => payload), [
    '{"addr":"0x4947"}', '{"addr":"0x4947","valve_position":{"low":100,"high":700}}', '{"addr":"0x4947"}', ''
  ]);
  assert.ok(client.published.every(({ topic, retain }) => topic === `ViLocal/${KEY}/vilocal_state` && retain));
});

test('a retained state is restored without publishing it again', async () => {
  const client = fakeClient(), states = createDeviceStates(client, 'ViLocal'), restored = [];
  states.onRestore('addr', (deviceKey, addr) => restored.push([deviceKey, addr]));
  client.retained(`ViLocal/${KEY}/vilocal_state`, '{"addr":"0x4947"}');
  await settle();
  assert.deepEqual(restored, [[KEY, '0x4947']]);
  assert.equal(states.get(KEY, 'addr'), '0x4947');
  assert.deepEqual(client.published, []);
});

test('a value set before the retained state arrived wins, and the merged state is published', async () => {
  const client = fakeClient(), states = createDeviceStates(client, 'ViLocal');
  await states.set(KEY, 'addr', '0x1234');
  client.retained(`ViLocal/${KEY}/vilocal_state`, '{"addr":"0x4947","valve_position":{"low":100,"high":700}}');
  await settle();
  assert.equal(states.get(KEY, 'addr'), '0x1234');
  assert.equal(client.published.at(-1).payload, '{"addr":"0x1234","valve_position":{"low":100,"high":700}}');
});

test('live and non-state messages are ignored', async () => {
  const client = fakeClient(), states = createDeviceStates(client, 'ViLocal'), restored = [];
  states.onRestore('addr', (...args) => restored.push(args));
  client.emit('message', `ViLocal/${KEY}/vilocal_state`, Buffer.from('{"addr":"0x4947"}'), { retain: false });
  client.retained(`ViLocal/${KEY}/0x0201/0x0012`, '2000');
  client.retained(`ViLocal/${KEY}/vilocal_state`, 'not json');
  await settle();
  assert.deepEqual(restored, []);
});

test('a valve range retained by ViLocal 3.10 moves into the state object', async () => {
  const client = fakeClient(), states = createDeviceStates(client, 'ViLocal'), restored = [];
  states.onRestore('valve_position', (deviceKey, range) => restored.push([deviceKey, range]));
  client.retained(`ViLocal/${KEY}/valve_position/attributes`, '{"low":100,"high":700}');
  await settle();
  assert.deepEqual(restored, [[KEY, { low: 100, high: 700 }]]);
  assert.deepEqual(client.published, [
    { topic: `ViLocal/${KEY}/vilocal_state`, payload: '{"valve_position":{"low":100,"high":700}}', retain: true },
    { topic: `ViLocal/${KEY}/valve_position/attributes`, payload: '', retain: true }
  ]);
});

test('the valve positions keep their range in the state object next to the address', async () => {
  const client = fakeClient(), states = createDeviceStates(client, 'ViLocal');
  const valvePositions = monitorValvePositions(states);
  await states.set(KEY, 'addr', '0x4947');
  for (const [attrId, value] of [[0x4009, 100], [0x4008, 120], [0x4009, 650]]) {
    await valvePositions.update(KEY, attrId, value);
  }
  assert.deepEqual(JSON.parse(client.published.at(-1).payload), { addr: '0x4947', valve_position: { low: 100, high: 650 } });
  // only the range changes are published, the readings themselves are zbtk's
  assert.ok(client.published.every(({ topic }) => topic.endsWith('/vilocal_state')));
});

test('a retained valve range is restored, so a reading inside it leaves the state unchanged', async () => {
  const client = fakeClient(), states = createDeviceStates(client, 'ViLocal');
  const valvePositions = monitorValvePositions(states);
  client.retained(`ViLocal/${KEY}/vilocal_state`, '{"addr":"0x4947","valve_position":{"low":100,"high":650}}');
  await settle();
  await valvePositions.flush();
  await valvePositions.update(KEY, 0x4008, 300);
  // a reading inside the restored range changes nothing in the state
  assert.deepEqual(client.published, []);
});

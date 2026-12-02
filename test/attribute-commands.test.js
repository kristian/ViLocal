import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attributeCommand, startAttributePolling } from '../attribute-commands.js';

// ZCL headers: frame control, [manufacturer code], sequence number, command ID, then the attribute record

test('a write uses Write Attributes with default responses disabled, as before', () => {
  assert.equal(attributeCommand('write', 0x0201, 0x0012, 0x42, 2000).payload, '10' + '42' + '02' + '1200' + '29' + 'd007');
});

test('a write without response uses Write Attributes No Response', () => {
  assert.equal(attributeCommand('write', 0x0201, 0x0012, 0x42, 2000, { noResponse: true }).payload, '10' + '42' + '05' + '1200' + '29' + 'd007');
});

test('a manufacturer-specific write without response also disables default responses', () => {
  const value = { type: 0x10, value: true };
  assert.equal(attributeCommand('write', 0x0201, 0x4003, 7, value, { mfgCode: 0x1221 }).payload, '04' + '2112' + '07' + '02' + '0340' + '10' + '01');
  assert.equal(attributeCommand('write', 0x0201, 0x4003, 7, value, { mfgCode: 0x1221, noResponse: true }).payload, '14' + '2112' + '07' + '05' + '0340' + '10' + '01');
});

test('noResponse does not change a read', () => {
  assert.equal(attributeCommand('read', 0x0201, 0x0012, 5, undefined, { noResponse: true }).payload, '10' + '05' + '00' + '1200');
});

// --- startAttributePolling ---
function polling(t, devices, { intervalSeconds = 3, read } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reads = [], logs = [];
  const stop = startAttributePolling({
    intervalSeconds, devices: () => devices, read: read ?? (device => reads.push(device)), log: line => logs.push(line)
  });
  t.after(stop);
  return { reads, logs, stop };
}

test('polling reads each device once per interval, one at a time, spread evenly', t => {
  const { reads } = polling(t, ['a', 'b', 'c']);
  assert.deepEqual(reads, ['a']); // the first read right away
  t.mock.timers.tick(999);
  assert.deepEqual(reads, ['a']);
  t.mock.timers.tick(1);
  assert.deepEqual(reads, ['a', 'b']);
  t.mock.timers.tick(1000);
  assert.deepEqual(reads, ['a', 'b', 'c']);
  t.mock.timers.tick(1000); // (mock timers only fire timers set before a tick, so one step per read)
  assert.deepEqual(reads, ['a', 'b', 'c', 'a']); // the next round
});

test('polling asks for the devices each round, so new ones join the next round', t => {
  const devices = [];
  const { reads } = polling(t, devices);
  assert.deepEqual(reads, []); // none known yet: look again after a full interval
  devices.push('a');
  t.mock.timers.tick(2999);
  assert.deepEqual(reads, []);
  t.mock.timers.tick(1);
  assert.deepEqual(reads, ['a']);
  devices.push('b');
  t.mock.timers.tick(3000); // the round of one device ends; the new round has two
  assert.deepEqual(reads, ['a', 'a']);
  t.mock.timers.tick(1500);
  assert.deepEqual(reads, ['a', 'a', 'b']);
});

test('a failed read is logged and polling continues; stop ends it', async t => {
  const reads = [];
  const { logs, stop } = polling(t, ['a', 'b'], {
    read: device => {
      reads.push(device);
      if (device === 'a') {
        throw new Error('no route');
      }
    }
  });
  await Promise.resolve(); // the rejection is logged asynchronously
  assert.deepEqual(logs, ['Could not poll an attribute: no route']);
  t.mock.timers.tick(1500);
  assert.deepEqual(reads, ['a', 'b']);
  stop();
  for (let step = 0; step < 10; step++) {
    t.mock.timers.tick(1500);
  }
  assert.deepEqual(reads, ['a', 'b']);
});

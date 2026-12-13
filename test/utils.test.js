import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareHex, fromHex, toHex } from '../utils.js';

test('hex values use the 0x prefix', () => {
  assert.equal(toHex(Buffer.from([0xf6, 0x2c])), '0xF62C');
  assert.equal(toHex(Buffer.from([0x2c, 0xf6]), /* reverse=*/true), '0xF62C');
  assert.deepEqual(fromHex('0x0201'), Buffer.from([0x02, 0x01]));
  assert.deepEqual(fromHex('0xF62C', /* reverse=*/true), Buffer.from([0x2c, 0xf6]));
  assert.deepEqual(fromHex('28-DB-A7-FF-FE-23-C0-0E'), Buffer.from('28dba7fffe23c00e', 'hex'));
});

test('hex values compare regardless of case, as strings or Buffers', () => {
  assert.equal(compareHex('0xF62C', '0xf62c'), 0);
  assert.equal(compareHex(Buffer.from([0xf6, 0x2c]), '0xf62c'), 0);
  assert.notEqual(compareHex(Buffer.from([0xf6, 0x2c]), '0x4947'), 0);
});

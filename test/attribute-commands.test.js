import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attributeCommand } from '../attribute-commands.js';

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

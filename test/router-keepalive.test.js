import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { encodePacket } from 'ember-router';
import { parse } from 'zbtk/parse';
import { keepaliveReports, parseKeepaliveSeconds, startKeepalive } from '../router-keepalive.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('the keepalive is a Basic report and a manufacturer-specific Identify report, defaults disabled', () => {
  const [basic, identify] = keepaliveReports(5);
  assert.equal(basic.clusterId, 0x0000);
  assert.equal(identify.clusterId, 0x0003);

  const basicZcl = parse(Buffer.from(basic.payload, 'hex'), 'zbee_zcl');
  assert.equal(basic.payload.slice(0, 6), '18050a'); // server to client, default response disabled, sequence 5, Report Attributes
  assert.deepEqual(basicZcl.attrs.map(attr => [attr.id.readUInt16LE(0), attr.value]), [
    [0x0001, 1], [0x0003, 0], [0x0005, 'Zigbee Router'], [0x0007, 4], [0x0004, 'Generic'], [0x0000, 8], [0xfffd, 2]
  ]);

  const identifyZcl = parse(Buffer.from(identify.payload, 'hex'), 'zbee_zcl');
  assert.equal(identify.payload.slice(0, 10), '1c2112060a'); // manufacturer-specific (0x1221), sequence 6, Report Attributes
  assert.deepEqual(identifyZcl.attrs.map(attr => [attr.id.readUInt16LE(0), attr.value]), [[0x4000, false]]);
});

test('run as a script, it writes both reports encoded for Ember Router (importing it, as this test does, runs nothing)', () => {
  const script = fileURLToPath(new URL('../router-keepalive.js', import.meta.url));
  assert.deepEqual(execFileSync(process.execPath, [script, '5']),
    Buffer.concat(keepaliveReports(5).map(({ clusterId, payload }) => encodePacket({ destination: 0, clusterId, payload }))));
  const invalid = spawnSync(process.execPath, [script, '256'], { encoding: 'utf8' });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /Expected a ZCL sequence number from 0 to 255/);
});

test('importing it from an entry point started without its extension (`node index`) runs nothing and does not fail', async () => {
  const script = fileURLToPath(new URL('../router-keepalive.js', import.meta.url));
  const dir = await mkdtemp(join(tmpdir(), 'vilocal-'));
  await writeFile(join(dir, 'entry.js'), `import(${JSON.stringify(pathToFileURL(script).href)}).then(() => console.log('imported'));\n`);
  const run = spawnSync(process.execPath, [join(dir, 'entry'), '5'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, 'imported\n');
});

test('the Identify report takes the next sequence number unless given one', () => {
  assert.equal(keepaliveReports(255)[1].payload.slice(6, 8), '00');
  assert.equal(keepaliveReports(7, 42)[1].payload.slice(6, 8), '2a');
});

test('parseKeepaliveSeconds accepts a positive whole number of seconds that setInterval supports', () => {
  assert.equal(parseKeepaliveSeconds(undefined), undefined);
  assert.equal(parseKeepaliveSeconds(''), undefined);
  assert.equal(parseKeepaliveSeconds('900'), 900);
  assert.equal(parseKeepaliveSeconds('2147483'), 2147483); // the longest setInterval delay, 2^31 - 1 ms
  for (const invalid of ['0', '-60', '1.5', 'abc', '15m', '2147484', '2400000']) {
    assert.throws(() => parseKeepaliveSeconds(invalid), TypeError, invalid);
  }
});

test('startKeepalive sends at once and then every interval until stopped, logging failures', async () => {
  let sends = 0;
  const logs = [];
  const stop = startKeepalive({
    intervalSeconds: 0.02,
    send: async () => {
      if (++sends === 2) {
        throw new Error('transport closed');
      }
    },
    log: line => logs.push(line)
  });
  assert.equal(sends, 1);
  await sleep(90);
  stop();
  const stoppedAt = sends;
  assert.ok(stoppedAt >= 3, `only ${stoppedAt} keepalives`);
  assert.deepEqual(logs, ['Could not send the router keepalive: transport closed']);
  await sleep(60);
  assert.equal(sends, stoppedAt);
});

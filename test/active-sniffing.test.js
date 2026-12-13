import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Buffer } from 'node:buffer';
import { parse } from 'zbtk/parse';
import { serialize } from 'zbtk/serialize';
import getPacketType from 'zbtk/type';
import { pk } from 'zbtk/crypto';
import {
  NVM3KEY_STACK_APS_FRAME_COUNTER as APS, NVM3KEY_STACK_NODE_DATA as NODE_DATA, NVM3KEY_STACK_NONCE_COUNTER as NONCE,
  NVM3KEY_STACK_RESTORED_EUI64 as RESTORED_EUI64, parseTokens, serializeTokens, tokenData
} from 'ember-router/tokens';
import { createCoordinatorResponder } from 'ember-router/coordinator-requests';
import {
  readIdentity, zclFromPayload, buildFrame, buildLinkStatus, createActiveSniffer, formatShortAddr
} from '../active-sniffing.js';

// --- synthetic token backup (no real network values) ---
const SRC64 = Buffer.from('0011223344556677', 'hex');          // on-wire EUI-64
const PAN = Buffer.from([0xcd, 0xef]);                          // on-wire PAN id
const NODEID = Buffer.from([0xaa, 0xbb]);                       // on-wire short address
const TEST_KEY = Buffer.alloc(16, 0x11);                        // synthetic network key

function record(key, data) {
  const head = Buffer.alloc(6);
  head.writeUInt32LE(key >>> 0, 0);
  head[4] = data.length; // size
  head[5] = 1;           // arraySize
  return Buffer.concat([head, data]);
}

function backupHex({ nonce = 1000, aps = 5 } = {}) {
  const nodeData = Buffer.concat([PAN, Buffer.from([0x05, 0x0f, 0x02, 0x02]), NODEID, Buffer.from('a1a2a3a4a5a6a7a8', 'hex')]);
  const nonceBuf = Buffer.alloc(4); nonceBuf.writeUInt32LE(nonce);
  const apsBuf = Buffer.alloc(4); apsBuf.writeUInt32LE(aps);
  const blob = Buffer.concat([
    Buffer.from([4]),
    record(NODE_DATA, nodeData),
    record(RESTORED_EUI64, SRC64),
    record(NONCE, nonceBuf),
    record(APS, apsBuf)
  ]);
  return blob.toString('hex');
}

// a ZCL "write Occupied Heating Setpoint = 20.00 C" payload, as attribute-commands.js produces
const SETPOINT_ZCL = '10420212002' + '9d007'; // 10 42 02 1200 29 d007

test('readIdentity reads the identity from the supplied token backup, nothing hardcoded', () => {
  const id = readIdentity(parseTokens(backupHex()));
  assert.equal(id.src64.toString('hex'), '0011223344556677');
  assert.equal(id.src16.toString('hex'), 'aabb');
  assert.equal(id.panId.toString('hex'), 'cdef');
  assert.equal(id.channel, 0x0f);
});

test('readIdentity refuses a token backup whose tokens hold no data', () => {
  const empty = parseTokens(backupHex()).map(token => ({ ...token, arraySize: 0, data: Buffer.alloc(0) }));
  assert.throws(() => readIdentity(empty), /Token backup holds no data for NVM3 key 0x0001ee64\./);
});

test('buildFrame produces a valid NWK-secured setpoint frame that decrypts', () => {
  const id = readIdentity(parseTokens(backupHex()));
  const frame = buildFrame({
    identity: id, dst16: Buffer.from([0x12, 0x34]), zcl: zclFromPayload(SETPOINT_ZCL),
    cluster: 0x0201, profile: 260, networkKey: TEST_KEY,
    nwkCounter: 7266, apsCounter: 3, macSeqNo: 0x55, nwkSeqNo: 0x66, destinationEndpoint: 1
  });
  assert.ok(frame.length > 3 && frame.length <= 122, `length ${frame.length} out of mfglib bounds`);

  pk(TEST_KEY);
  const p = parse(frame, 'wpan');
  assert.equal(p.src16.toString('hex'), 'aabb');
  assert.equal(p.dst16.toString('hex'), '1234');
  assert.equal(p.zbee_nwk.sec.src64.toString('hex'), '0011223344556677');
  assert.equal(p.zbee_nwk.sec.counter, 7266);
  const aps = p.zbee_nwk.zbee_aps;
  assert.equal(aps.cluster.readUInt16LE(0), 0x0201);
  assert.equal(aps.profile.readUInt16LE(0), 260);
  const zcl = aps.zbee_zcl; // decrypted => present
  assert.ok(zcl, 'frame did not decrypt / ZCL missing');
  assert.equal(zcl.cmd.id[0], 0x02); // Write Attributes
  assert.equal(zcl.attrs[0].id.readUInt16LE(0), 0x0012);
  assert.equal(zcl.attrs[0].value, 2000);
});

// A token of 7266 continues at the NWK frame counter (7266 + 1) * 0x1000, as the firmware does after a boot.
const START = (7266 + 1) * 0x1000; // 29765632

test('createActiveSniffer continues the counter like the firmware and persists it, never reusing one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vilocal-'));
  const file = join(dir, 'tokens.nvm3');
  await writeFile(file, backupHex({ nonce: 7266, aps: 3 }));

  const sniffer = await createActiveSniffer({ tokenFile: file, networkKey: TEST_KEY });
  const addr = Buffer.from([0x34, 0x12]); // findDeviceAddr form (reverse of on-wire 0x1234)
  const first = await sniffer.build({ addr, payload: SETPOINT_ZCL, cluster: 0x0201 });
  const second = await sniffer.build({ addr, payload: SETPOINT_ZCL, cluster: 0x0201 });

  assert.equal(first.nwkCounter, START);
  assert.equal(second.nwkCounter, START + 1);
  pk(TEST_KEY);
  assert.equal(parse(first.frame, 'wpan').zbee_nwk.sec.counter, START);
  assert.equal(parse(second.frame, 'wpan').zbee_nwk.sec.counter, START + 1);

  // the block of the counters in use is persisted back into the same file
  const persisted = parseTokens(await readFile(file, 'utf8'));
  assert.equal(readIdentity(persisted).src16.toString('hex'), 'aabb'); // identity untouched
  assert.equal(tokenData(persisted, NONCE).readUInt32LE(0), 7267);
  const reopened = await createActiveSniffer({ tokenFile: file, networkKey: TEST_KEY });
  const third = await reopened.build({ addr, payload: SETPOINT_ZCL, cluster: 0x0201 });
  assert.equal(third.nwkCounter, (7267 + 1) * 0x1000); // the next block: skipped counters, none reused
});

// --- next hop (parent of sleepy end devices) and capture trace ---
async function freshSniffer({ nonce = 7266, aps = 3 } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'vilocal-'));
  const file = join(dir, 'tokens.nvm3');
  await writeFile(file, backupHex({ nonce, aps }));
  return { file, sniffer: await createActiveSniffer({ tokenFile: file, networkKey: TEST_KEY }) };
}

const CHILD = Buffer.from([0x34, 0x12]);         // on-wire 0x1234, a sleepy end device
const PARENT = Buffer.from([0x78, 0x56]);        // on-wire 0x5678, its parent router
const CHILD_ADDR = Buffer.from(CHILD).reverse(); // findDeviceAddr form
const poll = { type: 'WPAN_CMD_DATA_REQ', packet: { seq_no: 1, src16: CHILD, dst16: PARENT, cmd: { id: Buffer.from([0x04]) } } };

test('formatShortAddr shows on-wire short addresses like Wireshark', () => {
  assert.equal(formatShortAddr(Buffer.from([0x34, 0x12])), '0x1234');
});

test('buildFrame addresses the MAC next hop separately from the NWK destination', () => {
  pk(TEST_KEY);
  const p = parse(buildFrame({
    identity: readIdentity(parseTokens(backupHex())), dst16: CHILD, nextHop: PARENT, zcl: zclFromPayload(SETPOINT_ZCL),
    cluster: 0x0201, profile: 260, networkKey: TEST_KEY, nwkCounter: 1, apsCounter: 1, macSeqNo: 1, nwkSeqNo: 1
  }), 'wpan');
  assert.equal(p.dst16.toString('hex'), '7856');        // MAC: parent
  assert.equal(p.zbee_nwk.dst.toString('hex'), '3412'); // NWK: the device itself
  assert.equal(p.zbee_nwk.src.toString('hex'), 'aabb');
  assert.ok(p.zbee_nwk.zbee_aps.zbee_zcl, 'frame did not decrypt');
});

test('without a captured poll, a device is addressed directly', async () => {
  const { sniffer } = await freshSniffer();
  const built = await sniffer.build({ addr: CHILD_ADDR, payload: SETPOINT_ZCL, cluster: 0x0201 });
  assert.equal(built.viaParent, false);
  assert.equal(built.nextHop.toString('hex'), '3412');
  assert.equal(parse(built.frame, 'wpan').dst16.toString('hex'), '3412');
});

test('a sleepy end device is reached through the parent it polls, and a parent change is followed', async () => {
  const { sniffer } = await freshSniffer();
  assert.equal(sniffer.observe(poll), undefined);
  const built = await sniffer.build({ addr: CHILD_ADDR, payload: SETPOINT_ZCL, cluster: 0x0201 });
  assert.equal(built.viaParent, true);
  pk(TEST_KEY);
  const p = parse(built.frame, 'wpan');
  assert.equal(p.dst16.toString('hex'), '7856');
  assert.equal(p.zbee_nwk.dst.toString('hex'), '3412');
  assert.equal(p.seq_no, built.macSeqNo);
  assert.equal(p.zbee_nwk.seqno, built.nwkSeqNo);

  const newParent = Buffer.from([0xbc, 0x9a]);
  sniffer.observe({ ...poll, packet: { ...poll.packet, dst16: newParent } });
  const rebuilt = await sniffer.build({ addr: CHILD_ADDR, payload: SETPOINT_ZCL, cluster: 0x0201 });
  assert.equal(rebuilt.nextHop.toString('hex'), 'bc9a');
});

test('observe reports a MAC ACK with the frame MAC sequence number once, and only shortly after the send', async () => {
  const { sniffer } = await freshSniffer();
  sniffer.observe(poll);
  const built = await sniffer.build({ addr: CHILD_ADDR, payload: SETPOINT_ZCL, cluster: 0x0201 }, 1_000);
  const ack = seq => ({ type: 'WPAN_ACK', packet: { seq_no: seq } });
  assert.equal(sniffer.observe(ack((built.macSeqNo + 1) & 0xff), 1_100), undefined); // someone else's ACK
  assert.equal(sniffer.observe(ack(built.macSeqNo), 1_100),
    `Active sniffing: frame with NWK frame counter 29765632: captured a MAC ACK with its MAC sequence number ${built.macSeqNo} (next hop 0x5678 likely received it)`);
  assert.equal(sniffer.observe(ack(built.macSeqNo), 1_200), undefined); // already reported

  const late = await sniffer.build({ addr: CHILD_ADDR, payload: SETPOINT_ZCL, cluster: 0x0201 }, 10_000);
  assert.equal(sniffer.observe(ack(late.macSeqNo), 13_000), undefined); // outside the ACK window
});

test('observe reports the parent relaying the frame to the device, matched by NWK source and sequence number', async () => {
  const { sniffer } = await freshSniffer();
  sniffer.observe(poll);
  const built = await sniffer.build({ addr: CHILD_ADDR, payload: SETPOINT_ZCL, cluster: 0x0201 }, 1_000);
  const relay = seqno => ({
    type: 'NWK_DATA',
    packet: { seq_no: 9, src16: PARENT, dst16: CHILD, zbee_nwk: { src: Buffer.from([0xaa, 0xbb]), dst: CHILD, seqno } }
  });
  assert.equal(sniffer.observe(relay((built.nwkSeqNo + 1) & 0xff), 5_000), undefined);
  assert.equal(sniffer.observe(relay(built.nwkSeqNo), 5_000),
    'Active sniffing: frame with NWK frame counter 29765632: relayed by 0x5678 to 0x1234 (the next hop accepted its network security)');
  assert.equal(sniffer.observe(relay(built.nwkSeqNo), 5_100), undefined);
});

const US = Buffer.from([0xaa, 0xbb]); // the synthetic adapter's on-wire short address
const toUs = (type, { macSrc = PARENT, macDst = US, src = CHILD, seqno = 7, ...nwk } = {}) =>
  ({ type, packet: { seq_no: 3, src16: macSrc, dst16: macDst, zbee_nwk: { src, dst: US, seqno, ...nwk } } });

test('observe reports frames addressed to this adapter after a send, and ignores traffic when nothing was sent', async () => {
  const { sniffer } = await freshSniffer();
  const apsAck = counter => toUs('APS_ACK', { zbee_aps: { counter } });
  assert.equal(sniffer.observe(apsAck(3), 0), undefined); // nothing submitted yet
  const { apsCounter } = await sniffer.build({ addr: CHILD_ADDR, payload: SETPOINT_ZCL, cluster: 0x0201 }, 1_000);
  assert.equal(sniffer.observe(apsAck(apsCounter), 2_000),
    `Active sniffing: frame with NWK frame counter 29765632: captured APS_ACK from 0x1234 addressed to this adapter 0xbbaa: APS counter ${apsCounter} (MAC 0x5678 -> 0xbbaa)`);
  assert.equal(sniffer.observe(toUs('APS_ACK', { seqno: 8 }), 1_000 + 61_000), undefined); // trace window over
});

test('observe decodes the Write Attributes Response status and matches it by ZCL sequence number', async () => {
  const { sniffer } = await freshSniffer();
  await sniffer.build({ addr: CHILD_ADDR, payload: SETPOINT_ZCL, cluster: 0x0201 }, 1_000); // ZCL sequence number 0x42
  const writeRsp = (status, tsn, seqno) => toUs('ZCL_CMD_WRITE_ATTR_RSP', {
    seqno, zbee_aps: { counter: 9, zbee_zcl: { cmd: { tsn, id: Buffer.from([0x04]) }, status: Buffer.from([status]) } }
  });
  assert.equal(sniffer.observe(writeRsp(0x00, 0x42, 10), 2_000),
    'Active sniffing: frame with NWK frame counter 29765632: captured ZCL_CMD_WRITE_ATTR_RSP from 0x1234 addressed to this adapter 0xbbaa: write status 0x00 (SUCCESS), ZCL sequence number 66 (MAC 0x5678 -> 0xbbaa)');
  assert.equal(sniffer.observe(writeRsp(0x88, 0x43, 11), 2_000), // not our sequence number: reported without a frame label
    'Active sniffing: captured ZCL_CMD_WRITE_ATTR_RSP from 0x1234 addressed to this adapter 0xbbaa: write status 0x88 (READ_ONLY), ZCL sequence number 67 (MAC 0x5678 -> 0xbbaa)');
});

test('observe decodes a Network Status for the destination of a sent frame', async () => {
  const { sniffer } = await freshSniffer();
  await sniffer.build({ addr: CHILD_ADDR, payload: SETPOINT_ZCL, cluster: 0x0201 }, 1_000);
  const status = toUs('NWK_CMD_NWK_STATUS', { src: PARENT, cmd: { id: Buffer.from([0x03]), status: Buffer.from([0x06]), route: { dest: CHILD } } });
  assert.equal(sniffer.observe(status, 9_000),
    'Active sniffing: frame with NWK frame counter 29765632: captured NWK_CMD_NWK_STATUS from 0x5678 addressed to this adapter 0xbbaa: network status 0x06 (indirect transaction expiry) for 0x1234 (MAC 0x5678 -> 0xbbaa)');
});

test('observe decodes replies as zbtk actually parses them from the capture', async () => {
  const { sniffer } = await freshSniffer();
  await sniffer.build({ addr: CHILD_ADDR, payload: SETPOINT_ZCL, cluster: 0x0201 }, 1_000);
  pk(TEST_KEY);
  const child = { src16: CHILD, src64: Buffer.from('8877665544332211', 'hex'), panId: PAN };
  // the device's NWK-secured Write Attributes Response (TSN 0x42, SUCCESS) as its parent relays it to us
  const writeRsp = parse(buildFrame({
    identity: child, dst16: US, nextHop: US, zcl: zclFromPayload('18420400'), cluster: 0x0201, profile: 260,
    networkKey: TEST_KEY, nwkCounter: 5, apsCounter: 9, macSeqNo: 1, nwkSeqNo: 2
  }), 'wpan');
  assert.equal(sniffer.observe({ packet: writeRsp, type: getPacketType(writeRsp) }, 2_000),
    'Active sniffing: frame with NWK frame counter 29765632: captured ZCL_CMD_WRITE_ATTR_RSP from 0x1234 addressed to this adapter 0xbbaa: write status 0x00 (SUCCESS), ZCL sequence number 66 (MAC 0x1234 -> 0xbbaa)');

  // a NWK-secured Network Status command (indirect transaction expiry for the device)
  const nwkStatus = parse(serialize({ ...writeRsp, zbee_nwk: {
    ...writeRsp.zbee_nwk, fcf: Buffer.from([0x09, 0x02]), fc: { ...writeRsp.zbee_nwk.fc, type: 1 }, seqno: 3, zbee_aps: undefined,
    cmd: { id: Buffer.from([0x03]), status: Buffer.from([0x06]), route: { dest: CHILD } }
  } }, 'wpan', { networkKey: TEST_KEY }), 'wpan');
  assert.match(sniffer.observe({ packet: nwkStatus, type: getPacketType(nwkStatus) }, 2_000),
    /NWK frame counter 29765632: captured NWK_CMD_NWK_STATUS from 0x1234 addressed to this adapter 0xbbaa: network status 0x06 \(indirect transaction expiry\) for 0x1234/);
});

test('observe reports a frame addressed to this adapter once, however often it is retransmitted or relayed', async () => {
  const { sniffer } = await freshSniffer();
  await sniffer.build({ addr: CHILD_ADDR, payload: SETPOINT_ZCL, cluster: 0x0201 }, 1_000);
  const status = hop => toUs('NWK_CMD_NWK_STATUS', { ...hop, src: PARENT, seqno: 20, cmd: { id: Buffer.from([0x03]), status: Buffer.from([0x05]) } });
  assert.ok(sniffer.observe(status({ macSrc: PARENT, macDst: Buffer.from([0x00, 0x00]) }), 2_000));
  assert.equal(sniffer.observe(status({ macSrc: Buffer.from([0x00, 0x00]) }), 2_100), undefined); // relayed by the coordinator
  assert.equal(sniffer.observe(status({ macSrc: Buffer.from([0x00, 0x00]) }), 2_200), undefined); // MAC retry
  assert.ok(sniffer.observe(toUs('NWK_CMD_NWK_STATUS', { src: PARENT, seqno: 21 }), 2_300)); // a new frame is reported
});

test('observe reports the destination\'s first poll after the next hop acknowledged the frame', async () => {
  const { sniffer } = await freshSniffer();
  sniffer.observe(poll, 500);
  const built = await sniffer.build({ addr: CHILD_ADDR, payload: SETPOINT_ZCL, cluster: 0x0201 }, 1_000);
  assert.equal(built.lastPollMs, 500);
  assert.equal(sniffer.observe(poll, 1_010), undefined); // before the parent acknowledged it, the frame cannot be pending yet
  sniffer.observe({ type: 'WPAN_ACK', packet: { seq_no: built.macSeqNo } }, 1_050);
  assert.equal(sniffer.observe(poll, 3_500),
    'Active sniffing: frame with NWK frame counter 29765632: 0x1234 polled 0x5678 2.5 s after it was built');
  assert.equal(sniffer.observe(poll, 4_500), undefined); // only the first poll
});

test('polls are attributed to queued frames oldest first, as the parent delivers them', async () => {
  const { sniffer } = await freshSniffer();
  sniffer.observe(poll, 0);
  const frames = [];
  for (const at of [1_000, 2_000, 3_000]) {
    const built = await sniffer.build({ addr: CHILD_ADDR, payload: SETPOINT_ZCL, cluster: 0x0201 }, at);
    sniffer.observe({ type: 'WPAN_ACK', packet: { seq_no: built.macSeqNo } }, at + 10);
    frames.push(built);
  }
  assert.match(sniffer.observe(poll, 3_100), /NWK frame counter 29765632: 0x1234 polled/);
  assert.match(sniffer.observe(poll, 3_150), /NWK frame counter 29765633: 0x1234 polled/);
  assert.match(sniffer.observe(poll, 3_200), /NWK frame counter 29765634: 0x1234 polled/);
  assert.equal(frames.length, 3);
});

// --- send(): transmit, follow delivery, resend ---
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate, what, ms = 2_000) {
  for (const end = Date.now() + ms; !predicate();) {
    assert.ok(Date.now() < end, `timed out waiting for ${what}`);
    await sleep(5);
  }
}

async function sendingSniffer({ deliveryTimeoutMs = 10_000, nonce = 7266, aps = 3, readAfterWrite } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'vilocal-'));
  const file = join(dir, 'tokens.nvm3');
  await writeFile(file, backupHex({ nonce, aps }));
  const sent = [], logs = [];
  const sniffer = await createActiveSniffer({
    tokenFile: file, networkKey: TEST_KEY, deliveryTimeoutMs, readAfterWrite,
    transmit: (frame, info) => sent.push({ ...info, frame }), log: { info: line => logs.push(line), warn: line => logs.push(line) }
  });
  return { file, sniffer, sent, logs };
}
const SEND = { addr: CHILD_ADDR, payload: SETPOINT_ZCL, cluster: 0x0201, label: '0x0201/0x0012 for the test device' };
const nwkStatus = (code, seqno = 30) => toUs('NWK_CMD_NWK_STATUS', { src: PARENT, seqno, cmd: { id: Buffer.from([0x03]), status: Buffer.from([code]), route: { dest: CHILD } } });
const relayOf = info => ({ type: 'NWK_DATA', packet: { seq_no: 9, src16: info.nextHop, dst16: CHILD, zbee_nwk: { src: US, dst: CHILD, seqno: info.nwkSeqNo } } });

test('send transmits once and a relay settles it: no resend', async () => {
  const { sniffer, sent, logs } = await sendingSniffer({ deliveryTimeoutMs: 30 });
  sniffer.observe(poll);
  const first = await sniffer.send(SEND);
  assert.equal(sent.length, 1);
  assert.equal(first.attempt, 1);
  assert.equal(first.label, SEND.label);
  assert.match(sniffer.observe(relayOf(first)), /relayed by 0x5678 to 0x1234/);
  await sleep(100);
  assert.equal(sent.length, 1);
  assert.deepEqual(logs, []);
});

test('a write response settles a send, even one rejecting the write', async () => {
  for (const status of [0x00, 0x88]) {
    const { sniffer, sent } = await sendingSniffer({ deliveryTimeoutMs: 30 });
    await sniffer.send(SEND);
    sniffer.observe(toUs('ZCL_CMD_WRITE_ATTR_RSP', { zbee_aps: { zbee_zcl: { cmd: { tsn: 0x42, id: Buffer.from([0x04]) }, status: Buffer.from([status]) } } }));
    await sleep(100);
    assert.equal(sent.length, 1, `resent after write status ${status}`);
  }
});

test('an indirect transaction expiry resends with a new NWK frame counter, the same APS counter and ZCL payload, via the current parent', async () => {
  const { file, sniffer, sent, logs } = await sendingSniffer();
  sniffer.observe(poll);
  const first = await sniffer.send(SEND);
  const newParent = Buffer.from([0xbc, 0x9a]);
  sniffer.observe({ ...poll, packet: { ...poll.packet, dst16: newParent } }); // the device moved to another parent meanwhile

  assert.match(sniffer.observe(nwkStatus(0x06)), /NWK frame counter 29765632: captured NWK_CMD_NWK_STATUS .*network status 0x06 \(indirect transaction expiry\) for 0x1234/);
  await until(() => sent.length === 2, 'the resend');
  const second = sent[1];
  assert.equal(second.attempt, 2);
  assert.equal(second.attempts, 3);
  assert.equal(second.nwkCounter, first.nwkCounter + 1);
  assert.equal(second.apsCounter, first.apsCounter);
  assert.equal(second.nextHop.toString('hex'), 'bc9a');
  assert.deepEqual(logs, ['Active sniffing: resending 0x0201/0x0012 for the test device (attempt 2 of 3) after network status 0x06 (indirect transaction expiry)']);

  pk(TEST_KEY);
  const [a, b] = [first, second].map(info => parse(info.frame, 'wpan'));
  assert.equal(b.zbee_nwk.sec.counter, a.zbee_nwk.sec.counter + 1);
  assert.equal(b.zbee_nwk.zbee_aps.counter, a.zbee_nwk.zbee_aps.counter);
  assert.equal(b.zbee_nwk.zbee_aps.zbee_zcl.cmd.tsn, a.zbee_nwk.zbee_aps.zbee_zcl.cmd.tsn);
  assert.notEqual(b.seq_no, a.seq_no);
  assert.notEqual(b.zbee_nwk.seqno, a.zbee_nwk.seqno);

  // the token file holds the block of both NWK frame counters, so a restart continues after them
  const backup = parseTokens(await readFile(file, 'utf8'));
  assert.equal(tokenData(backup, NONCE).readUInt32LE(0), Math.floor(second.nwkCounter / 0x1000));
  sniffer.observe(relayOf(second)); // settle
});

test('no indirect capacity resends as well, and the same status frame retransmitted triggers only one resend', async () => {
  const { sniffer, sent } = await sendingSniffer();
  const first = await sniffer.send(SEND);
  sniffer.observe(nwkStatus(0x05, 40));
  sniffer.observe(nwkStatus(0x05, 40)); // the coordinator retransmitting it to us
  await until(() => sent.length === 2, 'the resend');
  await sleep(50);
  assert.equal(sent.length, 2);
  sniffer.observe(relayOf(sent[1]));
  assert.equal(first.attempt, 1);
});

test('without a relay or reply a send is resent after the delivery timeout, and given up after the last attempt', async () => {
  const { file, sniffer, sent, logs } = await sendingSniffer({ deliveryTimeoutMs: 30 });
  await sniffer.send(SEND);
  await until(() => logs.some(line => line.includes('giving up')), 'giving up');
  await sleep(100);
  assert.equal(sent.length, 3);
  assert.deepEqual(sent.map(info => info.nwkCounter), [START, START + 1, START + 2]);
  assert.equal(new Set(sent.map(info => info.apsCounter)).size, 1);
  assert.deepEqual(logs, [
    'Active sniffing: resending 0x0201/0x0012 for the test device (attempt 2 of 3) after no relay or reply within 0.03 s',
    'Active sniffing: resending 0x0201/0x0012 for the test device (attempt 3 of 3) after no relay or reply within 0.03 s',
    'Active sniffing: giving up on 0x0201/0x0012 for the test device after 3 attempts (no relay or reply within 0.03 s, and no MAC ACK captured for any of them)'
  ]);
  const backup = parseTokens(await readFile(file, 'utf8'));
  assert.equal(tokenData(backup, NONCE).readUInt32LE(0), 7267);
});

test('giving up does not claim missing MAC ACKs once the next hop acknowledged an attempt', async () => {
  const { sniffer, sent, logs } = await sendingSniffer({ deliveryTimeoutMs: 30 });
  sniffer.observe(poll);
  await sniffer.send(SEND);
  sniffer.observe({ type: 'WPAN_ACK', packet: { seq_no: sent[0].macSeqNo } }); // the parent only queued it
  await until(() => logs.some(line => line.includes('giving up')), 'giving up');
  assert.equal(logs.at(-1), 'Active sniffing: giving up on 0x0201/0x0012 for the test device after 3 attempts (no relay or reply within 0.03 s)');
});

test('a newer write of the same attribute supersedes a pending one, so an older value is never resent over it', async () => {
  const { sniffer, sent, logs } = await sendingSniffer({ deliveryTimeoutMs: 40 });
  const older = await sniffer.send({ ...SEND, label: '21.0' });
  const newer = await sniffer.send({ ...SEND, payload: '104302120029d007', label: '20.0' }); // next ZCL sequence number
  assert.equal(logs[0], 'Active sniffing: no longer resending 21.0: superseded by a newer write');
  sniffer.observe(nwkStatus(0x06)); // expiry reported for the device: only the newer write is resent
  await until(() => logs.some(line => line.includes('giving up')), 'giving up');
  await sleep(100);
  assert.deepEqual(sent.map(info => info.label), ['21.0', '20.0', '20.0', '20.0']);
  assert.ok(sent.slice(1).every(info => info.apsCounter === newer.apsCounter && info.apsCounter !== older.apsCounter));

  // a write of another attribute of the same device is independent
  const { sniffer: other, logs: otherLogs } = await sendingSniffer();
  await other.send(SEND);
  await other.send({ ...SEND, cluster: 0x0204, payload: '1044020100' + '3001', label: 'child lock' });
  assert.deepEqual(otherLogs, []);
});

test('a newer write arriving while the older one still persists its counters supersedes it as well', async () => {
  const { sniffer, sent, logs } = await sendingSniffer({ deliveryTimeoutMs: 40 });
  const [older, newer] = await Promise.all([ // the second send starts before the first frame is built
    sniffer.send({ ...SEND, label: '21.0' }),
    sniffer.send({ ...SEND, payload: '104302120029d007', label: '20.0' })
  ]);
  assert.equal(logs[0], 'Active sniffing: no longer resending 21.0: superseded by a newer write');
  sniffer.observe(nwkStatus(0x06));
  await until(() => logs.some(line => line.includes('giving up')), 'giving up');
  await sleep(100);
  assert.deepEqual(sent.map(info => info.label), ['21.0', '20.0', '20.0', '20.0']);
  assert.ok(sent.slice(1).every(info => info.apsCounter === newer.apsCounter && info.apsCounter !== older.apsCounter));
});

test('a MAC ACK settles a frame sent straight to its destination, not one handed to a parent', async () => {
  const direct = await sendingSniffer({ deliveryTimeoutMs: 30 });
  const first = await direct.sniffer.send(SEND); // no poll captured: sent straight to the device
  assert.equal(direct.sniffer.observe({ type: 'WPAN_ACK', packet: { seq_no: first.macSeqNo } }),
    `Active sniffing: frame with NWK frame counter 29765632: captured a MAC ACK with its MAC sequence number ${first.macSeqNo} (destination 0x1234 likely received it)`);
  await sleep(100);
  assert.equal(direct.sent.length, 1);

  const viaParent = await sendingSniffer({ deliveryTimeoutMs: 30 });
  viaParent.sniffer.observe(poll);
  const queued = await viaParent.sniffer.send(SEND);
  viaParent.sniffer.observe({ type: 'WPAN_ACK', packet: { seq_no: queued.macSeqNo } }); // the parent only queued it
  await until(() => viaParent.sent.length === 2, 'the resend');
  viaParent.sniffer.observe(relayOf(viaParent.sent[1]));
});

test('a command can leave out the APS ACK request', async () => {
  const { sniffer, sent } = await sendingSniffer();
  await sniffer.send({ ...SEND, apsAckRequest: false });
  await sniffer.send({ ...SEND, cluster: 0x0003, label: 'other cluster' }); // the default asks for an APS ACK
  pk(TEST_KEY);
  assert.deepEqual(sent.map(info => parse(info.frame, 'wpan').zbee_nwk.zbee_aps.fc.ack_req), [false, true]);
  sent.forEach(info => sniffer.observe(relayOf(info)));
});

test('capturing resolves with the first captured packet', async () => {
  const { sniffer } = await freshSniffer();
  let resolved = false;
  sniffer.capturing.then(() => {
    resolved = true;
  });
  await sleep(10);
  assert.equal(resolved, false);
  sniffer.observe({ type: 'WPAN_ACK', packet: { seq_no: 1 } });
  await sleep(0);
  assert.equal(resolved, true);
});

test('a rejected frame counter or key is never worked around by resending', async () => {
  for (const code of [0x11, 0x12]) {
    const { sniffer, sent, logs } = await sendingSniffer({ deliveryTimeoutMs: 30 });
    await sniffer.send(SEND);
    assert.doesNotMatch(sniffer.observe(nwkStatus(code)), /not resending/); // the trace only reports the status
    assert.match(logs.join('\n'), /not resending 0x0201\/0x0012 for the test device: network status 0x1[12] \(bad (frame counter|key sequence number)\) from 0x5678, so the network does not accept this adapter's frame counter or key/);
    await sleep(100);
    assert.equal(sent.length, 1);
  }
});

test('build() never transmits or resends, and send() requires a transmit function', async () => {
  const { sniffer } = await freshSniffer();
  await sniffer.build({ addr: CHILD_ADDR, payload: SETPOINT_ZCL, cluster: 0x0201 });
  assert.doesNotMatch(sniffer.observe(nwkStatus(0x06)), /not resending/);
  await sleep(20); // no resend can run without a transmit function
  await assert.rejects(sniffer.send(SEND), /requires a transmit function/);
});

test('observe reports a route discovery for this adapter once', async () => {
  const { sniffer } = await freshSniffer();
  await sniffer.build({ addr: CHILD_ADDR, payload: SETPOINT_ZCL, cluster: 0x0201 });
  const rreq = macSrc => ({
    type: 'NWK_CMD_ROUTE_REQ',
    packet: { seq_no: 1, src16: macSrc, dst16: Buffer.from([0xff, 0xff]), zbee_nwk: {
      src: Buffer.from([0x00, 0x00]), dst: Buffer.from([0xfc, 0xff]), seqno: 50, cmd: { id: Buffer.from([0x01]), route: { id: 7, dest: US } }
    } }
  });
  assert.equal(sniffer.observe(rreq(Buffer.from([0x00, 0x00]))),
    'Active sniffing: captured a route discovery for this adapter 0xbbaa started by 0x0000 (this adapter cannot answer it while sniffing)');
  assert.equal(sniffer.observe(rreq(PARENT)), undefined); // rebroadcast by a router
});

// --- write without response ---
const WRITE_NO_RSP_ZCL = '104205120029d007'; // Write Attributes No Response: setpoint 20.00 C, ZCL sequence number 0x42
const zbtkWritesWithoutResponse = (() => {
  try {
    zclFromPayload(WRITE_NO_RSP_ZCL);
    return true;
  } catch {
    return false;
  }
})();

test('buildFrame requests an APS ACK by default and can leave it out', () => {
  pk(TEST_KEY);
  const identity = readIdentity(parseTokens(backupHex()));
  const frame = apsAckRequest => parse(buildFrame({
    identity, dst16: CHILD, zcl: zclFromPayload(SETPOINT_ZCL), cluster: 0x0201, profile: 260, networkKey: TEST_KEY,
    nwkCounter: 1, apsCounter: 1, macSeqNo: 1, nwkSeqNo: 1, ...(apsAckRequest === undefined ? {} : { apsAckRequest })
  }), 'wpan').zbee_nwk.zbee_aps;
  assert.equal(frame().fc.ack_req, true);
  assert.equal(frame(false).fc.ack_req, false);
  assert.equal(frame(false).fcf.toString('hex'), '00');
  assert.ok(frame(false).zbee_zcl, 'frame did not decrypt');
});

test('write_without_response must be a boolean', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vilocal-'));
  const file = join(dir, 'tokens.nvm3');
  await writeFile(file, backupHex());
  await assert.rejects(createActiveSniffer({ tokenFile: file, networkKey: TEST_KEY, writeWithoutResponse: 'yes' }),
    { name: 'TypeError', message: /"write_without_response" must be true or false/ });
  assert.equal((await createActiveSniffer({ tokenFile: file, networkKey: TEST_KEY })).writeWithoutResponse, false);
});

test('write_without_response refuses a zbtk without Write Attributes No Response', { skip: zbtkWritesWithoutResponse && 'the installed zbtk supports it' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vilocal-'));
  const file = join(dir, 'tokens.nvm3');
  await writeFile(file, backupHex());
  await assert.rejects(createActiveSniffer({ tokenFile: file, networkKey: TEST_KEY, writeWithoutResponse: true }), /requires zbtk 3.2.1 or later/);
});

test('write_without_response sends Write Attributes No Response without an APS ACK request; a relay settles it', { skip: !zbtkWritesWithoutResponse && 'requires zbtk 3.2.1 or later' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vilocal-'));
  const file = join(dir, 'tokens.nvm3');
  await writeFile(file, backupHex());
  const sent = [];
  const sniffer = await createActiveSniffer({
    tokenFile: file, networkKey: TEST_KEY, writeWithoutResponse: true, deliveryTimeoutMs: 30, transmit: (frame, info) => sent.push(info), log: { info() {}, warn() {} }
  });
  assert.equal(sniffer.writeWithoutResponse, true);
  sniffer.observe(poll);
  const first = await sniffer.send({ ...SEND, payload: WRITE_NO_RSP_ZCL });
  pk(TEST_KEY);
  const aps = parse(first.frame, 'wpan').zbee_nwk.zbee_aps;
  assert.equal(aps.fc.ack_req, false);
  assert.equal(aps.zbee_zcl.cmd.id[0], 0x05);
  assert.equal(aps.zbee_zcl.attrs[0].value, 2000);
  sniffer.observe(relayOf(first));
  await sleep(100);
  assert.equal(sent.length, 1);
});

test('observe decodes a Default Response for a sent frame and settles it', async () => {
  const { sniffer, sent } = await sendingSniffer({ deliveryTimeoutMs: 30 });
  await sniffer.send(SEND);
  const defaultRsp = toUs('ZCL_CMD_DEFAULT_RSP', {
    zbee_aps: { counter: 9, zbee_zcl: { cmd: { tsn: 0x42, id: Buffer.from([0x0b]), id_rsp: Buffer.from([0x05]) }, status: Buffer.from([0x82]) } }
  });
  assert.equal(sniffer.observe(defaultRsp),
    'Active sniffing: frame with NWK frame counter 29765632: captured ZCL_CMD_DEFAULT_RSP from 0x1234 addressed to this adapter 0xbbaa: default response status 0x82 (UNSUP_GENERAL_COMMAND) to ZCL command 0x05, ZCL sequence number 66 (MAC 0x5678 -> 0xbbaa)');
  await sleep(100);
  assert.equal(sent.length, 1); // the device answered: no resend
});

// --- read_after_write: a delivered write is read back, as Vitoconnect does ---
const READ_ZCL = '104300' + '1200'; // Read Attributes of the setpoint, ZCL sequence number 0x43
const readRsp = (tsn, attrs) => toUs('ZCL_CMD_READ_ATTR_RSP', { seqno: 12, zbee_aps: { counter: 10, zbee_zcl: { cmd: { tsn, id: Buffer.from([0x01]) }, attrs } } });

test('read_after_write must be a boolean and defaults to true', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vilocal-'));
  const file = join(dir, 'tokens.nvm3');
  await writeFile(file, backupHex());
  await assert.rejects(createActiveSniffer({ tokenFile: file, networkKey: TEST_KEY, readAfterWrite: 'no' }),
    { name: 'TypeError', message: /"read_after_write" must be true or false/ });
  assert.equal((await createActiveSniffer({ tokenFile: file, networkKey: TEST_KEY })).readAfterWrite, true);
});

test('a delivered write is read back once, through the same parent; the read response settles the read', async () => {
  const { sniffer, sent, logs } = await sendingSniffer({ deliveryTimeoutMs: 30 });
  sniffer.observe(poll);
  let reads = 0;
  const write = await sniffer.send({ ...SEND, readBack: async () => (reads++, READ_ZCL) });
  await sleep(10);
  assert.equal(sent.length, 1); // not before the write is delivered
  sniffer.observe(relayOf(write));
  await until(() => sent.length === 2, 'the read-back');
  const read = sent[1];
  assert.equal(read.label, 'read-back of 0x0201/0x0012 for the test device');
  assert.equal(read.nextHop.toString('hex'), PARENT.toString('hex'));
  assert.equal(read.apsCounter, (write.apsCounter + 1) & 0xff); // a command of its own
  pk(TEST_KEY);
  const aps = parse(read.frame, 'wpan').zbee_nwk.zbee_aps;
  assert.deepEqual([aps.cluster.toString('hex'), aps.dst, aps.fc.ack_req, aps.zbee_zcl.cmd.id[0], aps.zbee_zcl.cmd.tsn, aps.zbee_zcl.attrs[0].id.toString('hex')],
    ['0102', 1, true, 0x00, 0x43, '1200']);

  assert.equal(sniffer.observe(readRsp(0x43, [{ id: Buffer.from([0x12, 0x00]), status: Buffer.from([0x00]), value: 2000 }])),
    'Active sniffing: frame with NWK frame counter 29765633: captured ZCL_CMD_READ_ATTR_RSP from 0x1234 addressed to this adapter 0xbbaa: read 0x0012 = 2000, ZCL sequence number 67 (MAC 0x5678 -> 0xbbaa)');
  await sleep(100);
  assert.equal(sent.length, 2); // both settled: no resend, no second read
  assert.equal(reads, 1);
  assert.deepEqual(logs, []);
});

test('a write that is superseded or given up is not read back, and a read never supersedes a write', async () => {
  const { sniffer, sent, logs } = await sendingSniffer({ deliveryTimeoutMs: 30 });
  const readBack = async () => READ_ZCL;
  await sniffer.send({ ...SEND, label: '21.0', readBack });
  await sniffer.send({ ...SEND, payload: '104402120029d007', label: '20.0', readBack });
  await sniffer.send({ ...SEND, payload: READ_ZCL, label: 'a read' }); // pending alongside the newer write
  await until(() => logs.some(line => line.includes('giving up on 20.0')) && logs.some(line => line.includes('giving up on a read')), 'giving up');
  await sleep(100);
  assert.deepEqual(logs.filter(line => line.includes('superseded')), ['Active sniffing: no longer resending 21.0: superseded by a newer write']);
  assert.equal(sent.filter(info => info.label === '20.0').length, 3); // the read did not stop the write's resends
  assert.ok(!sent.some(info => info.label.startsWith('read-back')));
});

test('a newer read of the same attribute supersedes a pending one, e.g. a poll by a read-back', async () => {
  const { sniffer, logs } = await sendingSniffer();
  await sniffer.send({ ...SEND, payload: READ_ZCL, label: 'poll of 0x0201/0x0012' });
  await sniffer.send({ ...SEND, payload: '104400' + '1200', label: 'read-back of 0x0201/0x0012' });
  assert.deepEqual(logs, ['Active sniffing: no longer resending poll of 0x0201/0x0012: superseded by a newer read']);
});

test('with read_after_write = false a delivered write is not read back', async () => {
  const { sniffer, sent } = await sendingSniffer({ deliveryTimeoutMs: 30, readAfterWrite: false });
  const write = await sniffer.send({ ...SEND, readBack: async () => READ_ZCL });
  sniffer.observe(relayOf(write));
  await sleep(100);
  assert.deepEqual(sent.map(info => info.label), [SEND.label]);
});

test('observe decodes a Read Attributes Response as zbtk parses it, including failed records', async () => {
  const { sniffer } = await freshSniffer();
  await sniffer.build({ addr: CHILD_ADDR, payload: READ_ZCL, cluster: 0x0201 }, 1_000);
  pk(TEST_KEY);
  const child = { src16: CHILD, src64: Buffer.from('8877665544332211', 'hex'), panId: PAN };
  const readRsp = parse(buildFrame({ // setpoint 0x0012 = 2000, then 0x4003 unsupported
    identity: child, dst16: US, nextHop: US, zcl: zclFromPayload('184301' + '1200' + '00' + '29' + 'd007' + '0340' + '86'), cluster: 0x0201, profile: 260,
    networkKey: TEST_KEY, nwkCounter: 5, apsCounter: 9, macSeqNo: 1, nwkSeqNo: 2
  }), 'wpan');
  assert.equal(sniffer.observe({ packet: readRsp, type: getPacketType(readRsp) }, 2_000),
    'Active sniffing: frame with NWK frame counter 29765632: captured ZCL_CMD_READ_ATTR_RSP from 0x1234 addressed to this adapter 0xbbaa: read 0x0012 = 2000, 0x4003 status 0x86 (UNSUPPORTED_ATTRIBUTE), ZCL sequence number 67 (MAC 0x1234 -> 0xbbaa)');
});

test('concurrent builds never share a frame counter or sequence number', async () => {
  // a zero-initialized token (offline fixture only): like the firmware, the first counter is the next block's
  const { sniffer } = await freshSniffer({ nonce: 0 });
  const built = await Promise.all([1, 2, 3].map(() => sniffer.build({ addr: CHILD_ADDR, payload: SETPOINT_ZCL, cluster: 0x0201 })));
  assert.deepEqual(built.map(b => b.nwkCounter), [0x1000, 0x1001, 0x1002]);
  assert.equal(new Set(built.map(b => b.macSeqNo)).size, 3);
  assert.equal(new Set(built.map(b => b.nwkSeqNo)).size, 3);
  pk(TEST_KEY);
  for (const b of built) {
    const p = parse(b.frame, 'wpan');
    assert.equal(p.seq_no, b.macSeqNo);
    assert.equal(p.zbee_nwk.seqno, b.nwkSeqNo);
    assert.equal(p.zbee_nwk.sec.counter, b.nwkCounter);
  }
});

test('frames are transmitted in the order of their NWK frame counters, also while their block is persisted', async () => {
  // a neighbor drops a frame whose counter is not above one it has received: a write must not go out after a later Link Status
  const { sniffer, sent } = await sendingSniffer();
  const write = sniffer.send(SEND); // the first frame persists the block: both wait for it
  const stop = sniffer.startLinkStatus();
  try {
    await write;
    await until(() => sent.length === 2, 'the write and the Link Status');
    assert.deepEqual(sent.map(info => [info.routine ?? false, info.nwkCounter]), [[false, START], [true, START + 1]]);
  } finally {
    stop();
  }
});

test('the token backup holds the block of the counters in use, so it is written once per 4096 frames, and a restart continues at the next block', async () => {
  const { file, sniffer } = await freshSniffer({ nonce: 7266, aps: 3 });
  await sniffer.build({ addr: CHILD_ADDR, payload: SETPOINT_ZCL, cluster: 0x0201 });
  const backup = parseTokens(await readFile(file, 'utf8'));
  assert.equal(tokenData(backup, NONCE).readUInt32LE(0), 7267);
  assert.equal(tokenData(backup, APS).readUInt32LE(0), 3); // untouched: no APS-secured frames
  await sniffer.build({ addr: CHILD_ADDR, payload: SETPOINT_ZCL, cluster: 0x0201 });
  assert.equal(await readFile(file, 'utf8'), serializeTokens(backup).toString('hex')); // within the block
  const restarted = await createActiveSniffer({ tokenFile: file, networkKey: TEST_KEY });
  const next = await restarted.build({ addr: CHILD_ADDR, payload: SETPOINT_ZCL, cluster: 0x0201 });
  assert.equal(next.nwkCounter, (7267 + 1) * 0x1000); // skipped, never reused
});

test('once a block is used up, the next one is persisted before the frame is built, and the counter never wraps', async () => {
  const { file, sniffer } = await freshSniffer({ nonce: 7266 });
  const persisted = async () => tokenData(parseTokens(await readFile(file, 'utf8')), NONCE).readUInt32LE(0);
  const build = () => sniffer.build({ addr: CHILD_ADDR, payload: SETPOINT_ZCL, cluster: 0x0201 });
  for (let i = 0; i < 0x1000; i++) {
    await build();
  }
  assert.equal(await persisted(), 7267);
  assert.equal((await build()).nwkCounter, (7267 + 1) * 0x1000);
  assert.equal(await persisted(), 7268);

  const { sniffer: last } = await freshSniffer({ nonce: 0xfffff }); // the next block would start at 2^32
  await assert.rejects(last.build({ addr: CHILD_ADDR, payload: SETPOINT_ZCL, cluster: 0x0201 }), /used up the outgoing NWK frame counter/);
});

test('counters that could not be reserved are never used, and the next frame reserves again', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vilocal-'));
  const tokenFile = join(dir, 'tokens.nvm3'), stateDir = join(dir, 'state'), stateFile = join(stateDir, 'state.nvm3');
  await writeFile(tokenFile, backupHex({ nonce: 7266, aps: 3 }));
  const sniffer = await createActiveSniffer({ tokenFile, stateFile, networkKey: TEST_KEY });
  const build = () => sniffer.build({ addr: CHILD_ADDR, payload: SETPOINT_ZCL, cluster: 0x0201 });
  await assert.rejects(build(), { code: 'ENOENT' }); // the state file's directory is missing: nothing is built
  await mkdir(stateDir);
  assert.equal((await build()).nwkCounter, START + 1);
  assert.equal(tokenData(parseTokens(await readFile(stateFile, 'utf8')), NONCE).readUInt32LE(0), 7267);
});

test('with a separate token_state_file, a restart resumes from it, never below token_file, which stays unchanged', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vilocal-'));
  const tokenFile = join(dir, 'tokens.nvm3'), stateFile = join(dir, 'state.nvm3');
  await writeFile(tokenFile, backupHex({ nonce: 7266, aps: 3 }));
  const open = () => createActiveSniffer({ tokenFile, stateFile, networkKey: TEST_KEY });
  const build = sniffer => sniffer.build({ addr: CHILD_ADDR, payload: SETPOINT_ZCL, cluster: 0x0201 });

  const fresh = await open(); // no state file yet: seeded from token_file
  assert.deepEqual([await build(fresh), await build(fresh)].map(b => b.nwkCounter), [START, START + 1]);
  assert.equal(await readFile(tokenFile, 'utf8'), backupHex({ nonce: 7266, aps: 3 }));

  const restarted = await build(await open()); // after the block the first build persisted
  assert.equal(restarted.nwkCounter, (7267 + 1) * 0x1000);

  // a token_file ahead of the state file (e.g. a newer backup) is never rolled back
  await writeFile(tokenFile, backupHex({ nonce: 90000, aps: 5000 }));
  const ahead = await build(await open());
  assert.equal(ahead.nwkCounter, (90000 + 1) * 0x1000);
  const persisted = parseTokens(await readFile(stateFile, 'utf8'));
  assert.deepEqual([tokenData(persisted, NONCE).readUInt32LE(0), tokenData(persisted, APS).readUInt32LE(0)], [90001, 5000]);
});

test('a token_state_file of another adapter is refused', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'vilocal-'));
  const tokenFile = join(dir, 'tokens.nvm3'), stateFile = join(dir, 'state.nvm3');
  await writeFile(tokenFile, backupHex());
  const other = parseTokens(backupHex({ nonce: 9000 }));
  tokenData(other, RESTORED_EUI64).fill(0x99);
  await writeFile(stateFile, serializeTokens(other).toString('hex'));
  await assert.rejects(createActiveSniffer({ tokenFile, stateFile, networkKey: TEST_KEY }), /belongs to another adapter/);
});

// --- answering like a router ---
const COORDINATOR = Buffer.from([0x00, 0x00]);
const ROUTER = Buffer.from([0x2c, 0xf6]); // on-wire 0xf62c, another router
const coordinator = { src16: COORDINATOR, src64: Buffer.from('1122334455667788', 'hex'), panId: PAN };
// a NWK-secured frame to this adapter as the capture parses it, from `identity` via the MAC hop `macSrc`
function requestToUs(frame, { identity = coordinator, macSrc = identity.src16, macDst = US, nwkSeqNo = 2, apsCounter = 191 } = {}) {
  pk(TEST_KEY);
  const packet = parse(buildFrame({ identity, dst16: US, nextHop: US, networkKey: TEST_KEY, nwkCounter: 5, apsCounter, macSeqNo: 1, nwkSeqNo, ...frame }), 'wpan');
  return { packet: { ...packet, src16: macSrc, dst16: macDst }, type: getPacketType(packet) };
}
const routingTableRequest = options => requestToUs({ zdp: { seqno: 76, index: 0 }, cluster: 0x0032, profile: 0, destinationEndpoint: 0, sourceEndpoint: 0 }, options);
const BASIC_READ = '00320001000300050007000400'; // ZCL Version, Application Version, ..., as Vitoconnect reads them
const basicRead = options => requestToUs({ zcl: zclFromPayload(BASIC_READ), cluster: 0x0000, profile: 260 }, options);

async function answeringSniffer(options) {
  const { sniffer, sent } = await sendingSniffer(options);
  return { sniffer, frames: () => sent.map(info => ({ info, packet: parse(info.frame, 'wpan') })) };
}

test('buildFrame builds an APS ACK and a ZDO frame', () => {
  pk(TEST_KEY);
  const identity = readIdentity(parseTokens(backupHex()));
  const common = { identity, dst16: COORDINATOR, networkKey: TEST_KEY, nwkCounter: 1, macSeqNo: 1, nwkSeqNo: 1 };
  const ack = parse(buildFrame({ ...common, apsAck: true, cluster: 0x0032, profile: 0, destinationEndpoint: 0, sourceEndpoint: 0, apsCounter: 191 }), 'wpan').zbee_nwk.zbee_aps;
  assert.deepEqual([ack.fc.type, ack.fc.ack_req, ack.counter, ack.cluster.readUInt16LE(0), ack.dst, ack.src], [2, false, 191, 0x0032, 0, 0]);
  const zdo = parse(buildFrame({ ...common, zdp: { seqno: 76, status: Buffer.from([0]), data: Buffer.from([0, 0, 0]) }, cluster: 0x8032, profile: 0,
    destinationEndpoint: 0, sourceEndpoint: 0, apsCounter: 4, apsAckRequest: false }), 'wpan').zbee_nwk.zbee_aps;
  assert.deepEqual([zdo.fc.type, zdo.fc.ack_req, zdo.zbee_zdp.seqno, zdo.zbee_zdp.data.toString('hex')], [0, false, 76, '000000']);
});

test('a routing table request is answered like a router: an APS ACK, then an empty table, through the hop it came from', async () => {
  const { sniffer, frames } = await answeringSniffer();
  sniffer.observe(routingTableRequest());
  await until(() => frames().length === 2, 'the APS ACK and the routing table response');
  const [ack, response] = frames();
  for (const { info, packet } of [ack, response]) {
    assert.equal(info.routine, true);
    assert.equal(packet.dst16.toString('hex'), '0000'); // MAC: the coordinator sent it directly
    assert.equal(packet.zbee_nwk.dst.toString('hex'), '0000');
    assert.equal(packet.zbee_nwk.src.toString('hex'), 'aabb');
  }
  const ackAps = ack.packet.zbee_nwk.zbee_aps;
  assert.deepEqual([ackAps.fc.type, ackAps.counter, ackAps.cluster.readUInt16LE(0), ackAps.profile.readUInt16LE(0)], [2, 191, 0x0032, 0]);
  const rsp = response.packet.zbee_nwk.zbee_aps;
  assert.deepEqual([rsp.fc.type, rsp.fc.ack_req, rsp.counter, rsp.cluster.readUInt16LE(0), rsp.dst, rsp.src], [0, false, response.info.apsCounter, 0x8032, 0, 0]);
  assert.deepEqual([rsp.zbee_zdp.seqno, rsp.zbee_zdp.status[0], rsp.zbee_zdp.data.toString('hex')], [76, 0x00, '000000']);
  assert.deepEqual([ack.info.nwkCounter, response.info.nwkCounter], [START, START + 1]);
});

test('a retransmitted request is answered once; an APS retry only gets its APS ACK again', async () => {
  const { sniffer, frames } = await answeringSniffer();
  sniffer.observe(routingTableRequest());
  await until(() => frames().length === 2, 'the first answers');
  sniffer.observe(routingTableRequest()); // a MAC retry: the same NWK sequence number
  sniffer.observe(routingTableRequest({ nwkSeqNo: 3 })); // an APS retry: a new NWK frame, the same APS counter
  await until(() => frames().length === 3, 'the second APS ACK');
  await sleep(50);
  assert.equal(frames().length, 3);
  assert.equal(frames()[2].packet.zbee_nwk.zbee_aps.fc.type, 2);
  sniffer.observe(routingTableRequest({ nwkSeqNo: 4, apsCounter: 192 })); // a new request
  await until(() => frames().length === 5, 'the answers to the new request');
});

test('only the copy delivered to this adapter is answered, through the router that delivered it', async () => {
  const { sniffer, frames } = await answeringSniffer();
  sniffer.observe(routingTableRequest({ macSrc: COORDINATOR, macDst: ROUTER })); // the first hop, to another router
  await sleep(50);
  assert.equal(frames().length, 0);
  sniffer.observe(routingTableRequest({ macSrc: ROUTER })); // relayed to this adapter
  await until(() => frames().length === 2, 'the answers');
  assert.deepEqual(frames().map(({ packet }) => [packet.dst16.toString('hex'), packet.zbee_nwk.dst.toString('hex')]), [['2cf6', '0000'], ['2cf6', '0000']]);
  assert.match(frames()[1].info.route, /MAC next hop 0xf62c \(the hop the request came from\)/);
});

test('the coordinator\'s ZCL requests get Ember Router\'s answers, other devices\' frames only their APS ACK', async () => {
  const { sniffer, frames } = await answeringSniffer();
  sniffer.observe(basicRead());
  await until(() => frames().length === 2, 'the APS ACK and the Basic read response');
  const rsp = frames()[1].packet.zbee_nwk.zbee_aps;
  assert.deepEqual([rsp.cluster.readUInt16LE(0), rsp.profile.readUInt16LE(0), rsp.dst, rsp.src, rsp.fc.ack_req], [0x0000, 260, 1, 1, false]);
  assert.equal(serialize(rsp.zbee_zcl, 'zbee_zcl').toString('hex'),
    createCoordinatorResponder(0x1049)(0x0000, Buffer.from(BASIC_READ, 'hex')).payload.toString('hex'));
  assert.equal(frames()[1].info.label, 'ZCL response to command 0x00 on cluster 0x0000 for 0x0000');

  const child = { src16: CHILD, src64: Buffer.from('8877665544332211', 'hex'), panId: PAN };
  sniffer.observe(basicRead({ identity: child, macSrc: PARENT, apsCounter: 9 }));
  await until(() => frames().length === 3, 'the APS ACK for the device');
  await sleep(50);
  assert.equal(frames().length, 3);
  const ack = frames()[2].packet;
  assert.deepEqual([ack.dst16.toString('hex'), ack.zbee_nwk.dst.toString('hex'), ack.zbee_nwk.zbee_aps.fc.type, ack.zbee_nwk.zbee_aps.counter],
    ['7856', '3412', 2, 9]); // through the parent the device's frame came from
});

test('a ZCL answer keeps the bytes zbtk does not decode, and manufacturer-specific requests need the manufacturer code the adapter is paired with (Ubisys)', async () => {
  const { sniffer, frames } = await answeringSniffer();
  sniffer.observe(requestToUs({ zcl: zclFromPayload('10330600070030' + '00003c00'), cluster: 0x0000, profile: 260 })); // refused reporting
  await until(() => frames().length === 2, 'the answers');
  const rsp = frames()[1].packet.zbee_nwk;
  assert.equal(Buffer.concat([serialize(rsp.zbee_aps.zbee_zcl, 'zbee_zcl'), rsp.payload_tail]).toString('hex'), '18330787000700');

  const mfgRead = (code, nwkSeqNo, apsCounter) =>
    requestToUs({ zcl: zclFromPayload(`04${code}35000100`), cluster: 0x0000, profile: 260 }, { nwkSeqNo, apsCounter });
  sniffer.observe(mfgRead('3412', 5, 201)); // for another manufacturer: only the APS ACK
  await until(() => frames().length === 3, 'the APS ACK');
  sniffer.observe(mfgRead('f210', 6, 202));
  await until(() => frames().length === 5, 'the APS ACK and the answer');
  assert.equal(serialize(frames()[4].packet.zbee_nwk.zbee_aps.zbee_zcl, 'zbee_zcl').toString('hex').slice(0, 10), '1cf2103501');
});

// --- Link Status ---
const router = { src16: ROUTER, src64: Buffer.from('2233445566778899', 'hex'), panId: PAN };
// a router's Link Status as the capture parses it (`links`: [{ address, cost }], the same cost both ways)
function linkStatusOf(identity, links, nwkSeqNo = 1) {
  pk(TEST_KEY);
  const packet = parse(buildLinkStatus({
    identity, links: links.map(({ address, cost }) => ({ address, incoming: cost, outgoing: cost })), networkKey: TEST_KEY, nwkCounter: 9, macSeqNo: 1, nwkSeqNo
  }), 'wpan');
  return { packet, type: getPacketType(packet) };
}
const linkItems = packet => packet.zbee_nwk.cmd.link.items.map(item => [item.address.toString('hex'), item.incoming_cost, item.outgoing_cost]);

test('buildLinkStatus builds a Link Status like the other routers send it', () => {
  pk(TEST_KEY);
  const identity = readIdentity(parseTokens(backupHex()));
  const p = parse(buildLinkStatus({ identity, links: [{ address: COORDINATOR, incoming: 7, outgoing: 0 }, { address: ROUTER, incoming: 3, outgoing: 3 }],
    networkKey: TEST_KEY, nwkCounter: 1, macSeqNo: 1, nwkSeqNo: 1 }), 'wpan');
  assert.deepEqual([p.dst16.toString('hex'), p.fc.ack_request, p.src16.toString('hex')], ['ffff', false, 'aabb']);
  assert.deepEqual([p.zbee_nwk.dst.toString('hex'), p.zbee_nwk.radius, p.zbee_nwk.fc.type, p.zbee_nwk.src64.toString('hex')], ['fcff', 1, 1, '0011223344556677']);
  assert.equal(p.zbee_nwk.sec.counter, 1);
  assert.equal(getPacketType(p), 'NWK_CMD_LINK_STATUS');
  const { first, last, count } = p.zbee_nwk.cmd.link;
  assert.deepEqual([first, last, count], [true, true, 2]);
  assert.deepEqual(linkItems(p), [['0000', 7, 0], ['2cf6', 3, 3]]);
});

test('the Link Status lists every router heard, with the cost a router reports once it lists this adapter, every interval', async t => {
  const { sniffer, frames } = await answeringSniffer();
  assert.equal(sniffer.observe(linkStatusOf(router, [{ address: US, cost: 3 }, { address: COORDINATOR, cost: 1 }])),
    'Active sniffing: 0xf62c lists this adapter in its Link Status, with link cost 3');
  assert.equal(sniffer.observe(linkStatusOf(router, [{ address: US, cost: 3 }], 2)), undefined); // nothing new
  assert.equal(sniffer.observe(linkStatusOf(coordinator, [{ address: ROUTER, cost: 1 }])), undefined); // heard, but does not list this adapter
  sniffer.observe(linkStatusOf({ ...router, src16: Buffer.from([0x15, 0x32]) }, [{ address: US, cost: 5 }]), Date.now() - 50_000); // not heard for too long

  const stop = sniffer.startLinkStatus(20);
  t.after(stop);
  await until(() => frames().length === 2, 'two Link Status frames');
  for (const { info, packet } of frames()) {
    assert.equal(info.routine, true);
    assert.equal(info.label, 'Link Status (0x0000 not listing this adapter yet, 0xf62c with link cost 3)');
    // the coordinator with the poorest cost from it and an unknown cost to it, the router with the cost it reports
    assert.deepEqual(linkItems(packet), [['0000', 7, 0], ['2cf6', 3, 3]]);
  }
  assert.equal(frames()[1].info.nwkCounter, frames()[0].info.nwkCounter + 1);

  assert.equal(sniffer.observe(linkStatusOf(router, [{ address: COORDINATOR, cost: 1 }], 3)),
    'Active sniffing: 0xf62c no longer lists this adapter in its Link Status');
  const sent = frames().length;
  await until(() => frames().length > sent, 'the next Link Status');
  assert.equal(frames().at(-1).info.label, 'Link Status (0x0000 not listing this adapter yet, 0xf62c not listing this adapter yet)');
  assert.deepEqual(linkItems(frames().at(-1).packet), [['0000', 7, 0], ['2cf6', 7, 0]]);

  stop();
  await sleep(10);
  const stopped = frames().length;
  await sleep(60);
  assert.equal(frames().length, stopped);
});

test('a frame for a parent that does not list the adapter goes to a router that does, which discovers the route on', async () => {
  const { sniffer } = await freshSniffer();
  sniffer.observe(poll);
  const direct = await sniffer.build({ addr: CHILD_ADDR, payload: SETPOINT_ZCL, cluster: 0x0201 });
  assert.equal(direct.nextHop.toString('hex'), PARENT.toString('hex')); // no router lists the adapter yet
  assert.equal(direct.relayFor, undefined);

  sniffer.observe(linkStatusOf(router, [{ address: US, cost: 3 }]));
  sniffer.observe(linkStatusOf({ ...router, src16: PARENT }, [{ address: ROUTER, cost: 1 }])); // heard, but does not list the adapter
  const viaRouter = await sniffer.build({ addr: CHILD_ADDR, payload: SETPOINT_ZCL, cluster: 0x0201 });
  assert.equal(viaRouter.nextHop.toString('hex'), ROUTER.toString('hex'));
  assert.equal(viaRouter.relayFor.toString('hex'), PARENT.toString('hex'));

  sniffer.observe(linkStatusOf({ ...router, src16: COORDINATOR }, [{ address: US, cost: 5 }])); // Vitoconnect is preferred
  const viaCoordinator = await sniffer.build({ addr: CHILD_ADDR, payload: SETPOINT_ZCL, cluster: 0x0201 });
  pk(TEST_KEY);
  const p = parse(viaCoordinator.frame, 'wpan');
  assert.equal(p.dst16.toString('hex'), '0000');             // MAC: Vitoconnect
  assert.equal(p.zbee_nwk.dst.toString('hex'), '3412');      // NWK: the device itself
  assert.equal(p.zbee_nwk.fcf.toString('hex'), '4802');      // route discovery enabled
  assert.ok(p.zbee_nwk.zbee_aps.zbee_zcl, 'frame did not decrypt');

  sniffer.observe(linkStatusOf({ ...router, src16: PARENT }, [{ address: US, cost: 2 }], 2)); // the parent now lists the adapter
  const again = await sniffer.build({ addr: CHILD_ADDR, payload: SETPOINT_ZCL, cluster: 0x0201 });
  assert.equal(again.nextHop.toString('hex'), PARENT.toString('hex'));
  assert.equal(parse(again.frame, 'wpan').zbee_nwk.fcf.toString('hex'), '0802'); // as validated on air
});

test('a device addressed directly is relayed only if it is a router heard not listing the adapter', async () => {
  const { sniffer } = await freshSniffer();
  sniffer.observe(linkStatusOf(router, [{ address: US, cost: 3 }]));
  const unheard = await sniffer.build({ addr: CHILD_ADDR, payload: SETPOINT_ZCL, cluster: 0x0201 }); // e.g. an rx-on end device
  assert.equal(unheard.nextHop.toString('hex'), CHILD.toString('hex'));

  sniffer.observe(linkStatusOf({ ...router, src16: CHILD }, [{ address: ROUTER, cost: 1 }]));
  const heard = await sniffer.build({ addr: CHILD_ADDR, payload: SETPOINT_ZCL, cluster: 0x0201 });
  assert.equal(heard.nextHop.toString('hex'), ROUTER.toString('hex'));
});

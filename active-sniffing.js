import { readFile, writeFile, rename } from 'node:fs/promises';
import { Buffer } from 'node:buffer';
import { serialize } from 'zbtk/serialize';
import { parse } from 'zbtk/parse';
import {
  NONCE_COUNTER_BLOCK, NVM3KEY_STACK_APS_FRAME_COUNTER, NVM3KEY_STACK_NODE_DATA, NVM3KEY_STACK_NONCE_COUNTER, NVM3KEY_STACK_RESTORED_EUI64,
  parseTokens, serializeTokens, tokenData
} from 'ember-router/tokens';
import { createRequestResponder } from 'ember-router/coordinator-requests';

// The adapter's token backup (ember-router's `tokens` command, parsed with its
// ember-router/tokens helpers) carries everything needed to send as the adapter:
// its identity and outgoing frame counters. No device-specific value is
// hardcoded, so a different adapter or user just provides their own backup.
function tokenFor(tokens, nvm3Key) {
  const data = tokenData(tokens, nvm3Key);
  if (!data) {
    throw new Error(`Token backup is missing NVM3 key 0x${nvm3Key.toString(16).padStart(8, '0')}.`);
  }
  if (!data.length) { // e.g. a backup taken with zigbee-herdsman before 11.4.0 from EmberZNet 9 firmware
    throw new Error(`Token backup holds no data for NVM3 key 0x${nvm3Key.toString(16).padStart(8, '0')}.`);
  }
  return data;
}

// Transmit identity, read straight from the token backup (never configured
// separately, so it can never drift from the counters it belongs to).
export function readIdentity(tokens) {
  const nodeData = tokenFor(tokens, NVM3KEY_STACK_NODE_DATA);
  return {
    src64: Buffer.from(tokenFor(tokens, NVM3KEY_STACK_RESTORED_EUI64)), // on-wire EUI-64
    src16: Buffer.from(nodeData.subarray(6, 8)),                             // zigbeeNodeId, on-wire
    panId: Buffer.from(nodeData.subarray(0, 2)),                            // on-wire PAN id
    channel: nodeData[3]
  };
}

// Fixed header-control fields for a NWK-secured unicast ZCL write sent by this
// router. Reproduced from the coordinator's real setpoint writes and validated
// by round-tripping them through zbtk's serializer. The sniffing adapter is not
// an associated stack node, so ViLocal fills in every header itself.
const MAC_FCF = Buffer.from([0x61, 0x88]); // Data, PAN-id compression, ACK req, short dst+src
const MAC_FC = { reserved: false, pan_id_compression: true, ack_request: true, pending: false, security: false, type: 1, src_addr_mode: 2, version: 0, dst_addr_mode: 2, ie_present: false, seqno_suppression: false };
const NWK_FCF = Buffer.from([0x08, 0x02]); // Data, protocol version 2, secured, no source route
const NWK_FCF_DISCOVER = Buffer.from([0x48, 0x02]); // the same, letting the routers on the way discover a route
const NWK_FC = { discovery: 0, proto_version: 2, type: 0, end_device_initiator: false, ext_src: false, ext_dst: false, src_route: false, security: true, multicast: false };
const NWK_RADIUS = 30;
const APS_FCF = Buffer.from([0x40]); // Data, unicast, ACK req, no APS security
const APS_FC = { ext_header: false, ack_req: true, security: false, ack_format: false, delivery: 0, type: 0 };
const APS_FCF_NO_ACK = Buffer.from([0x00]); // the same, without requesting an APS ACK
const APS_FCF_ACK = Buffer.from([0x02]); // APS ACK, with endpoints, cluster and profile
// a Link Status, as the other routers send it: to all neighbors without MAC ACK request, a NWK command with
// the extended source address, for all routers (0xfffc) and only one hop
const MAC_FCF_BROADCAST = Buffer.from([0x41, 0x88]); // Data, PAN-id compression, short dst+src
const MAC_BROADCAST = Buffer.from([0xff, 0xff]);
const NWK_FCF_LINK_STATUS = Buffer.from([0x09, 0x12]); // Command, protocol version 2, secured, extended source
const ALL_ROUTERS = Buffer.from([0xfc, 0xff]);
const COORDINATOR = Buffer.from([0x00, 0x00]); // Vitoconnect
const SEC_SCF = Buffer.from([0x28]); // key id 1 (network key), extended nonce
const SEC_CONTROL = { verified_fc: 0, ext_nonce: true, key_id: 1, sec_level: 0 };

function uint16le(value) {
  const buffer = Buffer.allocUnsafe(2);
  buffer.writeUInt16LE(value & 0xffff);
  return buffer;
}

// The MAC and NWK headers of a NWK-secured frame from this adapter; `nwk` adds the
// payload (zbee_aps or a NWK command) and may override NWK header fields. A
// `broadcast` goes to all neighbors and asks none of them for a MAC ACK.
function secureFrame({ identity, dst16, nextHop = dst16, broadcast = false, discoverRoute = false, networkKey, nwkCounter, keySeqno = 0, macSeqNo, nwkSeqNo, nwk }) {
  const frame = {
    fcf: broadcast ? MAC_FCF_BROADCAST : MAC_FCF, fc: { ...MAC_FC, ack_request: !broadcast },
    seq_no: macSeqNo & 0xff,
    dst_pan: identity.panId,
    dst16: Buffer.from(broadcast ? MAC_BROADCAST : nextHop),
    src16: identity.src16,
    zbee_nwk: {
      fcf: discoverRoute ? NWK_FCF_DISCOVER : NWK_FCF, fc: { ...NWK_FC, discovery: discoverRoute ? 1 : 0 },
      dst: Buffer.from(dst16),
      src: identity.src16,
      radius: NWK_RADIUS,
      seqno: nwkSeqNo & 0xff,
      sec: {
        scf: SEC_SCF, sc: { ...SEC_CONTROL },
        counter: nwkCounter >>> 0,
        src64: identity.src64,
        key_seqno: keySeqno & 0xff
      },
      ...nwk
    }
  };
  return serialize(frame, 'wpan', { networkKey });
}

// Build a complete, NWK-secured IEEE 802.15.4 frame carrying a ZCL payload.
// `zcl` is a parsed zbee_zcl object (from zbtk) — e.g. the output of parsing the
// payload that attribute-commands.js already produces for the router path.
// `dst16` is the NWK destination and `nextHop` the MAC destination (both
// on-wire), e.g. the parent router of a sleepy end device. `apsAckRequest`
// asks the device for an APS ACK (as the coordinator does), and `discoverRoute`
// lets the routers on the way discover a route to `dst16`. Instead of `zcl`,
// a frame can carry a parsed zbee_zdp object (`zdp`), or be an APS ACK
// (`apsAck`) of the APS counter `apsCounter`.
export function buildFrame({ identity, dst16, nextHop = dst16, discoverRoute = false, zcl, zdp, apsAck = false, cluster, profile, networkKey,
  nwkCounter, apsCounter, keySeqno = 0, macSeqNo, nwkSeqNo, destinationEndpoint = 1, sourceEndpoint = 1, apsAckRequest = true }) {
  const ackRequest = apsAckRequest && !apsAck;
  return secureFrame({
    identity, dst16, nextHop, discoverRoute, networkKey, nwkCounter, keySeqno, macSeqNo, nwkSeqNo,
    nwk: {
      zbee_aps: {
        fcf: apsAck ? APS_FCF_ACK : ackRequest ? APS_FCF : APS_FCF_NO_ACK,
        fc: { ...APS_FC, ack_req: ackRequest, type: apsAck ? 2 : 0 },
        dst: destinationEndpoint,
        cluster: uint16le(cluster),
        profile: uint16le(profile),
        src: sourceEndpoint,
        counter: apsCounter & 0xff,
        ...(apsAck ? {} : zdp ? { zbee_zdp: zdp } : { zbee_zcl: zcl })
      },
      // ZCL bytes zbtk does not decode (e.g. the records of a failed Configure Reporting Response)
      payload_tail: apsAck || zdp ? undefined : zcl?.payload_tail
    }
  });
}

// Build a Link Status, which every router sends its neighbors every 15 s: the
// routers it hears, each with the cost of the link from it (incoming) and to it
// (outgoing, 0 while unknown): `links`: [{ address: on-wire short address, incoming, outgoing }].
export function buildLinkStatus({ identity, links, networkKey, nwkCounter, keySeqno, macSeqNo, nwkSeqNo }) {
  return secureFrame({
    identity, dst16: ALL_ROUTERS, broadcast: true, networkKey, nwkCounter, keySeqno, macSeqNo, nwkSeqNo,
    nwk: {
      fcf: NWK_FCF_LINK_STATUS, fc: { ...NWK_FC, type: 1, ext_src: true },
      radius: 1,
      src64: identity.src64,
      cmd: {
        id: Buffer.from([0x08]),
        link: {
          first: true, last: true, count: links.length,
          items: links.map(({ address, incoming, outgoing }) => ({ address: Buffer.from(address), incoming_cost: incoming, outgoing_cost: outgoing }))
        }
      }
    }
  });
}

// Turn the ZCL payload hex that attribute-commands.js produces into the parsed
// zbee_zcl object buildFrame embeds.
export function zclFromPayload(payloadHex) {
  return parse(Buffer.from(payloadHex, 'hex'), 'zbee_zcl');
}

const PROFILE_HA = 260; // 0x0104 Zigbee Home Automation
const ACK_WINDOW_MS = 2_000; // a next hop acknowledges within milliseconds; allow for capture latency
const TRACE_MS = 60_000;     // how long the capture is watched for a submitted frame being relayed / answered

// Format an on-wire (little-endian) short address the way Wireshark shows it.
export function formatShortAddr(onWire) {
  return `0x${Buffer.from(onWire).reverse().toString('hex')}`;
}

// Zigbee PRO Network Status command codes, and the ZCL status codes a Write or
// Read Attributes Response can carry, to name them in diagnostics.
const NWK_STATUS = ['no route available', 'tree link failure', 'non-tree link failure', 'low battery level',
  'no routing capacity', 'no indirect capacity', 'indirect transaction expiry', 'target device unavailable',
  'target address unallocated', 'parent link failure', 'validate route', 'source route failure',
  'many-to-one route failure', 'address conflict', 'verify addresses', 'PAN identifier update',
  'network address update', 'bad frame counter', 'bad key sequence number', 'unknown command'];
const ZCL_STATUS = { 0x00: 'SUCCESS', 0x01: 'FAILURE', 0x7e: 'NOT_AUTHORIZED', 0x80: 'MALFORMED_COMMAND', 0x81: 'UNSUP_COMMAND',
  0x82: 'UNSUP_GENERAL_COMMAND', 0x83: 'UNSUP_MANUF_CLUSTER_COMMAND', 0x84: 'UNSUP_MANUF_GENERAL_COMMAND',
  0x86: 'UNSUPPORTED_ATTRIBUTE', 0x87: 'INVALID_VALUE', 0x88: 'READ_ONLY', 0x89: 'INSUFFICIENT_SPACE', 0x8d: 'INVALID_DATA_TYPE' };
// a Write Attributes No Response (0x05) payload: Occupied Heating Setpoint = 20.00 C
const WRITE_NO_RESPONSE_PROBE = '1000051200' + '29d007';
const formatStatus = (code, names) => `0x${code.toString(16).padStart(2, '0')} (${names[code] ?? 'unknown'})`;

const DELIVERY_TIMEOUT_MS = 12_000; // longer than a parent holds a frame for its sleepy child (≈ 7.7 s), plus a poll
const RESENDS = 2;
const MAX_COUNTER = 0xffffffff;
// the manufacturer code the adapter is paired with, as in the README's set-up (Ember Router's
// -m UBISYS_TECHNOLOGIES_GMBH): manufacturer-specific requests with it are answered like Ember Router does
const MANUFACTURER_CODE = 0x10f2;
const ZDO_ROUTING_TABLE_REQUEST = 0x0032, ZDO_ROUTING_TABLE_RESPONSE = 0x8032;
const MAX_ANSWERING = 8; // frames being answered at a time, as Ember Router queues its answers
const LINK_STATUS_MS = 15_000; // how often routers send their Link Status (nwkLinkStatusPeriod)
const NEIGHBOR_AGE_MS = 3 * LINK_STATUS_MS; // a router not heard for 3 Link Status periods is no longer a neighbor
const MAX_LINKS = 20; // a Link Status of this adapter stays within one frame
const UNCONFIRMED_COST = 7; // the poorest link cost, for a router heard that does not report hearing this adapter yet
// Network Status codes after which a parent could not deliver yet, but a resent frame can get through
const RESEND_ON_STATUS = new Set([0x05, 0x06]); // no indirect capacity, indirect transaction expiry
// Network Status codes rejecting this adapter's security state, never worked around by resending
const REJECTED_STATUS = new Set([0x11, 0x12]); // bad frame counter, bad key sequence number

/**
 * Create a writer that turns ZCL payloads into on-air frame bytes for the
 * sniffing adapter, keeping all key, counter and addressing state in ViLocal.
 *
 * The outgoing NWK frame counter continues from the token backup the way the
 * adapter's firmware does after a boot: at the start of the block after the
 * token's, which is persisted before the first frame uses it (see reserve()), so
 * a restart (or restoring the backup to the router with
 * `ember-router tokens --restore`) never reuses a counter.
 *
 * `send()` hands each frame to `transmit(frame, info)` and follows its delivery
 * in the capture, because a single raw transmit has no stack retries: a frame
 * the next hop reports as undeliverable (Network Status "indirect transaction
 * expiry" / "no indirect capacity"), or that shows neither a relay nor a reply
 * within `deliveryTimeoutMs`, is resent up to `resends` times. A resend is a new
 * frame (new NWK frame counter, MAC / NWK sequence numbers and current next hop)
 * carrying the same APS counter and ZCL payload, so the device's APS duplicate
 * rejection drops it should an earlier copy have arrived after all; the
 * supported writes set absolute values, so even a late duplicate is harmless.
 *
 * By default a frame requests an APS ACK, and ViLocal writes with ZCL Write
 * Attributes, as the coordinator does. The device then replies to this adapter,
 * which cannot acknowledge anything while sniffing, so the network retries and
 * searches for a route to it. With `writeWithoutResponse` frames request no APS
 * ACK and the caller writes with Write Attributes No Response (see
 * attributeCommand's `noResponse`), so nothing is addressed to the adapter; the
 * captured relay then is the only delivery evidence.
 *
 * With `readAfterWrite` (the default), a write sent with a `readBack` is followed
 * by a Read Attributes of the same attributes once the capture shows it
 * delivered, as Vitoconnect does after each write. The read is a command of its
 * own, resent like a write; the captured response is published like any other.
 *
 * Like a router, the adapter answers what is addressed to it (see `answer()`
 * in observe), as paired in the README's set-up (see MANUFACTURER_CODE).
 */
export async function createActiveSniffer({ tokenFile, stateFile = tokenFile, networkKey, transmit,
  log = { info: console.error, warn: console.warn }, resends = RESENDS, deliveryTimeoutMs = DELIVERY_TIMEOUT_MS, writeWithoutResponse = false, readAfterWrite = true }) {
  if (!tokenFile) {
    throw new Error('active sniffing requires a "token_file" (the adapter\'s NVM3 token backup).');
  }
  if (typeof writeWithoutResponse !== 'boolean') {
    throw new TypeError('active sniffing "write_without_response" must be true or false.');
  }
  if (typeof readAfterWrite !== 'boolean') {
    throw new TypeError('active sniffing "read_after_write" must be true or false.');
  }
  if (writeWithoutResponse) {
    try {
      zclFromPayload(WRITE_NO_RESPONSE_PROBE);
    } catch {
      throw new Error('active sniffing "write_without_response" requires zbtk 3.2.1 or later (Write Attributes No Response).');
    }
  }
  const key = Buffer.isBuffer(networkKey)
    ? networkKey
    : Buffer.from(String(networkKey ?? '').replace(/[^0-9a-fA-F]/g, ''), 'hex');
  if (key.length !== 16) {
    throw new Error('active sniffing requires a 16-byte "network_key".');
  }

  let tokens = parseTokens(await readFile(tokenFile, 'utf8'));
  if (stateFile !== tokenFile) {
    // the counters advance in a separate state file: resume from it once it
    // exists, but never below the counters of the token backup
    const state = await readFile(stateFile, 'utf8').then(parseTokens, error => {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    });
    if (state) {
      if (!readIdentity(state).src64.equals(readIdentity(tokens).src64)) {
        throw new Error('active sniffing "token_state_file" belongs to another adapter than "token_file".');
      }
      for (const nvm3Key of [NVM3KEY_STACK_NONCE_COUNTER, NVM3KEY_STACK_APS_FRAME_COUNTER]) {
        const counter = tokenFor(state, nvm3Key), initial = tokenFor(tokens, nvm3Key);
        if (counter.readUInt32LE(0) < initial.readUInt32LE(0)) {
          initial.copy(counter, 0, 0, 4);
        }
      }
      tokens = state;
    }
  }
  const identity = readIdentity(tokens);
  const nonceToken = tokenFor(tokens, NVM3KEY_STACK_NONCE_COUNTER);

  // the token holds the block of NWK frame counters in use: like the adapter's firmware
  // after a boot, continue at the start of the next block
  let reservedBlock = nonceToken.readUInt32LE(0);
  let nwkCounter = (reservedBlock + 1) * NONCE_COUNTER_BLOCK;
  // MAC and NWK sequence numbers and the APS counter are rolling bytes used only
  // for duplicate rejection, so a random start that increments per frame is
  // sufficient. (The APS frame counter token is left alone: ViLocal sends no
  // APS-secured frames.)
  let macSeqNo = (Math.random() * 0x100) & 0xff;
  let nwkSeqNo = (Math.random() * 0x100) & 0xff;
  let apsCounter = (Math.random() * 0x100) & 0xff;
  let writes = Promise.resolve();
  // A sleepy end device only listens right after polling its parent, so a frame
  // for it has to be handed to that parent at the MAC layer (as the coordinator
  // does). Parents are learned from the MAC Data Requests (polls) in the capture:
  // on-wire child short address (hex) -> { parent: on-wire short address, at: time of the poll }.
  const parents = new Map();
  let submitted = []; // recently built frames (one per attempt of a command), traced through the capture
  const pending = new Set(); // tracked commands not yet settled, including ones still reserving their first frame
  const reported = new Map(); // frames already reported (retransmissions keep NWK source + sequence number)
  const answered = new Map(), answeredAps = new Map(); // frames (NWK source + sequence number) and APS frames already answered
  // routers heard sending their Link Status: on-wire short address (hex) -> { address, at,
  // cost: the link cost from this adapter they report, while they list it }
  const neighbors = new Map();
  const respondZcl = createRequestResponder(MANUFACTURER_CODE); // the ZCL answers of Ember Router's --answer-coordinator-requests
  let answering = 0;
  const capturing = Promise.withResolvers(); // resolved by the first captured packet

  // The token file holds the block of the NWK frame counters in use, as the
  // firmware keeps it, so it is rewritten only once every 4096 frames. A restart
  // continues at the next block: it may skip counters, never reuse one.
  let reservation = Promise.resolve();
  async function persist(block) {
    nonceToken.writeUInt32LE(block, 0);
    const temp = `${stateFile}.tmp`;
    await writeFile(temp, serializeTokens(tokens).toString('hex'), { mode: 0o600 });
    await rename(temp, stateFile);
  }

  // A command is one ZCL payload for one device; every attempt to deliver it is a separate frame.
  // `addr` is the destination short address buffer as held by ViLocal's address
  // table (findDeviceAddr), i.e. the reverse of the on-wire order. `apsAckRequest`
  // overrides the default of requesting an APS ACK unless writing without response.
  function createCommand({ addr, payload, cluster, profile = PROFILE_HA, endpoint = 1, label, apsAckRequest = !writeWithoutResponse }, tracked) {
    const dst16 = Buffer.from(addr).reverse();
    const zcl = zclFromPayload(payload);
    // commands of the same kind (e.g. writes) for the same attributes of the same device endpoint supersede
    // each other, so a read never stops a write from being resent
    const target = [dst16.toString('hex'), cluster, endpoint, zcl.cmd?.id?.toString('hex'),
      ...(zcl.attrs ?? []).map(attr => attr.id?.toString('hex'))].join('/');
    return {
      dst16, zcl, zclSeqNo: zcl.cmd?.tsn, cluster, profile, endpoint, apsAckRequest, tracked, target, attempts: 0,
      label: label ?? `ZCL payload for ${formatShortAddr(dst16)}`,
      delivered: Promise.withResolvers() // resolves with whether the capture showed the command delivered
    };
  }

  // Reserve a new NWK frame counter and MAC / NWK sequence numbers (and an APS
  // counter, unless the frame already has one) and hand them to `emit`, which
  // builds and transmits the frame; returns what `emit` returns. The token file
  // must hold the NWK frame counter's block before the frame is ever emitted, so an
  // interrupted send can only skip a counter, never reuse one: if it does not yet,
  // persist the block. `emit` runs as soon as the reservation resolves, so frames
  // go out in the order of their counters: a neighbor drops a frame whose counter
  // is not above one it has already received from this adapter.
  async function reserve(withApsCounter, emit) {
    if (nwkCounter > MAX_COUNTER) {
      throw new Error('active sniffing has used up the outgoing NWK frame counter.');
    }
    const counters = {
      nwkCounter,
      macSeqNo: macSeqNo = (macSeqNo + 1) & 0xff,
      nwkSeqNo: nwkSeqNo = (nwkSeqNo + 1) & 0xff
    };
    nwkCounter++;
    if (withApsCounter) {
      counters.apsCounter = apsCounter = (apsCounter + 1) & 0xff;
    }
    const block = Math.floor(counters.nwkCounter / NONCE_COUNTER_BLOCK);
    if (block > reservedBlock) {
      reservedBlock = block;
      reservation = writes.then(() => persist(block));
      writes = reservation.catch(() => {
        if (reservedBlock === block) { // not persisted, and no newer block either: the next frame persists again
          reservedBlock = -1;
        }
      });
    }
    await reservation;
    return emit(counters);
  }

  // A router hands a frame to a router it has a link to, which routes it on. The adapter
  // knows which routers hear it from their Link Status: if the parent a sleepy device
  // polls does not list the adapter, or a router addressed directly is heard but does
  // not list it, the frame goes to Vitoconnect, or else to the router with the best
  // link to the adapter, among those listing it, which discovers the route on.
  // Returns undefined to hand the frame to `hop` itself.
  function relayFor(hop, parent) {
    const heard = neighbors.get(hop.toString('hex'));
    if (heard?.cost !== undefined || (!heard && !parent)) {
      return undefined;
    }
    const listing = [...neighbors.values()].filter(neighbor => neighbor.cost !== undefined);
    return (listing.find(neighbor => neighbor.address.equals(COORDINATOR)) ?? listing.sort((a, b) => a.cost - b.cost)[0])?.address;
  }

  // Build the next attempt of a command and hand it to `emit` (see reserve()).
  async function buildAttempt(command, now, emit = info => info) {
    const poll = parents.get(command.dst16.toString('hex'));
    const hop = poll?.parent ?? command.dst16; // routers and rx-on devices are addressed directly
    const relay = relayFor(hop, poll !== undefined);
    const nextHop = relay ?? hop;
    const attempt = ++command.attempts;
    return reserve(command.apsCounter === undefined, counters => {
      command.apsCounter ??= counters.apsCounter; // all attempts of a command share its APS counter
      const { nwkCounter: useNwk, macSeqNo: useMacSeqNo, nwkSeqNo: useNwkSeqNo } = counters;
      const frame = buildFrame({
        identity, dst16: command.dst16, nextHop, discoverRoute: relay !== undefined, zcl: command.zcl, cluster: command.cluster, profile: command.profile, networkKey: key,
        nwkCounter: useNwk, apsCounter: command.apsCounter, macSeqNo: useMacSeqNo, nwkSeqNo: useNwkSeqNo, destinationEndpoint: command.endpoint,
        apsAckRequest: command.apsAckRequest
      });
      submitted = submitted.filter(sent => now - sent.at < TRACE_MS);
      submitted.push({ command, nwkCounter: useNwk, macSeqNo: useMacSeqNo, nwkSeqNo: useNwkSeqNo, nextHop, at: now });
      return emit({
        frame, label: command.label, attempt, attempts: resends + 1,
        nwkCounter: useNwk, apsCounter: command.apsCounter, macSeqNo: useMacSeqNo, nwkSeqNo: useNwkSeqNo,
        dst16: command.dst16, nextHop, viaParent: poll !== undefined, lastPollMs: poll && now - poll.at, relayFor: relay && hop
      });
    });
  }

  // Send a frame the adapter sends on its own as a router (an answer, a Link
  // Status): once, without following its delivery. `frameOf(counters)` builds it.
  async function sendRoutine({ label, route, dst16, nextHop, withApsCounter = false }, frameOf) {
    await reserve(withApsCounter, counters =>
      transmit(frameOf(counters), { label, routine: true, attempt: 1, attempts: 1, ...counters, dst16, nextHop, route }));
  }

  // `delivered`: the capture showed the command arriving (else it was superseded, given up or refused)
  function settle(command, delivered = false) {
    command.settled = true;
    pending.delete(command);
    clearTimeout(command.timer);
    command.delivered.resolve(delivered);
  }

  async function attempt(command) {
    clearTimeout(command.timer);
    try {
      return await buildAttempt(command, Date.now(), info => {
        if (!command.settled) { // a newer write may have superseded it while its counters were persisted
          command.timer = setTimeout(() => resend(command, `no relay or reply within ${deliveryTimeoutMs / 1000} s`), deliveryTimeoutMs);
          command.timer.unref?.();
        }
        transmit(info.frame, info);
        return info;
      });
    } catch (error) { // the counters could not be persisted: nothing was sent, and nothing will be resent
      settle(command);
      throw error;
    }
  }

  function resend(command, reason) {
    if (command.settled) {
      return;
    }
    if (command.attempts > resends) {
      settle(command);
      const acked = submitted.some(sent => sent.command === command && sent.acked);
      log.warn(`Active sniffing: giving up on ${command.label} after ${command.attempts} attempts (${reason}${acked ? '' : ', and no MAC ACK captured for any of them'})`);
      return;
    }
    log.info(`Active sniffing: resending ${command.label} (attempt ${command.attempts + 1} of ${resends + 1}) after ${reason}`);
    attempt(command).catch(error => log.warn(`Active sniffing: could not resend ${command.label}: ${error.message}`));
  }

  // Build one frame for a ZCL payload, hand it to `transmit` and follow its
  // delivery, resending as described above. Resolves with the first attempt.
  // A newer write of the same attributes supersedes a pending one, so a resend
  // can never overwrite a newer value with an older one. No counter orders
  // writes: a resend needs a new NWK frame counter (NWK security is checked hop
  // by hop, and the next hop may already have accepted the old one before the
  // frame expired), APS duplicate rejection only drops a recently received
  // identical APS counter, and the ZCL sequence number only matches responses.
  // `readBack` resolves to the payload of the Read Attributes sent once the
  // write is delivered (with `readAfterWrite`), so a resent write never arrives
  // after its read.
  async function send({ readBack, ...command }) {
    if (typeof transmit !== 'function') {
      throw new Error('active sniffing requires a transmit function to send frames.');
    }
    const newer = createCommand(command, true);
    for (const older of pending) {
      if (older.target === newer.target) {
        settle(older);
        log.info(`Active sniffing: no longer resending ${older.label}: superseded by a newer ${newer.zcl.cmd?.id?.[0] === 0x00 ? 'read' : 'write'}`);
      }
    }
    pending.add(newer);
    const first = await attempt(newer);
    if (readBack && readAfterWrite) {
      const label = `read-back of ${newer.label}`;
      newer.delivered.promise
        .then(async delivered => delivered && send({ ...command, payload: await readBack(), label }))
        .catch(error => log.warn(`Active sniffing: could not send the ${label}: ${error.message}`));
    }
    return first;
  }

  // whether a key is new within the trace window, e.g. a captured frame however often it is retransmitted or relayed
  function firstSeen(seen, key, now) {
    for (const [seenKey, at] of seen) {
      now - at >= TRACE_MS && seen.delete(seenKey);
    }
    if (seen.has(key)) {
      return false;
    }
    seen.set(key, now);
    return true;
  }
  // report a captured frame once, however often it is retransmitted or relayed
  const firstReport = (key, now) => firstSeen(reported, key, now);

  // A router's Link Status lists the routers it hears, with the cost of each
  // link. The adapter hears this router, so it lists it in its own Link Status,
  // as a router does; a router listing the adapter hears it as well. Returns a
  // diagnostic line when a router starts or stops listing the adapter.
  function learnLinks(nwk, now) {
    const link = nwk.cmd.link, key = nwk.src.toString('hex');
    if (!Array.isArray(link?.items)) {
      return undefined;
    }
    const listed = link.items.find(item => Buffer.isBuffer(item.address) && item.address.equals(identity.src16));
    const known = neighbors.get(key);
    // the cost of the link from this adapter, as the router measures it; a partial Link Status keeps the last one
    const cost = listed?.incoming_cost >= 1 ? listed.incoming_cost : link.first && link.last ? undefined : known?.cost;
    neighbors.set(key, { address: Buffer.from(nwk.src), cost, at: now });
    if (cost !== undefined && cost !== known?.cost) {
      return `Active sniffing: ${formatShortAddr(nwk.src)} lists this adapter in its Link Status, with link cost ${cost}`;
    } else if (cost === undefined && known?.cost !== undefined) {
      return `Active sniffing: ${formatShortAddr(nwk.src)} no longer lists this adapter in its Link Status`;
    }
    return undefined;
  }

  // Answer a frame addressed to this adapter the way a router does: in router
  // mode the adapter's firmware sends the APS ACK and answers ZDO requests, and
  // Ember Router answers the coordinator's ZCL requests (the same answers are
  // used here). Of the ZDO requests, the adapter answers the routing table
  // request Vitoconnect checks its routers with, with an empty table: it routes
  // nothing. Each frame is answered once, when the hop delivering it to this
  // adapter sends it, and through that hop. A retried request only gets its APS
  // ACK again, as a router's APS duplicate rejection drops the retry.
  function answer(wpan, nwk, now) {
    const aps = nwk.zbee_aps;
    if (typeof transmit !== 'function' || !nwk.fc?.security || aps?.fc?.type !== 0 || aps.fc.security ||
      !Buffer.isBuffer(wpan.src16) || !Buffer.isBuffer(wpan.dst16) || !wpan.dst16.equals(identity.src16) ||
      answering >= MAX_ANSWERING || !firstSeen(answered, `${nwk.src.toString('hex')}/${nwk.seqno}`, now)) {
      return;
    }
    const cluster = aps.cluster.readUInt16LE(0), profile = aps.profile.readUInt16LE(0);
    const answers = [];
    if (aps.fc.ack_req) {
      answers.push({
        label: `APS ACK of APS counter ${aps.counter}`,
        frame: { apsAck: true, cluster, profile, destinationEndpoint: aps.src, sourceEndpoint: aps.dst, apsCounter: aps.counter }
      });
    }
    if (firstSeen(answeredAps, `${nwk.src.toString('hex')}/${aps.counter}`, now)) {
      try {
        if (profile === 0x0000 && cluster === ZDO_ROUTING_TABLE_REQUEST && aps.zbee_zdp) {
          answers.push({
            label: 'routing table response',
            frame: {
              cluster: ZDO_ROUTING_TABLE_RESPONSE, profile, destinationEndpoint: 0, sourceEndpoint: 0, apsAckRequest: false,
              // SUCCESS; no entries in total, from the requested start index
              zdp: { seqno: aps.zbee_zdp.seqno, status: Buffer.from([0x00]), data: Buffer.from([0, aps.zbee_zdp.index ?? 0, 0]) }
            }
          });
        } else if (aps.zbee_zcl) {
          const response = respondZcl({
            sender: nwk.src.readUInt16LE(0), profileId: profile, sourceEndpoint: aps.src, destinationEndpoint: aps.dst, clusterId: cluster,
            payload: Buffer.concat([serialize(aps.zbee_zcl, 'zbee_zcl'), nwk.payload_tail ?? Buffer.alloc(0)])
          });
          response && answers.push({
            label: `ZCL response to command 0x${aps.zbee_zcl.cmd.id.toString('hex')} on cluster ${formatShortAddr(aps.cluster)}`,
            frame: {
              cluster: response.clusterId, profile: response.profileId, destinationEndpoint: response.destinationEndpoint,
              sourceEndpoint: response.sourceEndpoint, apsAckRequest: false, zcl: parse(response.payload, 'zbee_zcl')
            }
          });
        }
      } catch (error) {
        log.warn(`Active sniffing: could not answer ${formatShortAddr(nwk.src)}: ${error.message}`);
      }
    }

    if (!answers.length) {
      return;
    }
    const dst16 = Buffer.from(nwk.src), nextHop = Buffer.from(wpan.src16);
    const route = nextHop.equals(dst16)
      ? `MAC next hop ${formatShortAddr(nextHop)} (direct, as the request came)`
      : `MAC next hop ${formatShortAddr(nextHop)} (the hop the request came from)`;
    answering++;
    (async () => {
      for (const { label, frame } of answers) { // in order: the APS ACK before the answer
        await sendRoutine({ label: `${label} for ${formatShortAddr(dst16)}`, route, dst16, nextHop, withApsCounter: !frame.apsAck },
          counters => buildFrame({ identity, dst16, nextHop, networkKey: key, ...counters, ...frame }));
      }
    })().catch(error => log.warn(`Active sniffing: could not answer ${formatShortAddr(dst16)}: ${error.message}`))
      .finally(() => { answering--; });
  }

  return {
    identity,
    writeWithoutResponse,
    readAfterWrite,
    // Resolves once the capture delivers its first packet: the adapter is then
    // sniffing, so a frame handed to the transport goes on air right away.
    capturing: capturing.promise,
    // Build one frame for a ZCL payload, without transmitting it or following its delivery.
    async build(command, now = Date.now()) {
      return buildAttempt(createCommand(command, false), now);
    },
    send,

    // Send a Link Status now and then every `intervalMs`, as every router does.
    // It lists the routers this adapter hears. For a router that lists the
    // adapter, it uses the cost the router reports for the link, in both
    // directions: the adapter cannot measure link quality while sniffing. For
    // any other router, it reports the poorest cost and the cost to the router
    // as unknown, as a router does for a neighbor that does not list it yet.
    // Returns a function that stops it.
    startLinkStatus(intervalMs = LINK_STATUS_MS) {
      if (typeof transmit !== 'function') {
        throw new Error('active sniffing requires a transmit function to send frames.');
      }
      const sendLinkStatus = () => {
        const now = Date.now();
        for (const [key, neighbor] of neighbors) {
          now - neighbor.at >= NEIGHBOR_AGE_MS && neighbors.delete(key);
        }
        const links = [...neighbors.values()].sort((a, b) => a.address.readUInt16LE(0) - b.address.readUInt16LE(0)).slice(0, MAX_LINKS)
          .map(({ address, cost }) => ({ address, incoming: cost ?? UNCONFIRMED_COST, outgoing: cost ?? 0 }));
        const listed = links.map(({ address, outgoing }) => outgoing
          ? `${formatShortAddr(address)} with link cost ${outgoing}`
          : `${formatShortAddr(address)} not listing this adapter yet`).join(', ');
        sendRoutine({ label: `Link Status (${listed || 'no router heard yet'})`, route: 'to all neighboring routers', dst16: ALL_ROUTERS, nextHop: MAC_BROADCAST },
          counters => buildLinkStatus({ identity, links, networkKey: key, ...counters }))
          .catch(error => log.warn(`Active sniffing: could not send the Link Status: ${error.message}`));
      };
      sendLinkStatus();
      const timer = setInterval(sendLinkStatus, intervalMs);
      timer.unref?.();
      return () => clearInterval(timer);
    },

    // Inspect one captured packet (a zbtk cap filter context). Learns the parents
    // of sleepy end devices from their polls, and returns a diagnostic line when
    // the capture shows what happened to a recently built frame (else undefined):
    // - a MAC ACK carrying its MAC sequence number (the next hop's radio received
    //   it; matched by sequence number and time only, so indicative),
    // - the destination's first poll after the frame was built (a parent only
    //   hands the frame over when its sleepy child polls),
    // - the frame relayed by another node, identified by our NWK source and NWK
    //   sequence number (the next hop accepted its network security),
    // - any frame addressed to this adapter, decoding a Network Status code, a
    //   Write Attributes Response status, the attributes of a Read Attributes
    //   Response and an APS ACK's counter. Retransmissions of the same frame
    //   (same NWK source and sequence number) are reported once,
    // - a route discovery for this adapter (it cannot answer while sniffing).
    // A relay or a reply settles the command of a sent frame, and so does a MAC
    // ACK for a frame sent straight to its destination; a Network Status the next
    // hop sends for its destination may trigger a resend (see above). Frames
    // addressed to this adapter are answered like a router would (see answer()).
    observe({ packet, type }, now = Date.now()) {
      capturing.resolve();
      const wpan = packet?.wpan ?? packet;
      if (!wpan) {
        return undefined;
      }
      submitted = submitted.filter(sent => now - sent.at < TRACE_MS);
      const label = sent => `Active sniffing: frame with NWK frame counter ${sent.nwkCounter}`;
      if (type === 'WPAN_CMD_DATA_REQ') {
        if (!Buffer.isBuffer(wpan.src16) || !Buffer.isBuffer(wpan.dst16)) {
          return undefined;
        }
        parents.set(wpan.src16.toString('hex'), { parent: Buffer.from(wpan.dst16), at: now });
        // only a poll after the next hop acknowledged the frame can collect it, and
        // a parent hands queued frames to its child oldest first
        const sent = submitted.find(sent => sent.acked && !sent.polled && !sent.relayed && wpan.src16.equals(sent.command.dst16));
        if (sent) {
          sent.polled = true;
          return `${label(sent)}: ${formatShortAddr(sent.command.dst16)} polled ${formatShortAddr(wpan.dst16)} ${((now - sent.at) / 1000).toFixed(1)} s after it was built`;
        }
        return undefined;
      }
      const nwk = wpan.zbee_nwk;
      if (Buffer.isBuffer(nwk?.src) && Buffer.isBuffer(nwk?.dst)) { // like a router, whether or not this adapter sent anything
        if (nwk.dst.equals(identity.src16)) {
          answer(wpan, nwk, now);
        } else if (nwk.cmd?.id?.[0] === 0x08) { // Link Status
          return learnLinks(nwk, now);
        }
      }
      if (!submitted.length) {
        return undefined;
      }

      if (type === 'WPAN_ACK') {
        const sent = submitted.find(sent => !sent.acked && sent.macSeqNo === wpan.seq_no && now - sent.at < ACK_WINDOW_MS);
        if (sent) {
          sent.acked = true;
          if (sent.nextHop.equals(sent.command.dst16)) {
            // sent straight to its destination: no relay will follow, and replies may not be solicited
            settle(sent.command, true);
            return `${label(sent)}: captured a MAC ACK with its MAC sequence number ${sent.macSeqNo} (destination ${formatShortAddr(sent.nextHop)} likely received it)`;
          }
          return `${label(sent)}: captured a MAC ACK with its MAC sequence number ${sent.macSeqNo} (next hop ${formatShortAddr(sent.nextHop)} likely received it)`;
        }
        return undefined;
      }

      if (!Buffer.isBuffer(nwk?.src) || !Buffer.isBuffer(nwk?.dst)) {
        return undefined;
      }
      const aps = nwk.zbee_aps, zcl = aps?.zbee_zcl, cmd = nwk.cmd;
      if (nwk.src.equals(identity.src16) && Buffer.isBuffer(wpan.src16) && !wpan.src16.equals(identity.src16)) {
        const sent = submitted.find(sent => !sent.relayed && sent.nwkSeqNo === nwk.seqno && nwk.dst.equals(sent.command.dst16));
        if (sent) {
          sent.relayed = true;
          settle(sent.command, true);
          return `${label(sent)}: relayed by ${formatShortAddr(wpan.src16)} to ${formatShortAddr(wpan.dst16 ?? [])} (the next hop accepted its network security)`;
        }
      } else if (cmd?.id?.[0] === 0x01 && Buffer.isBuffer(cmd.route?.dest) && cmd.route.dest.equals(identity.src16)) { // Route Request
        if (firstReport(`${type}/${nwk.src.toString('hex')}/${cmd.route.id}`, now)) {
          return `Active sniffing: captured a route discovery for this adapter ${formatShortAddr(identity.src16)} started by ${formatShortAddr(nwk.src)} (this adapter cannot answer it while sniffing)`;
        }
      } else if (nwk.dst.equals(identity.src16)) {
        if (!firstReport(`${type}/${nwk.src.toString('hex')}/${nwk.seqno}`, now)) {
          return undefined; // a retransmission or relay of a frame already reported
        }

        let sent, detail = '';
        if (cmd?.id?.[0] === 0x03 && Buffer.isBuffer(cmd.status)) { // Network Status
          const dest = cmd.route?.dest, code = cmd.status[0];
          detail = `: network status ${formatStatus(code, NWK_STATUS)}${Buffer.isBuffer(dest) ? ` for ${formatShortAddr(dest)}` : ''}`;
          const forDest = sent => Buffer.isBuffer(dest) && dest.equals(sent.command.dst16);
          sent = submitted.findLast(sent => forDest(sent) && !sent.command.settled) ?? submitted.findLast(forDest);
          const command = sent?.command;
          if (command?.tracked && !command.settled && REJECTED_STATUS.has(code)) {
            settle(command);
            log.warn(`Active sniffing: not resending ${command.label}: network status ${formatStatus(code, NWK_STATUS)} from ${formatShortAddr(nwk.src)}, so the network does not accept this adapter's frame counter or key, which must not be worked around`);
          } else if (command?.tracked && !command.settled && RESEND_ON_STATUS.has(code)) {
            setImmediate(() => resend(command, `network status ${formatStatus(code, NWK_STATUS)}`)); // after this line is logged
          }
        } else if (zcl?.cmd?.id?.[0] === 0x04 && Buffer.isBuffer(zcl.status)) { // Write Attributes Response
          sent = submitted.findLast(sent => sent.command.zclSeqNo === zcl.cmd.tsn && nwk.src.equals(sent.command.dst16));
          detail = `: write status ${formatStatus(zcl.status[0], ZCL_STATUS)}, ZCL sequence number ${zcl.cmd.tsn}`;
          sent && settle(sent.command, true); // delivered; a rejection is the device's final answer
        } else if (zcl?.cmd?.id?.[0] === 0x01 && Array.isArray(zcl.attrs)) { // Read Attributes Response
          sent = submitted.findLast(sent => sent.command.zclSeqNo === zcl.cmd.tsn && nwk.src.equals(sent.command.dst16));
          const records = zcl.attrs.map(attr => `${formatShortAddr(attr.id ?? [])} ${attr.status?.[0]
            ? `status ${formatStatus(attr.status[0], ZCL_STATUS)}`
            : `= ${Buffer.isBuffer(attr.value) ? `0x${Buffer.from(attr.value).reverse().toString('hex')}` : attr.value}`}`);
          detail = `: read ${records.join(', ')}, ZCL sequence number ${zcl.cmd.tsn}`;
          sent && settle(sent.command, true);
        } else if (zcl?.cmd?.id?.[0] === 0x0b && Buffer.isBuffer(zcl.status)) { // Default Response, e.g. an error for a write without response
          sent = submitted.findLast(sent => sent.command.zclSeqNo === zcl.cmd.tsn && nwk.src.equals(sent.command.dst16));
          const command = Buffer.isBuffer(zcl.cmd.id_rsp) ? ` to ZCL command 0x${zcl.cmd.id_rsp.toString('hex')}` : '';
          detail = `: default response status ${formatStatus(zcl.status[0], ZCL_STATUS)}${command}, ZCL sequence number ${zcl.cmd.tsn}`;
          sent && settle(sent.command, true);
        } else if (type === 'APS_ACK' && aps?.counter !== undefined) {
          sent = submitted.findLast(sent => sent.command.apsCounter === aps.counter && nwk.src.equals(sent.command.dst16));
          detail = `: APS counter ${aps.counter}`;
          sent && settle(sent.command, true);
        }
        return `${sent ? `${label(sent)}: c` : 'Active sniffing: c'}aptured ${type} from ${formatShortAddr(nwk.src)} addressed to this adapter ${formatShortAddr(identity.src16)}${detail} (MAC ${formatShortAddr(wpan.src16 ?? [])} -> ${formatShortAddr(wpan.dst16 ?? [])})`;
      }
      return undefined;
    }
  };
}

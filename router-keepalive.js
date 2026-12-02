import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { encodePacket } from 'ember-router';
import { data } from 'zbtk/type';

// Router keepalive: a Basic attribute report and a manufacturer-specific Identify
// report that tell Vitoconnect (the ViCare gateway, NWK 0x0000) the paired router
// is still alive, so the ViCare app does not show it as timed out. ViLocal sends
// it itself when actively sniffing; run as a script (`node router-keepalive.js
// SEQUENCE`), this file encodes it for Ember Router in shared-adapter mode.

const basicAttributes = [
  [0x0001, 0x20, 1],               // Application Version
  [0x0003, 0x20, 0],               // Hardware Version (unspecified)
  [0x0005, 0x42, 'Zigbee Router'], // Model Identifier
  [0x0007, 0x30, 4],               // Power Source (DC)
  [0x0004, 0x42, 'Generic'],       // Manufacturer Name
  [0x0000, 0x20, 8],               // ZCL Version
  [0xfffd, 0x21, 2]                // Cluster Revision
];
const identifyAttributes = [[0x4000, 0x10, false]]; // the idle pairing-button value
const viessmannManufacturerCode = 0x1221;

function report(sequence, attributes, manufacturerCode) {
  // Server-to-client Report Attributes with default responses disabled.
  const header = manufacturerCode === undefined
    ? Buffer.from([0x18, sequence, 0x0a])
    : Buffer.from([0x1c, manufacturerCode & 0xff, manufacturerCode >> 8, sequence, 0x0a]);
  const records = attributes.flatMap(([id, type, value]) => [
    Buffer.from([id & 0xff, id >> 8, type]),
    data[type].encode(value)
  ]);
  return Buffer.concat([header, ...records]).toString('hex');
}

/**
 * The keepalive reports as ZCL payloads (hex) for Vitoconnect, in sending order.
 *
 * @param {number} sequence the ZCL sequence number of the Basic report
 * @param {number} [identifySequence] the ZCL sequence number of the Identify report
 * @returns {{ name: string, clusterId: number, payload: string }[]} the reports
 */
export function keepaliveReports(sequence, identifySequence = (sequence + 1) & 0xff) {
  return [
    { name: 'Basic report', clusterId: 0x0000, payload: report(sequence, basicAttributes) },
    { name: 'Identify report', clusterId: 0x0003, payload: report(identifySequence, identifyAttributes, viessmannManufacturerCode) }
  ];
}

// the longest interval setInterval supports (2^31 - 1 ms); Node fires longer ones after 1 ms
const maxKeepaliveSeconds = Math.floor((2 ** 31 - 1) / 1000);

/**
 * Parse a keepalive interval in whole seconds, e.g. from VILOCAL_ROUTER_KEEPALIVE_SECONDS.
 *
 * @param {string|undefined} value the configured interval
 * @returns {number|undefined} the interval in seconds, or undefined when not configured
 */
export function parseKeepaliveSeconds(value) {
  if (value === undefined || value === '') {
    return undefined;
  }
  if (!/^[1-9]\d{0,9}$/.test(String(value)) || Number(value) > maxKeepaliveSeconds) {
    throw new TypeError(`The router keepalive interval must be a whole number of seconds from 1 to ${maxKeepaliveSeconds}.`);
  }
  return Number(value);
}

/**
 * Send the keepalive now and then every `intervalSeconds`, until stopped.
 *
 * @param {object} options the options
 * @param {number} options.intervalSeconds the interval between keepalives
 * @param {() => Promise<void>} options.send sends one keepalive
 * @param {(message: string) => void} [options.log] logs a failed keepalive
 * @returns {() => void} stops the keepalive
 */
export function startKeepalive({ intervalSeconds, send, log = console.warn }) {
  const run = () => send().catch(error => log(`Could not send the router keepalive: ${error.message}`));
  run();
  const timer = setInterval(run, intervalSeconds * 1000);
  timer.unref?.();
  return () => clearInterval(timer);
}

// Run as a script: write both reports, encoded for Ember Router, to stdout.
function isMain() {
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch { // e.g. `node index`: argv[1] is no existing file, so this module was imported
    return false;
  }
}
if (process.argv[1] && isMain()) {
  const sequenceArgument = process.argv[2] ?? '';
  const sequence = Number(sequenceArgument);
  if (!/^\d+$/.test(sequenceArgument) || sequence > 0xff) {
    throw new Error('Expected a ZCL sequence number from 0 to 255.');
  }
  process.stdout.write(Buffer.concat(keepaliveReports(sequence)
    .map(({ clusterId, payload }) => encodePacket({ destination: 0, clusterId, payload }))));
}

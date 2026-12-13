import { fromHex as rawFromHex, toHex as rawToHex, compareHex as rawCompareHex } from 'zbtk/utils';

// ViLocal always uses the 0x prefix, regardless of ZBTK_UTILS_HEX_PREFIX
const HEX_PREFIX = '0x';

export function fromHex(data, reverse) {
  return rawFromHex(data, HEX_PREFIX, reverse);
}

export function toHex(data, reverse) {
  return rawToHex(data, HEX_PREFIX, 0, reverse);
}

export function compareHex(dataA, dataB) {
  return rawCompareHex(dataA, dataB, HEX_PREFIX);
}

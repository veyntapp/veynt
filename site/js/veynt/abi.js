// Minimal ABI encoding/decoding for the few calls Veynt makes. No libraries.

export const strip = (h) => (h || '').replace(/^0x/, '');
export const word = (v) => BigInt(v).toString(16).padStart(64, '0');
export const addrWord = (a) => strip(a).toLowerCase().padStart(64, '0');

/** Split return data into 32-byte words (BigInt). */
export function words(hex) {
  const b = strip(hex);
  const out = [];
  for (let i = 0; i + 64 <= b.length; i += 64) out.push(BigInt('0x' + b.slice(i, i + 64)));
  return out;
}

export const toAddr = (w) => '0x' + (w & ((1n << 160n) - 1n)).toString(16).padStart(40, '0');

/** Read the word at a byte offset of a hex blob (no 0x). */
const at = (b, byteOff) => BigInt('0x' + b.slice(byteOff * 2, byteOff * 2 + 64));

/** Multicall3.aggregate3((address target, bool allowFailure, bytes callData)[]) with allowFailure = true. */
export function encodeAggregate3(calls) {
  const elems = calls.map((c) => {
    const d = strip(c.data);
    const padded = d.padEnd(Math.ceil(d.length / 64) * 64, '0');
    return addrWord(c.target) + word(1) + word(0x60) + word(d.length / 2) + padded;
  });
  let head = '';
  let offset = calls.length * 32;
  for (const e of elems) {
    head += word(offset);
    offset += e.length / 2;
  }
  return '0x82ad56cb' + word(0x20) + word(calls.length) + head + elems.join('');
}

/** Decode aggregate3's (bool success, bytes returnData)[] result. */
export function decodeAggregate3(hex) {
  const b = strip(hex);
  const arr = Number(at(b, 0));
  const n = Number(at(b, arr));
  const base = arr + 32;
  const out = [];
  for (let i = 0; i < n; i++) {
    const eo = base + Number(at(b, base + 32 * i));
    const success = at(b, eo) !== 0n;
    const bo = eo + Number(at(b, eo + 32));
    const len = Number(at(b, bo));
    out.push({ success, data: '0x' + b.slice((bo + 32) * 2, (bo + 32 + len) * 2) });
  }
  return out;
}

/** Decode a single address[] return value. */
export function decodeAddressArray(hex) {
  const b = strip(hex);
  const off = Number(at(b, 0));
  const n = Number(at(b, off));
  const out = [];
  for (let i = 0; i < n; i++) out.push(toAddr(at(b, off + 32 + 32 * i)));
  return out;
}

/** Decode an ERC-20 symbol(): normally a string, but some old tokens (e.g. MKR) return bytes32. */
export function decodeString(hex) {
  const b = strip(hex);
  const bytesToText = (h) => new TextDecoder().decode(new Uint8Array(h.match(/../g)?.map((x) => parseInt(x, 16)) || []));
  if (b.length === 64) return bytesToText(b).replace(/\0+$/g, '');
  const off = Number(at(b, 0));
  const len = Number(at(b, off));
  return bytesToText(b.slice((off + 32) * 2, (off + 32 + len) * 2));
}

import type { NtpSample, Result } from "../core/ports.js";

const packetBytes = 48;
const referenceIdOffset = 12;
const originateOffset = 24;
const receiveOffset = 32;
const transmitOffset = 40;
const unixEpochInNtpSeconds = 2_208_988_800n;
const unitsPerSecond = 2 ** 32;
const halfEraSeconds = 2 ** 31;

export interface SntpRequest {
  readonly packet: Uint8Array;
  readonly sentAt: number;
  readonly transmitTimestamp: bigint;
}

export type SntpPacketError =
  | { readonly code: "kiss-o-death"; readonly kissCode: string }
  | { readonly code: "invalid-stratum"; readonly stratum: number }
  | {
    readonly code: "invalid-clock-time" | "short-packet" | "invalid-mode" | "invalid-version" |
      "unsynchronized" | "originate-mismatch" | "missing-server-timestamp" | "invalid-timing";
  };

function toNtpTimestamp(unixSeconds: number): bigint | undefined {
  const seconds = Math.floor(unixSeconds);
  if (!Number.isSafeInteger(seconds)) {
    return undefined;
  }
  const fraction = Math.floor((unixSeconds - seconds) * unitsPerSecond);
  return BigInt.asUintN(64, ((BigInt(seconds) + unixEpochInNtpSeconds) << 32n) + BigInt(fraction));
}

// RFC 5905 §§6, 8. Vorzeichenbehaftete Differenzen im 64-Bit-Format bleiben beim Era-Wechsel korrekt.
function timestampDifference(later: bigint, earlier: bigint): bigint {
  return BigInt.asIntN(64, later - earlier);
}

/** t1 auf der lokalen Uhr in Unix-Sekunden. */
export function createSntpRequest(sentAt: number): Result<SntpRequest, SntpPacketError> {
  const transmitTimestamp = toNtpTimestamp(sentAt);
  if (transmitTimestamp === undefined || transmitTimestamp === 0n) {
    return { ok: false, error: { code: "invalid-clock-time" } };
  }
  const packet = new Uint8Array(packetBytes);
  packet[0] = (4 << 3) | 3;
  new DataView(packet.buffer).setBigUint64(transmitOffset, transmitTimestamp, false);
  return { ok: true, value: { packet, sentAt, transmitTimestamp } };
}

/** t4 auf derselben lokalen Uhr wie t1. Offset und RTT sind in Sekunden. */
export function parseSntpResponse(
  packet: Uint8Array,
  request: SntpRequest,
  receivedAt: number,
): Result<NtpSample, SntpPacketError> {
  if (packet.byteLength < packetBytes) {
    return { ok: false, error: { code: "short-packet" } };
  }
  const flags = packet[0];
  if ((flags & 7) !== 4) {
    return { ok: false, error: { code: "invalid-mode" } };
  }
  if (((flags >> 3) & 7) !== 4) {
    return { ok: false, error: { code: "invalid-version" } };
  }

  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
  const t1 = request.transmitTimestamp;
  if (view.getBigUint64(originateOffset, false) !== t1) {
    return { ok: false, error: { code: "originate-mismatch" } };
  }
  const stratum = packet[1];
  if (stratum === 0) {
    const kissCode = String.fromCharCode(...packet.subarray(referenceIdOffset, referenceIdOffset + 4));
    if (/^[A-Z][A-Z\d]{3}$/.test(kissCode)) {
      return { ok: false, error: { code: "kiss-o-death", kissCode } };
    }
  }
  if (stratum === 0 || stratum > 15) {
    return { ok: false, error: { code: "invalid-stratum", stratum } };
  }
  if ((flags >> 6) === 3) {
    return { ok: false, error: { code: "unsynchronized" } };
  }

  const t2 = view.getBigUint64(receiveOffset, false);
  const t3 = view.getBigUint64(transmitOffset, false);
  if (t2 === 0n || t3 === 0n) {
    return { ok: false, error: { code: "missing-server-timestamp" } };
  }
  const t4 = toNtpTimestamp(receivedAt);
  if (t4 === undefined) {
    return { ok: false, error: { code: "invalid-clock-time" } };
  }
  const elapsed = receivedAt - request.sentAt;
  const serverProcessing = timestampDifference(t3, t2);
  const roundTrip = timestampDifference(t4, t1) - serverProcessing;
  if (elapsed < 0 || elapsed >= halfEraSeconds || serverProcessing < 0n || roundTrip < 0n) {
    return { ok: false, error: { code: "invalid-timing" } };
  }
  return {
    ok: true,
    value: {
      offset: Number(timestampDifference(t2, t1) + timestampDifference(t3, t4)) / (2 * unitsPerSecond),
      rtt: Number(roundTrip) / unitsPerSecond,
    },
  };
}

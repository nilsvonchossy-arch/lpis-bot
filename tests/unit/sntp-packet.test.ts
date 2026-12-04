import { expect, test } from "vitest";
import { createSntpRequest, parseSntpResponse } from "../../src/adapters/sntp-packet.js";

const response = Buffer.from(
  "240200ec0000000000000000c0000201" +
  "83aa7e8000000000" + // Referenz
  "83aa7e8040000000" + // t1 = 0,25
  "83aa7e80a0000000" + // t2 = 0,625
  "83aa7e80c0000000",  // t3 = 0,75
  "hex",
);

function requestAt(sentAt = 0.25) {
  const request = createSntpRequest(sentAt);
  if (!request.ok) {
    throw new Error("Synthetische SNTP-Anfrage konnte nicht erstellt werden");
  }
  return request.value;
}

test("erzeugt 48 Byte im Client-Modus mit SNTPv4 und dem Transmit-Timestamp", () => {
  const expected = Buffer.from("23" + "00".repeat(39) + "83aa7e8040000000", "hex");
  expect(requestAt().packet).toEqual(new Uint8Array(expected));
});

test("berechnet Offset und RTT aus vier festen Zeitpunkten", () => {
  expect(parseSntpResponse(response, requestAt(), 1)).toEqual({
    ok: true, value: { offset: 0.0625, rtt: 0.625 },
  });
});

test("rechnet über den NTP-Era-Wechsel 2036 mit vorzeichenbehafteten Differenzen", () => {
  const eraBoundary = 2_085_978_496;
  const request = requestAt(eraBoundary - 0.25);
  const packet = Buffer.from(
    "240200ec0000000000000000c0000201" +
    "ffffffff00000000" +
    "ffffffffc0000000" +
    "0000000020000000" +
    "0000000040000000",
    "hex",
  );
  expect(request.packet.slice(40)).toEqual(new Uint8Array(Buffer.from("ffffffffc0000000", "hex")));
  expect(parseSntpResponse(packet, request, eraBoundary + 0.5)).toEqual({
    ok: true, value: { offset: 0.0625, rtt: 0.625 },
  });
});

test.each([0, 1, 47])("weist kurze Antworten mit %i Byte ab", (length) => {
  expect(parseSntpResponse(response.subarray(0, length), requestAt(), 1)).toEqual({
    ok: false, error: { code: "short-packet" },
  });
});

test.each([
  [0, 0x23, "invalid-mode"],
  [0, 0x1c, "invalid-version"],
  [0, 0xe4, "unsynchronized"],
  [31, 1, "originate-mismatch"],
] as const)("prüft Byte %i beim Fehler %i (%s)", (index, value, code) => {
  const packet = Buffer.from(response);
  packet[index] = value;
  expect(parseSntpResponse(packet, requestAt(), 1)).toEqual({ ok: false, error: { code } });
});

test.each([0, 16])("weist ungültiges Stratum %i ab", (stratum) => {
  const packet = Buffer.from(response);
  packet[1] = stratum;
  expect(parseSntpResponse(packet, requestAt(), 1)).toEqual({
    ok: false, error: { code: "invalid-stratum", stratum },
  });
});

test("gibt den KoD-Code RATE nur für die zugehörige Anfrage aus", () => {
  const packet = Buffer.from(
    "e40000ec000000000000000052415445" +
    "0000000000000000" +
    "83aa7e8040000000" +
    "0000000000000000" +
    "0000000000000000",
    "hex",
  );
  expect(parseSntpResponse(packet, requestAt(), 1)).toEqual({
    ok: false, error: { code: "kiss-o-death", kissCode: "RATE" },
  });
  expect(parseSntpResponse(packet, requestAt(0.5), 1)).toEqual({
    ok: false, error: { code: "originate-mismatch" },
  });
});

test.each([32, 40])("weist den leeren Serverzeitpunkt bei Byte %i ab", (index) => {
  const packet = Buffer.from(response);
  packet.fill(0, index, index + 8);
  expect(parseSntpResponse(packet, requestAt(), 1)).toEqual({
    ok: false, error: { code: "missing-server-timestamp" },
  });
});

test.each([0, 0.3125])("weist widersprüchliche Laufzeiten ab (t4 = %f)", (receivedAt) => {
  expect(parseSntpResponse(response, requestAt(), receivedAt)).toEqual({
    ok: false, error: { code: "invalid-timing" },
  });
});

test("meldet nicht darstellbare lokale Zeitpunkte", () => {
  const expected = { ok: false, error: { code: "invalid-clock-time" } };
  expect(createSntpRequest(Infinity)).toEqual(expected);
  expect(parseSntpResponse(response, requestAt(), NaN)).toEqual(expected);
});

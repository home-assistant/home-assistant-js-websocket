import * as assert from "assert";

import { epochSecondsToIso } from "../dist/iso.js";

describe("epochSecondsToIso", () => {
  it("matches Date.prototype.toISOString() bit-for-bit across edge dates", () => {
    const timestamps = [
      // Epoch & sub-ms truncation (positive and negative)
      0,
      -0,
      0.0001,
      0.0009,
      0.001,
      0.9999,
      1,
      -0.0001,
      -0.0009,
      -0.001,
      -0.0011,
      -0.0019,
      -0.9999,
      -1,
      -1.0001,
      -1.9999,
      86399.999,
      86400,
      -86400,
      -86400.5,
      -86400.9999,
      // 1900 (non-leap century)
      Date.UTC(1900, 0, 1) / 1000,
      Date.UTC(1900, 1, 28, 23, 59, 59, 999) / 1000,
      Date.UTC(1900, 2, 1, 0, 0, 0, 0) / 1000,
      // 1999 -> 2000 (leap century divisible by 400)
      Date.UTC(1999, 11, 31, 23, 59, 59, 999) / 1000,
      Date.UTC(2000, 0, 1, 0, 0, 0, 0) / 1000,
      Date.UTC(2000, 1, 28, 23, 59, 59, 999) / 1000,
      Date.UTC(2000, 1, 29, 12, 34, 56, 789) / 1000,
      Date.UTC(2000, 2, 1, 0, 0, 0, 0) / 1000,
      // 2024 (regular leap year) with fractional sub-ms
      1709164800.123456,
      1709251199.999999,
      1709251200.000001,
      // 2100 (non-leap century)
      Date.UTC(2100, 1, 28, 23, 59, 59, 999) / 1000,
      Date.UTC(2100, 2, 1, 0, 0, 0, 0) / 1000,
      // Year 0 and Year 9999 boundaries
      -62167219200, // 0000-01-01T00:00:00.000Z
      -62167219200 + 0.001,
      Date.parse("0009-09-09T09:09:09.009Z") / 1000,
      Date.parse("0099-12-31T23:59:59.999Z") / 1000,
      Date.parse("0999-05-06T07:08:09.010Z") / 1000,
      253402300799.999, // 9999-12-31T23:59:59.999Z
      // Out-of-range fallback (< year 0 and > year 9999)
      -62167219200.001,
      -62167219201,
      253402300800,
      253402300800.123,
      8.64e12,
      -8.64e12,
    ];

    for (const ts of timestamps) {
      assert.strictEqual(
        epochSecondsToIso(ts),
        new Date(ts * 1000).toISOString(),
        `Mismatch for ts=${ts}`,
      );
    }
  });

  it("stays exact across same-second, 2-day cache hits, and cache evictions", () => {
    const dayA = 1710000000;
    const dayB = dayA + 86400;
    const dayC = dayA + 86400 * 10;

    const seq = [
      dayA + 0.001,
      dayA + 0.002, // same-second cache hit
      dayA + 0.999, // same-second cache hit
      dayA + 5.123, // day0 cache hit, new second
      dayB + 0.456, // day miss -> day0=dayB, day1=dayA
      dayA + 10.789, // day1 cache hit -> promoted to day0
      dayB + 20.111, // day1 cache hit
      dayC + 30.222, // evicts oldest day
      dayB + 40.333, // still in day1
      dayA + 50.444, // re-computed cleanly
    ];

    for (const ts of seq) {
      assert.strictEqual(
        epochSecondsToIso(ts),
        new Date(ts * 1000).toISOString(),
      );
    }
  });

  it("matches Date.prototype.toISOString() across multi-century leap sweeps", () => {
    // Check Feb 27..Mar 2 for every year 1896..2104 and Dec 31..Jan 2
    for (let year = 1896; year <= 2104; year++) {
      const start = Date.UTC(year, 1, 27, 23, 59, 59, 999) / 1000;
      for (let d = 0; d < 5; d++) {
        const ts = start + d * 86400;
        assert.strictEqual(
          epochSecondsToIso(ts),
          new Date(ts * 1000).toISOString(),
        );
      }
      const yearEnd = Date.UTC(year, 11, 31, 23, 59, 59, 500) / 1000;
      assert.strictEqual(
        epochSecondsToIso(yearEnd),
        new Date(yearEnd * 1000).toISOString(),
      );
      assert.strictEqual(
        epochSecondsToIso(yearEnd + 1),
        new Date((yearEnd + 1) * 1000).toISOString(),
      );
    }
  });

  it("throws RangeError for NaN, Infinity, and out-of-bounds Date timestamps", () => {
    for (const bad of [NaN, Infinity, -Infinity, 8.64e12 + 1, -(8.64e12 + 1)]) {
      assert.throws(() => epochSecondsToIso(bad), RangeError);
    }
  });
});

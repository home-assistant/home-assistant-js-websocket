const PAD2: string[] = new Array(60);
for (let i = 0; i < 60; i++) {
  PAD2[i] = i < 10 ? "0" + i : "" + i;
}

const PAD3: string[] = new Array(1000);
for (let i = 0; i < 1000; i++) {
  PAD3[i] = i < 10 ? "00" + i : i < 100 ? "0" + i : "" + i;
}

// 0000-01-01T00:00:00.000Z .. 9999-12-31T23:59:59.999Z
const MIN_ISO_MS = -62167219200000;
const MAX_ISO_MS = 253402300799999;

// Howard Hinnant's civil_from_days algorithm (proleptic Gregorian calendar).
function formatUtcDay(day: number): string {
  const z = day + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor(
    (doe -
      Math.floor(doe / 1460) +
      Math.floor(doe / 36524) -
      Math.floor(doe / 146096)) /
      365,
  );
  let y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  if (m <= 2) {
    y += 1;
  }
  const yStr =
    y < 1000 ? (y < 100 ? (y < 10 ? "000" + y : "00" + y) : "0" + y) : "" + y;
  return yStr + "-" + PAD2[m] + "-" + PAD2[d] + "T";
}

// 2-slot UTC day cache + 1-slot whole-second cache; sentinels sit outside [0000..9999].
let lastSec = NaN;
let lastSecPrefix = "";
let day0 = -719529;
let day0Prefix = "";
let day1 = -719529;
let day1Prefix = "";

export function epochSecondsToIso(tsSeconds: number): string {
  const msRaw = tsSeconds * 1000;
  const totalMs = Math.trunc(msRaw);
  if (!(totalMs >= MIN_ISO_MS && totalMs <= MAX_ISO_MS)) {
    return new Date(msRaw).toISOString();
  }

  const sec = Math.floor(totalMs / 1000);
  const ms = totalMs - sec * 1000;
  if (sec === lastSec) {
    return lastSecPrefix + PAD3[ms] + "Z";
  }

  const day = Math.floor(sec / 86400);
  let dayPrefix: string;
  if (day === day0) {
    dayPrefix = day0Prefix;
  } else if (day === day1) {
    dayPrefix = day1Prefix;
    day1 = day0;
    day1Prefix = day0Prefix;
    day0 = day;
    day0Prefix = dayPrefix;
  } else {
    dayPrefix = formatUtcDay(day);
    day1 = day0;
    day1Prefix = day0Prefix;
    day0 = day;
    day0Prefix = dayPrefix;
  }

  const rem = sec - day * 86400;
  const h = (rem / 3600) | 0;
  const rem2 = rem - h * 3600;
  const m = (rem2 / 60) | 0;
  const s = rem2 - m * 60;

  lastSec = sec;
  lastSecPrefix = dayPrefix + PAD2[h] + ":" + PAD2[m] + ":" + PAD2[s] + ".";
  return lastSecPrefix + PAD3[ms] + "Z";
}

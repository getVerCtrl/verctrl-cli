import { type CountryCode, findPhoneNumbersInText, parsePhoneNumberFromString } from 'libphonenumber-js/max';

export type PiiKind = 'EMAIL' | 'PHONE' | 'CARD' | 'IBAN' | 'GOV_ID' | 'ADDRESS' | 'DOB' | 'NAME';

export interface Finding {
  kind: PiiKind;
  start: number;
  end: number;
  value: string;
}

export const ALL_KINDS: readonly PiiKind[] = [
  'EMAIL',
  'PHONE',
  'CARD',
  'IBAN',
  'GOV_ID',
  'ADDRESS',
  'DOB',
  'NAME',
];

/** Higher wins when spans overlap; ties are broken by length. */
const PRIORITY: Record<PiiKind, number> = {
  EMAIL: 6,
  CARD: 5,
  IBAN: 4,
  GOV_ID: 3,
  ADDRESS: 2,
  DOB: 2,
  PHONE: 1,
  NAME: 0,
};

interface Candidate extends Finding {
  /** Normalised form used for token stability. */
  norm: string;
}

// ---------------------------------------------------------------------------
// Checksums

export function luhnValid(digits: string): boolean {
  if (!/^\d+$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = digits.charCodeAt(digits.length - 1 - i) - 48;
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

// biome-ignore format: compact lookup table
const IBAN_LENGTHS: Record<string, number> = {
  AD: 24, AE: 23, AL: 28, AT: 20, AZ: 28, BA: 20, BE: 16, BG: 22, BH: 22, BR: 29, CH: 21, CR: 22, CY: 28,
  CZ: 24, DE: 22, DK: 18, DO: 28, EE: 20, EG: 29, ES: 24, FI: 18, FO: 18, FR: 27, GB: 22, GE: 22, GI: 23,
  GL: 18, GR: 27, GT: 28, HR: 21, HU: 28, IE: 22, IL: 23, IQ: 23, IS: 26, IT: 27, JO: 30, KW: 30, KZ: 20,
  LB: 28, LC: 32, LI: 21, LT: 20, LU: 20, LV: 21, MC: 27, MD: 24, ME: 22, MK: 19, MR: 27, MT: 31, MU: 30,
  NL: 18, NO: 15, PK: 24, PL: 28, PS: 29, PT: 25, QA: 29, RO: 24, RS: 22, SA: 24, SC: 31, SE: 24, SI: 19,
  SK: 24, SM: 27, ST: 25, SV: 28, TL: 23, TN: 24, TR: 26, UA: 29, VA: 22, VG: 24, XK: 20,
};

/** Validates an IBAN (no spaces, any case): known country length and ISO 7064 mod-97 == 1. */
export function ibanValid(raw: string): boolean {
  const iban = raw.replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]+$/.test(iban)) return false;
  const expected = IBAN_LENGTHS[iban.slice(0, 2)];
  if (expected === undefined || iban.length !== expected) return false;
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  let rem = 0;
  for (const ch of rearranged) {
    const code = ch.charCodeAt(0);
    const chunk = code >= 65 ? String(code - 55) : ch;
    for (const d of chunk) rem = (rem * 10 + (d.charCodeAt(0) - 48)) % 97;
  }
  return rem === 1;
}

const VERHOEFF_D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];
const VERHOEFF_P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

export function verhoeffValid(digits: string): boolean {
  if (!/^\d+$/.test(digits)) return false;
  let c = 0;
  for (let i = 0; i < digits.length; i++) {
    const d = digits.charCodeAt(digits.length - 1 - i) - 48;
    c = VERHOEFF_D[c]![VERHOEFF_P[i % 8]![d]!]!;
  }
  return c === 0;
}

// ---------------------------------------------------------------------------
// Detectors

const digitsOnly = (s: string): string => s.replace(/\D/g, '');

// Extensions that look like TLDs in asset names such as `icon@2x.png`.
const FILE_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'svg',
  'webp',
  'bmp',
  'ico',
  'tif',
  'tiff',
  'heic',
  'avif',
  'pdf',
  'js',
  'ts',
  'css',
  'json',
  'html',
  'htm',
  'mp4',
  'mov',
  'mp3',
  'wav',
  'zip',
  'txt',
  'md',
  'map',
  'woff',
  'woff2',
  'ttf',
]);

// Letters with accents and other alphabets count too: josé@example.com, anna@müller.de. Scripts written
// without spaces (Chinese, Japanese) do not, or the sentence around an address would become part of it.
const AL = '\\p{Script=Latin}\\p{Script=Greek}\\p{Script=Cyrillic}\\p{M}0-9';
const EMAIL_RE = new RegExp(
  `(?<![${AL}._%+-])[${AL}](?:[${AL}._%+-]{0,62}[${AL}_+-])?` +
    `@((?:[${AL}](?:[${AL}-]{0,61}[${AL}])?\\.)+([A-Za-z]{2,24}|[${AL}]{2,24}))(?![A-Za-z0-9]|[.-][A-Za-z0-9])`,
  'gu',
);

function findEmails(text: string, out: Candidate[]): void {
  for (const m of text.matchAll(EMAIL_RE)) {
    const value = m[0];
    const tld = (m[2] ?? '').toLowerCase();
    if (FILE_EXTENSIONS.has(tld)) continue;
    if (value.includes('..')) continue;
    out.push({
      kind: 'EMAIL',
      start: m.index,
      end: m.index + value.length,
      value,
      norm: value.toLowerCase(),
    });
  }
}

// Issuer prefixes (IIN ranges) with the lengths each network issues.
const CARD_BRANDS: { prefix: RegExp; lengths: [number, number] }[] = [
  { prefix: /^4/, lengths: [13, 19] }, // Visa
  { prefix: /^(?:5[1-5]|222[1-9]|22[3-9]\d|2[3-6]\d{2}|27[01]\d|2720)/, lengths: [16, 16] }, // Mastercard
  { prefix: /^3[47]/, lengths: [15, 15] }, // Amex
  { prefix: /^(?:30[0-5]|309|36|3[89])/, lengths: [14, 19] }, // Diners
  { prefix: /^35(?:2[89]|[3-8]\d)/, lengths: [16, 19] }, // JCB
  { prefix: /^(?:6011|64[4-9]|65|62)/, lengths: [16, 19] }, // Discover, UnionPay
  { prefix: /^(?:5018|5020|5038|5893|6304|6759|676[1-3])/, lengths: [12, 19] }, // Maestro
  { prefix: /^220[0-4]/, lengths: [16, 16] }, // Mir
];

function cardBrandMatches(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  return CARD_BRANDS.some(
    (b) => b.prefix.test(digits) && digits.length >= b.lengths[0] && digits.length <= b.lengths[1],
  );
}

// Digit groups joined by single spaces, dashes or dots. Groups are tried on boundaries so trailing numbers
// (an expiry, a quantity) do not spoil an otherwise valid card.
const DIGIT_RUN_RE = /(?<![\w.,/]|\d-)\d+(?:[ \u00a0\u202f.-]\d+)*(?!\w|-\w|[.,/]\d)/g;
// 4111.1111.1111.1111 is a card; the digits after the point in 0.4111111111111111 are not.
const DOTTED_CARD_RE = /^\d{4}(?:\.\d{4,6}){2,}(?:\.\d+)?$/;

function groupsOf(run: string, offset: number): { start: number; end: number; digits: string }[] {
  const groups: { start: number; end: number; digits: string }[] = [];
  for (const g of run.matchAll(/\d+/g)) {
    groups.push({ start: offset + g.index, end: offset + g.index + g[0].length, digits: g[0] });
  }
  return groups;
}

function findCards(text: string, out: Candidate[]): void {
  for (const m of text.matchAll(DIGIT_RUN_RE)) {
    const groups = groupsOf(m[0], m.index);
    let i = 0;
    while (i < groups.length) {
      let matched = -1;
      let acc = '';
      const spans: { j: number; digits: string }[] = [];
      for (let j = i; j < groups.length; j++) {
        acc += groups[j]!.digits;
        if (acc.length > 19) break;
        spans.push({ j, digits: acc });
      }
      for (let k = spans.length - 1; k >= 0; k--) {
        const { j, digits } = spans[k]!;
        const start = groups[i]!.start;
        const end = groups[j]!.end;
        const value = text.slice(start, end);
        const dotted = value.includes('.') || (i > 0 && text[start - 1] === '.');
        if (cardBrandMatches(digits) && luhnValid(digits) && (!dotted || DOTTED_CARD_RE.test(value))) {
          out.push({ kind: 'CARD', start, end, value, norm: digits });
          matched = j;
          break;
        }
      }
      i = matched >= 0 ? matched + 1 : i + 1;
    }
  }
}

// Every place an IBAN could start is tried: an order number before it (SH4471) looks like a start as well.
const IBAN_START_RE = /(?<![A-Za-z0-9])[A-Za-z]{2}\d{2}/g;
const IBAN_RUN_RE = /[A-Za-z0-9]+(?:[ \u00a0-][A-Za-z0-9]+)*/;

function findIbans(text: string, out: Candidate[]): void {
  for (const m of text.matchAll(IBAN_START_RE)) {
    const run = IBAN_RUN_RE.exec(text.slice(m.index, m.index + 50))?.[0] ?? '';
    const tokens = [...run.matchAll(/[A-Za-z0-9]+/g)];
    let compact = '';
    let best: { end: number; norm: string } | undefined;
    for (const t of tokens) {
      compact += t[0];
      if (compact.length > 34) break;
      // Only spaced groups of up to 4 after the first token, as IBANs are written in print form.
      if (t.index > 0 && t[0].length > 4) break;
      if (compact.length >= 15 && ibanValid(compact)) {
        best = { end: m.index + t.index + t[0].length, norm: compact.toUpperCase() };
      }
    }
    if (best) {
      out.push({
        kind: 'IBAN',
        start: m.index,
        end: best.end,
        value: text.slice(m.index, best.end),
        norm: best.norm,
      });
    }
  }
}

const EMIRATES_ID_RE = /(?<![\w-])784([- ]?)(?:19|20)\d{2}\1\d{7}\1\d(?![\w-])/g;
const SSN_RE = /(?<![\w-])(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?![\w-])/g;
const NINO_RE =
  /(?<![A-Za-z0-9])(?!BG|GB|KN|NK|NT|TN|ZZ)[A-CEGHJ-PR-TW-Z][A-CEGHJ-NPR-TW-Z] ?\d{2} ?\d{2} ?\d{2} ?[A-D](?![A-Za-z0-9])/g;
const AADHAAR_RE = /(?<![\w-])[2-9]\d{3}([ -])\d{4}\1\d{4}(?![\w-])/g;

function findGovIds(text: string, out: Candidate[]): void {
  const push = (start: number, value: string, norm: string): void => {
    out.push({ kind: 'GOV_ID', start, end: start + value.length, value, norm });
  };
  for (const m of text.matchAll(EMIRATES_ID_RE)) push(m.index, m[0], digitsOnly(m[0]));
  for (const m of text.matchAll(SSN_RE)) push(m.index, m[0], digitsOnly(m[0]));
  for (const m of text.matchAll(NINO_RE)) push(m.index, m[0], m[0].replace(/\s/g, '').toUpperCase());
  for (const m of text.matchAll(AADHAAR_RE)) {
    const d = digitsOnly(m[0]);
    if (verhoeffValid(d)) push(m.index, m[0], d);
  }
}

const STREET_SUFFIX =
  'Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Lane|Ln|Drive|Dr|Court|Ct|Way|Place|Pl|Terrace';
const UK_POSTCODE = '(?:GIR 0AA|[A-PR-UWYZ][A-HK-Y]?\\d[A-Z\\d]? \\d[ABD-HJLNP-UW-Z]{2})';
const STREET_RE = new RegExp(
  '(?<![\\w-])\\d{1,6}[A-Za-z]?' +
    '(?: (?:[NSEW]\\.?|[A-Z][a-z]+|\\d{1,3}(?:st|nd|rd|th))){1,4}' +
    ` (?:${STREET_SUFFIX})\\b\\.?` +
    '(?:,? (?:Apt|Apartment|Suite|Ste|Unit|Flat)\\.? ?#?\\w{1,6})?' +
    '(?:, [A-Z][a-z]+(?: [A-Z][a-z]+){0,2})?' +
    `(?:,? (?:[A-Z]{2} \\d{5}(?:-\\d{4})?|${UK_POSTCODE}))?(?![\\w-])`,
  'g',
);
const POSTCODE_RE = new RegExp(`(?<![A-Za-z0-9])${UK_POSTCODE}(?![A-Za-z0-9])`, 'g');
const PO_BOX_RE = /(?<![\w])P\.? ?O\.? Box \d{1,7}(?![\w])/gi;

function findAddresses(text: string, out: Candidate[]): void {
  const push = (start: number, value: string): void => {
    const end = start + value.replace(/\.$/, '').length;
    const v = text.slice(start, end);
    out.push({
      kind: 'ADDRESS',
      start,
      end,
      value: v,
      norm: v
        .toLowerCase()
        .replace(/[\s,.]+/g, ' ')
        .trim(),
    });
  };
  for (const m of text.matchAll(STREET_RE)) push(m.index, m[0]);
  for (const m of text.matchAll(POSTCODE_RE)) push(m.index, m[0]);
  for (const m of text.matchAll(PO_BOX_RE)) push(m.index, m[0]);
}

const PHONE_FALLBACK_COUNTRIES: (CountryCode | undefined)[] = [
  undefined,
  'US',
  'GB',
  'AE',
  'DE',
  'IN',
  'FR',
  'SA',
];

const PHONE_CONTEXT_RE =
  /(phone|tel|mobile|cell|call|ring|text|sms|whats ?app|number|contact|reach|fax|هاتف|رقم|جوال|اتصل)/i;
const NOT_PHONE_CONTEXT_RE =
  /\b(order|invoice|inv|ref|reference|ticket|sku|item|tracking|shipment|parcel|po|case|account|acct|id|serial|batch|lot|transaction|txn|confirmation|booking)\s*(?:number|num|no\.?|id|#)?\s*[:#]?\s*#?\s*$/i;

// Explicitly international numbers (`+` prefix) are distinctive enough to accept when they are merely
// possible for the country (right length), not only when they fall in a currently allocated range.
const INTERNATIONAL_RE = /(?<![\w+])\+\d(?:[ .-]?(?:\(\d{1,4}\)|\d)){6,16}(?![\w-]|[.,]\d)/g;

function findPhones(text: string, out: Candidate[]): void {
  for (const m of text.matchAll(INTERNATIONAL_RE)) {
    // Try the whole run, then shorter prefixes ending at a separator, so a trailing quantity
    // (`+971 50 123 4567 2 times`) is dropped. The longest valid reading wins, else the longest possible.
    const ends = [m[0].length, ...[...m[0].matchAll(/[ .-]/g)].map((x) => x.index).reverse()];
    let best: { value: string; norm: string } | undefined;
    for (const end of ends) {
      const value = m[0].slice(0, end).replace(/[ .(-]+$/, '');
      const parsed = parsePhoneNumberFromString(value);
      if (!parsed?.isPossible()) continue;
      if (parsed.isValid()) {
        best = { value, norm: parsed.number.replace(/\D/g, '') };
        break;
      }
      best ??= { value, norm: parsed.number.replace(/\D/g, '') };
    }
    if (best) {
      out.push({ kind: 'PHONE', start: m.index, end: m.index + best.value.length, ...best });
    }
  }
  const seen = new Set<string>();
  for (const country of PHONE_FALLBACK_COUNTRIES) {
    const found = country
      ? findPhoneNumbersInText(text, { defaultCountry: country })
      : findPhoneNumbersInText(text);
    for (const f of found) {
      const key = `${f.startsAt}:${f.endsAt}`;
      if (seen.has(key)) continue;
      const value = text.slice(f.startsAt, f.endsAt);
      if (!acceptPhone(text, f.startsAt, f.endsAt, value)) continue;
      seen.add(key);
      out.push({
        kind: 'PHONE',
        start: f.startsAt,
        end: f.endsAt,
        value,
        norm: f.number.number.replace(/\D/g, ''),
      });
    }
  }
}

function acceptPhone(text: string, start: number, end: number, value: string): boolean {
  const before = text.slice(Math.max(0, start - 30), start);
  const prevChar = text[start - 1] ?? '';
  const nextChar = text[end] ?? '';
  // Glued to other tokens: part of an id, a price, a version, a path.
  if (/[\w#$€£¥/.\\-]/.test(prevChar) && prevChar !== '(') return false;
  if (/[\w/-]/.test(nextChar) || (/[.,:]/.test(nextChar) && /\d/.test(text[end + 1] ?? ''))) return false;
  const international = value.startsWith('+') || value.startsWith('00');
  if (international) return true;
  const digits = digitsOnly(value);
  if (digits.length < 9) return false;
  // ISO dates and year-led ids such as 2024-55812.
  if (/^(?:19|20)\d{2}[-/. ]/.test(value)) return false;
  if (/^(?:19|20)\d{2}(?:0[1-9]|1[0-2])[0-3]\d/.test(value)) return false; // bare yyyymmdd…
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(value)) return false; // IPv4
  // Printed national numbers do not end in a lone digit group (`20240315.1`, `2024 1`).
  if (/[\s.-]\d$/.test(value)) return false;
  if (/^\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}$/.test(value)) return false;
  if (NOT_PHONE_CONTEXT_RE.test(before)) return false;
  const formatted = /[\s().-]/.test(value);
  if (!formatted && !value.startsWith('0') && !PHONE_CONTEXT_RE.test(before)) return false;
  return true;
}

// A date is a date of birth only when the text says so: order and delivery dates must survive.
const MONTH =
  '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const DOB_RE = new RegExp(
  '\\b(?:born(?: on)?|date of birth|birth ?date|birthday|d\\.?o\\.?b\\b\\.?)(?: is| was|:| =|,)?\\s{0,3}(?:the )?' +
    '(\\d{4}[-/.]\\d{1,2}[-/.]\\d{1,2}|\\d{1,2}[-/.]\\d{1,2}[-/.]\\d{2,4}' +
    `|\\d{1,2}(?:st|nd|rd|th)?(?: of)? ${MONTH}\\.?,? \\d{4}|${MONTH}\\.? \\d{1,2}(?:st|nd|rd|th)?,? \\d{4})(?!\\d)`,
  'gi',
);

function findBirthDates(text: string, out: Candidate[]): void {
  for (const m of text.matchAll(DOB_RE)) {
    const value = m[1] ?? '';
    const end = m.index + m[0].length;
    out.push({ kind: 'DOB', start: end - value.length, end, value, norm: value.toLowerCase() });
  }
}

// Names have no shape of their own, so they are found where people say them ("my name is", "I'm Jane
// Doe", "Dr Patel", a signature). A Redactor then masks every later and earlier mention in the trace.
const NAME_WORD = "\\p{Lu}[\\p{L}\\p{M}'’-]*\\p{Ll}[\\p{L}\\p{M}'’-]*";
const NAME_1_4 = new RegExp(
  `${NAME_WORD}(?: (?:(?:de|del|della|da|dos|van|von|der|den|bin|bint|al|el|la) ){0,2}(?:${NAME_WORD}|\\p{Lu}\\.)){0,3}`,
  'uy',
);
/** "MY NAME IS JANE DOE AND": the capitals up to the first ordinary word. */
const CAPS_NAME = /\p{Lu}[\p{Lu}\p{M}'’-]+(?: \p{Lu}[\p{Lu}\p{M}'’-]+){0,3}(?![\p{L}\p{N}])/uy;
const LOWER_NAME = /\p{Ll}[\p{L}'’-]+(?: \p{Ll}[\p{L}'’-]+)?(?=\s*(?:[,.!;\n]|and\b|$))/uy;
const SAYS_NAME =
  /(?<![\p{L}\p{N}])(?:my (?:full )?name(?: is|'s|’s)|(?:full|customer|account|first|last) name ?[:=]|name:|je m['’]appelle|mon nom est|me llamo|mi nombre es|ich heiße|mein name ist|mi chiamo|meu nome é|me chamo)\s{1,2}/giu;
const MAY_SAY_NAME = /(?<![\p{L}\p{N}])(?:i am|i['’]m|this is)\s/giu;
const TITLE = /(?<![\p{L}\p{N}])(?:Mr|Mrs|Ms|Miss|Mx|Dr|Prof)\.? /gu;
const SIGNED = /(?:regards|sincerely|cheers|yours truly),?\s*\n?\s*/giu;
// Capitalised words that follow the same phrases without being a name.
const NOT_NAMES = new Set(
  (
    'a an the and or but want need have please i in on at not no now still very so just from your our my his her their this that it its is was are to for with about ' +
    'order orders number customer customers support service team account manager agent bot assistant invoice return refund delivery ' +
    'monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october november december ' +
    'new north south east west saint san los las united great british american english french german spanish italian indian arabic muslim christian ' +
    'urgent important black white premium gold silver vip ok okay yes hello hi dear sir madam wrong spelled spelt misspelled incorrect missing different correct listed'
  ).split(' '),
);
const upToWord = (value?: string) => {
  const words = value?.split(' ') ?? [];
  const end = words.findIndex((w) => NOT_NAMES.has(w.toLowerCase()));
  return (end < 0 ? words : words.slice(0, end)).join(' ') || undefined;
};
const isName = (value: string, min: number) => {
  const words = value.split(' ');
  return words.length >= min && !words.some((w) => NOT_NAMES.has(w.toLowerCase().replace(/[.’'].*$/, '')));
};

function findNames(text: string, out: Candidate[]): void {
  const after = (cue: RegExp, min: number, o: { lower?: boolean; end?: boolean } = {}): void => {
    for (const m of text.matchAll(cue)) {
      const start = m.index + m[0].length;
      const read = (re: RegExp) => {
        re.lastIndex = start;
        return re.exec(text)?.[0];
      };
      const value = read(NAME_1_4) ?? (o.lower ? (upToWord(read(CAPS_NAME)) ?? read(LOWER_NAME)) : undefined);
      if (!value || !isName(value, min)) continue;
      const end = start + value.length;
      if (o.end && !/^[\s.,!]*$/.test(text.slice(end))) continue;
      out.push({ kind: 'NAME', start, end, value, norm: value.toLowerCase() });
    }
  };
  after(SAYS_NAME, 1, { lower: true });
  after(MAY_SAY_NAME, 2);
  after(TITLE, 1);
  after(SIGNED, 1, { end: true });
}

const DETECTORS: Record<PiiKind, (text: string, out: Candidate[]) => void> = {
  EMAIL: findEmails,
  PHONE: findPhones,
  CARD: findCards,
  IBAN: findIbans,
  GOV_ID: findGovIds,
  ADDRESS: findAddresses,
  DOB: findBirthDates,
  NAME: findNames,
};

function resolve(cands: Candidate[]): Candidate[] {
  const ordered = [...cands].sort(
    (a, b) => PRIORITY[b.kind] - PRIORITY[a.kind] || b.end - b.start - (a.end - a.start) || a.start - b.start,
  );
  const chosen: Candidate[] = [];
  for (const c of ordered) {
    if (chosen.some((x) => c.start < x.end && x.start < c.end)) continue;
    chosen.push(c);
  }
  return chosen.sort((a, b) => a.start - b.start);
}

function detect(text: string, kinds: ReadonlySet<PiiKind>): Candidate[] {
  if (!text) return [];
  const cands: Candidate[] = [];
  // Every detector runs so that, e.g., a card number is never re-read as a phone when CARD is disabled.
  for (const kind of ALL_KINDS) DETECTORS[kind](text, cands);
  return resolve(cands).filter((c) => kinds.has(c.kind));
}

const PHONE_KEY_RE = /phone|mobile|tel(?:$|_)|whats_?app|msisdn|cell(?:$|_)|fax/i;
const ALL_KIND_SET: ReadonlySet<PiiKind> = new Set(ALL_KINDS);
const NAME_ONLY: ReadonlySet<PiiKind> = new Set<PiiKind>(['NAME']);
/** First names that are also ordinary words: masked in the full name, never on their own. */
const WORDS_TOO = new Set(
  'Will May Mark Grace Rose Art Bill Hope Joy Faith Dawn Rich Frank Grant Chase Page Price Young Long King Brown Green White Black Day Summer June April August'.split(
    ' ',
  ),
);

/** Finds PII spans in `text`: non-overlapping, sorted by start. */
export function findPii(text: string): Finding[] {
  return detect(text, ALL_KIND_SET).map(({ kind, start, end, value }) => ({ kind, start, end, value }));
}

// ---------------------------------------------------------------------------
// Redaction

export interface RedactorOptions {
  /** Only these kinds are redacted. Defaults to all. */
  kinds?: PiiKind[];
}

/**
 * Replaces PII with stable tokens such as `<EMAIL_1>`. The same normalised value maps to the same token for
 * the lifetime of the instance; counters are per kind. The token map never leaves the process.
 */
export class Redactor {
  readonly #kinds: ReadonlySet<PiiKind>;
  readonly #byValue = new Map<string, string>();
  readonly #originals = new Map<string, string>();
  readonly #counters = new Map<PiiKind, number>();
  /** Names learned so far, and their parts, with the token that stands for them. */
  readonly #names = new Map<string, string>();

  constructor(options: RedactorOptions = {}) {
    this.#kinds = new Set(options.kinds ?? ALL_KINDS);
  }

  redact(text: string): string {
    const found = detect(text, this.#kinds);
    for (const f of found) if (f.kind === 'NAME') this.#learn(f);
    if (this.#names.size) found.push(...this.#mentions(text, found));
    if (found.length === 0) return text;
    found.sort((a, b) => a.start - b.start);
    let out = '';
    let pos = 0;
    for (const f of found) {
      out += text.slice(pos, f.start) + this.#tokenFor(f);
      pos = f.end;
    }
    return out + text.slice(pos);
  }

  /** Deep-walks arrays and plain objects, redacting strings, keys, and numbers that are a card, an id or a phone. */
  redactValue(value: unknown): unknown {
    // Names first, over everything: "Hi Jane" may come before "my name is Jane Doe".
    if (this.#kinds.has('NAME')) this.#scan(value, new WeakSet());
    return this.#walk(value, new WeakMap());
  }

  #scan(value: unknown, seen: WeakSet<object>): void {
    if (typeof value === 'string') {
      for (const f of detect(value, NAME_ONLY)) this.#learn(f);
      return;
    }
    if (value === null || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    for (const v of Array.isArray(value) ? value : Object.values(value)) this.#scan(v, seen);
  }

  /** Remembers a full name, and its first and last parts when they cannot be ordinary words. */
  #learn(f: Candidate): void {
    const parts = f.value.split(' ');
    const known = parts.length === 1 ? this.#names.get(f.value) : undefined;
    const token = known ?? this.#tokenFor(f);
    if (known) this.#byValue.set(`NAME:${f.norm}`, known);
    this.#names.set(f.value, token);
    // Said in capitals, written normally elsewhere.
    if (f.value === f.value.toUpperCase()) {
      const normal = parts.map((p) => p.slice(0, 1) + p.slice(1).toLowerCase());
      this.#names.set(normal.join(' '), token);
      parts.push(...normal);
    }
    for (const part of parts)
      if (part.length >= 3 && /^\p{Lu}/u.test(part) && !WORDS_TOO.has(part) && !this.#names.has(part))
        this.#names.set(part, token);
  }

  #mentions(text: string, found: Candidate[]): Candidate[] {
    const out: Candidate[] = [];
    const names = [...this.#names.keys()].filter((n) => n.length >= 3).sort((a, b) => b.length - a.length);
    for (const name of names)
      for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + name.length)) {
        const end = at + name.length;
        if (/[\p{L}\p{N}_<]/u.test(text[at - 1] ?? '') || /[\p{L}\p{N}_]/u.test(text[end] ?? '')) continue;
        if ([...found, ...out].some((x) => at < x.end && x.start < end)) continue;
        out.push({ kind: 'NAME', start: at, end, value: name, norm: name });
      }
    return out;
  }

  /** token -> original value (first spelling seen). */
  tokenMap(): Record<string, string> {
    return Object.fromEntries(this.#originals);
  }

  /** A card, id or phone number stored as a number. Only its field name tells a phone from an order number. */
  #number(value: number, key: string): unknown {
    const digits = String(value);
    if (!/^\d{8,19}$/.test(digits)) return value;
    if (this.#kinds.has('PHONE') && digits.length <= 15 && PHONE_KEY_RE.test(key))
      return this.#tokenFor({ kind: 'PHONE', start: 0, end: digits.length, value: digits, norm: digits });
    const found = detect(digits, this.#kinds).find((f) => f.kind === 'CARD' || f.kind === 'GOV_ID');
    return found ? this.#tokenFor(found) : value;
  }

  #walk(value: unknown, seen: WeakMap<object, unknown>, key = ''): unknown {
    if (typeof value === 'string') return this.redact(value);
    if (typeof value === 'number') return this.#number(value, key);
    if (value === null || typeof value !== 'object') return value;
    const cached = seen.get(value);
    if (cached !== undefined) return cached;
    if (Array.isArray(value)) {
      const arr: unknown[] = [];
      seen.set(value, arr);
      for (const item of value) arr.push(this.#walk(item, seen, key));
      return arr;
    }
    const proto = Object.getPrototypeOf(value) as unknown;
    if (proto !== Object.prototype && proto !== null) return value;
    const obj: Record<string, unknown> = proto === null ? Object.create(null) : {};
    seen.set(value, obj);
    for (const [k, v] of Object.entries(value)) obj[this.redact(k)] = this.#walk(v, seen, k);
    return obj;
  }

  #tokenFor(f: Candidate): string {
    const name = f.kind === 'NAME' ? this.#names.get(f.value) : undefined;
    if (name) return name;
    const key = `${f.kind}:${f.norm}`;
    const existing = this.#byValue.get(key);
    if (existing) return existing;
    const n = (this.#counters.get(f.kind) ?? 0) + 1;
    this.#counters.set(f.kind, n);
    const token = `<${f.kind}_${n}>`;
    this.#byValue.set(key, token);
    this.#originals.set(token, f.value);
    return token;
  }
}

/** Deep-redacts every string value in `trace`, sharing one Redactor so tokens stay stable across it. */
export function redactTrace<T>(
  trace: T,
  redactor: Redactor = new Redactor(),
): { trace: T; redactor: Redactor } {
  return { trace: redactor.redactValue(trace) as T, redactor };
}

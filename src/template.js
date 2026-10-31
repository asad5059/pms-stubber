import { randomUUID } from 'node:crypto';

const UNITS = { s: 1000, m: 60000, h: 3600000, d: 86400000 };
const FIRST = ['Ava', 'Noah', 'Mia', 'Liam', 'Zoe', 'Eli', 'Ivy', 'Leo', 'Nora', 'Max'];
const LAST = ['Test', 'Sample', 'Demo', 'Mock', 'Trial', 'Sandbox'];

const WHOLE = /^\{\{\s*([^}]+?)\s*\}\}$/;
const ANY = /\{\{\s*([^}]+?)\s*\}\}/g;

export function renderTemplate(value, ctx) {
  if (typeof value === 'string') return renderString(value, ctx);
  if (Array.isArray(value)) return value.map((v) => renderTemplate(v, ctx));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, renderTemplate(v, ctx)]));
  }
  return value;
}

function renderString(s, ctx) {
  const whole = WHOLE.exec(s);
  // A string that is exactly one placeholder keeps the value's type (number, array, null...).
  if (whole) return evaluate(whole[1], ctx);
  return s.replace(ANY, (_, expr) => {
    const v = evaluate(expr, ctx);
    return v === null || v === undefined ? '' : String(v);
  });
}

// `a || b || 'x'` returns the first part that is not empty; the last part is the fallback.
function evaluate(expr, ctx) {
  const parts = expr.split('||').map((p) => p.trim());
  let last;
  for (const part of parts) {
    last = evalPart(part, ctx);
    if (last !== undefined && last !== null && last !== '') return last;
  }
  if (last === undefined) throw new Error(`Cannot resolve placeholder {{${expr}}}`);
  return last;
}

function evalPart(part, ctx) {
  const random = ctx.random ?? Math.random;
  let m;

  if ((m = /^now(?:\s*([+-])\s*(\d+)\s*([smhd]))?$/.exec(part))) {
    const base = (ctx.now ?? new Date()).getTime();
    const delta = m[1] ? Number(m[2]) * UNITS[m[3]] * (m[1] === '-' ? -1 : 1) : 0;
    return new Date(base + delta).toISOString();
  }
  if (part === 'uuid') return randomUUID();
  if (part.startsWith('seq:')) return ctx.seq(part.slice(4).trim());
  // The web app compares PMS patient ids with a text column, so an id sent as a JSON number fails there. str: keeps empty values empty so || fallbacks still work.
  if (part.startsWith('str:')) {
    const v = evalPart(part.slice(4).trim(), ctx);
    return v === undefined || v === null || v === '' ? v : String(v);
  }
  if (part.startsWith('pick:')) {
    const options = part.slice(5).split('|').map((o) => o.trim());
    return options[Math.floor(random() * options.length)];
  }
  if ((m = /^rand:(-?\d+)-(-?\d+)$/.exec(part))) {
    const lo = Number(m[1]);
    const hi = Number(m[2]);
    return lo + Math.floor(random() * (hi - lo + 1));
  }
  if (part.startsWith('faker:')) return faker(part.slice(6).trim(), random);
  if (part.startsWith('var:')) return ctx.vars?.[part.slice(4).trim()];

  if (part === 'null') return null;
  if (part === 'true') return true;
  if (part === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(part)) return Number(part);
  if ((m = /^(['"])(.*)\1$/.exec(part))) return m[2];

  return part.split('.').reduce((o, k) => (o === null || o === undefined ? undefined : o[k]), ctx);
}

function faker(kind, random) {
  const pickOne = (list) => list[Math.floor(random() * list.length)];
  const digits = (n) => Array.from({ length: n }, () => Math.floor(random() * 10)).join('');
  switch (kind) {
    case 'first': return pickOne(FIRST);
    case 'last': return pickOne(LAST);
    // Reserved fictional range (555-01xx) and a non-routable domain so nothing reaches a real person.
    case 'phone': return `212555${'01'}${digits(2)}`;
    case 'email': return `sim.${digits(6)}@example.test`;
    case 'birthdate': {
      const year = 1950 + Math.floor(random() * 55);
      const month = String(1 + Math.floor(random() * 12)).padStart(2, '0');
      const day = String(1 + Math.floor(random() * 28)).padStart(2, '0');
      return `${year}-${month}-${day}`;
    }
    default: throw new Error(`Unknown faker kind "${kind}"`);
  }
}

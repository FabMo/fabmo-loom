// Comments on gallery builds (app/gallery.html) — feedback on the designs
// from whoever is looking at them.
//
// A public page with a public text box, so the whole design is about what
// an anonymous stranger can do with it:
//   - a comment is plain text, shown as text (the page never sets innerHTML
//     from it); control characters are dropped, length is capped;
//   - no links: a comment containing a URL is refused. Links are what spam
//     is for, and a comment on a plywood shelf does not need one;
//   - it must name a build that is on the shelf (the gallery index);
//   - 5 per hour per address, 200 per day for the whole app, rolling;
//   - a filled "website" field (hidden from people, irresistible to form
//     bots) is answered "ok" and thrown away;
//   - comments show at once (review after, not before). `hide(id)` takes
//     one down; `moderate: true` holds every new comment until `show(id)`.
//
// Storage: one append-only JSONL file, read fresh on every call (the CLI
// and the server share it). Lines are a comment or a {hide|show: id} mark.
// The address is never stored — only a salted hash, enough to see that
// five comments came from one place. WRITABLE BY THE SERVER'S USER
// (production runs as nodeapp): the constructor probes and warns.
// Clock-dependent calls take `now` (ms) so the test drives the clock.

import fs from 'node:fs';
import crypto from 'node:crypto';

export const COMMENTS_FILE = '/var/opt/apps/.loom-gallery-comments.jsonl';
export const GALLERY_INDEX = '/var/opt/apps/published/loom/app/gallery/index.json';
export const LIMITS = { perIp: 5, ipWindowMs: 3600e3, perApp: 200, appWindowMs: 24 * 3600e3, text: 800, name: 40, minText: 2 };

const KEY_RE = /^[\w.-]{1,120}$/;
const URL_RE = /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|io|ru|cn|info|biz|xyz|top|shop|site|online|co|me|ly|app|dev)\b)/i;
// drop control characters (keep newline), collapse runs of blank lines and spaces
const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u0009\u000B-\u001F\u007F​-‏‪-‮⁦-⁩]/g, '')
  .replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);

export class GalleryComments {
  constructor({ file = COMMENTS_FILE, indexFile = GALLERY_INDEX, limits = {}, moderate = false, log = console } = {}) {
    this.file = file; this.indexFile = indexFile; this.moderate = moderate; this.log = log;
    this.limits = { ...LIMITS, ...limits };
    this.salt = crypto.createHash('sha256').update(`loom-gallery:${file}`).digest('hex').slice(0, 16);
    this.recent = [];                // { ip, ts } of accepted comments, in memory — the meter
    try { fs.appendFileSync(this.file, ''); }
    catch { this.log.warn?.(`[gallery-comments] ${this.file} is not writable by this process — comments will be refused`); }
  }

  // every line of the file → { comments (visible), all }
  read() {
    let lines = [];
    try { lines = fs.readFileSync(this.file, 'utf8').split('\n').filter(Boolean); } catch { /* no file yet */ }
    const all = new Map();
    for (const l of lines) {
      let j; try { j = JSON.parse(l); } catch { continue; }
      if (j.hide && all.has(j.hide)) all.get(j.hide).hidden = true;
      else if (j.show && all.has(j.show)) all.get(j.show).hidden = false;
      else if (j.id && j.key && typeof j.text === 'string') all.set(j.id, { ...j, hidden: !!j.held });
    }
    return [...all.values()];
  }

  // what the page gets: visible comments only, and never the address hash
  list() {
    return this.read().filter(c => !c.hidden).map(({ id, key, name, text, ts }) => ({ id, key, name, text, ts }));
  }

  knownKey(key) {
    try { return JSON.parse(fs.readFileSync(this.indexFile, 'utf8')).cards.some(c => c.key === key); }
    catch { return false; }          // no shelf to comment on
  }

  add({ key, name, text, website, ip } = {}, now = Date.now()) {
    if (website) return { ok: true, dropped: true };                    // the bot trap: say yes, keep nothing
    if (typeof key !== 'string' || !KEY_RE.test(key) || !this.knownKey(key)) return { ok: false, status: 404, error: 'That build is not in the gallery.' };
    const body = clean(text, this.limits.text + 1);
    if (typeof text !== 'string' || body.length < this.limits.minText) return { ok: false, status: 400, error: 'Write a comment first.' };
    if (body.length > this.limits.text) return { ok: false, status: 400, error: `Keep it under ${this.limits.text} characters.` };
    const who = clean(String(name ?? '').replace(/\n/g, ' '), this.limits.name) || 'Visitor';
    if (URL_RE.test(body) || URL_RE.test(who)) return { ok: false, status: 400, error: 'Comments cannot contain links or web addresses.' };

    const L = this.limits, addr = String(ip ?? 'unknown');
    this.recent = this.recent.filter(r => now - r.ts < L.appWindowMs);
    if (this.recent.filter(r => r.ip === addr && now - r.ts < L.ipWindowMs).length >= L.perIp) return { ok: false, status: 429, error: 'That is a lot of comments — try again in an hour.' };
    if (this.recent.length >= L.perApp) return { ok: false, status: 429, error: 'The comment box is full for today — try again tomorrow.' };

    const c = { id: `c_${crypto.randomBytes(6).toString('hex')}`, key, name: who, text: body, ts: new Date(now).toISOString(),
      from: crypto.createHash('sha256').update(this.salt + addr).digest('hex').slice(0, 12), ...(this.moderate ? { held: true } : {}) };
    try { fs.appendFileSync(this.file, JSON.stringify(c) + '\n'); }
    catch { return { ok: false, status: 503, error: 'Comments are not being saved right now.' }; }
    this.recent.push({ ip: addr, ts: now });
    return { ok: true, held: !!c.held, comment: { id: c.id, key, name: who, text: body, ts: c.ts } };
  }

  mark(kind, id) {
    if (!this.read().some(c => c.id === id)) return false;
    fs.appendFileSync(this.file, JSON.stringify({ [kind]: id, ts: new Date().toISOString() }) + '\n');
    return true;
  }
  hide(id) { return this.mark('hide', id); }
  show(id) { return this.mark('show', id); }
}

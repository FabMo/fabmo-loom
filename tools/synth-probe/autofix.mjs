// Unattended fix runs — the step after autoprompt.mjs.
//
// The nightly measures and ranks; until 2026-11-26 every fix waited for an
// attended session, and the queue's top stayed the same for weeks. Brian:
// "I'd much rather see something I don't like, log in and work with you to
// fix it than to hold up progress because I'm not approving work on needed
// changes." So the gate moved from BEFORE the work to AFTER it:
//
//   1. pick the top open class that is an AUTHORING slip or a ROBUSTNESS
//      bug (never a capability gap — those are what-to-build calls) and has
//      fresh evidence;
//   2. run its brief with a headless agent in a THROWAWAY WORKTREE — the
//      working tree is the live site (published/loom is a symlink to it);
//   3. judge the result here, not by the agent's word: the tests that
//      passed before still pass, the corpus has 0 regressions, the class's
//      own prompts are re-asked live, nothing protected was touched;
//   4. leave a REPORT + a patch under runs/autofix/<day>-<class>/ and a
//      line in runs/autofix/QUEUE.md. Nothing is merged, committed to a
//      shared branch or pushed. A person applies the patch or deletes it.
//
// What stays attended (the anti-Boeing rule, AGENTS.md non-negotiable 2):
// a run whose diff touches the verifier, the machinability gate, the
// claims check, an overlap allowance, the corpus, or REMOVES lines from an
// existing test is reported NEEDS A PERSON whatever its tests say.
//
// Also here: --diagnose <day> turns the nightly's one-line "SHIPPED-class
// regression: <id>" flags into a cause, appended to that day's ATTENTION
// file. Read-only; changes nothing.
//
// Usage: node autofix.mjs                  pick a class and run it
//        node autofix.mjs <class>          run that class (any kind — attended use)
//        node autofix.mjs --dry            show what would be picked
//        node autofix.mjs --diagnose DAY   diagnose DAY's regression flags
//        node autofix.mjs --nightly DAY    diagnose, then a fix run (what nightly.mjs starts)

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, readdirSync, symlinkSync, rmSync, cpSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';

const HERE = new URL('./', import.meta.url).pathname;
const REPO = new URL('../../', import.meta.url).pathname.replace(/\/$/, '');
const RUNS = `${HERE}runs/`;
const AF = `${RUNS}autofix/`;
const WT_ROOT = `${dirname(REPO)}/.loom-autofix/`;
const CLAUDE = process.env.CLAUDE_BIN || `${dirname(process.execPath)}/claude`;
const KINDS = new Set(['authoring', 'robustness']);
const COOLDOWN_DAYS = 14;          // a class is not retried sooner, whatever happened
const AGENT_MINUTES = 75, AGENT_BUDGET_USD = 25;
const RETEST_MAX = 6;
const DAILY_UNTIL = '2026-12-03';   // nightly fix runs through this date (UTC), then…
const WEEKLY_ON = 4;                 // …only on this weekday: 4 = Thursday

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const after = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const DAY = after('--nightly') ?? after('--diagnose') ?? new Date().toISOString().slice(0, 10);
const forced = args.find((a, i) => !a.startsWith('--') && !/^\d{4}-\d\d-\d\d$/.test(a) && !['--nightly', '--diagnose'].includes(args[i - 1]));
const log = (m) => console.log(`[autofix ${new Date().toISOString().slice(11, 19)}] ${m}`);
const sh = (cmd, a, opts = {}) => {
  const r = spawnSync(cmd, a, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...opts });
  return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? ''), stdout: r.stdout ?? '', timedOut: r.error?.code === 'ETIMEDOUT' };
};
const git = (dir, ...a) => sh('git', ['-C', dir, ...a]);
const readJson = (f, d) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return d; } };
mkdirSync(AF, { recursive: true });

// one run at a time (a fix run is hours long; the next night must not pile on)
const LOCK = `${AF}LOCK`;
if (existsSync(LOCK)) {
  const pid = Number(readFileSync(LOCK, 'utf8'));
  try { process.kill(pid, 0); log(`another run is going (pid ${pid}) — leaving it alone`); process.exit(0); } catch { /* stale */ }
}
if (!flag('--dry')) writeFileSync(LOCK, String(process.pid));
const unlock = () => { try { if (readFileSync(LOCK, 'utf8') === String(process.pid)) rmSync(LOCK); } catch {} };
process.on('exit', unlock);
process.on('uncaughtException', (e) => { log(`CRASHED: ${String(e?.stack ?? e).slice(0, 600)}`); process.exit(1); });

// the headless agent. Tools are an allow-list; anything else is refused by
// the CLI itself (there is nobody to ask). acceptEdits covers file edits.
function agent(prompt, { cwd, tools, minutes, budget }) {
  const r = sh(CLAUDE, ['-p', prompt, '--permission-mode', 'acceptEdits', '--allowedTools', ...tools,
    '--output-format', 'json', '--max-budget-usd', String(budget)], { cwd, timeout: minutes * 60_000 });
  let j = null;
  try { j = JSON.parse(r.stdout.trim().split('\n').pop()); } catch {}
  return { ok: !!j && !j.is_error, text: j?.result ?? r.out.slice(-2000), cost: j?.total_cost_usd ?? null, timedOut: r.timedOut, denials: j?.permission_denials?.length ?? 0 };
}

// ---------------------------------------------------------------- diagnose
function diagnose(day) {
  const tri = readJson(`${RUNS}${day}-triage.json`, null);
  const flags = tri?.shippedRegressions ?? [];
  if (!flags.length) { log(`${day}: no regression flags to diagnose`); return; }
  const att = `${RUNS}ATTENTION-${day}.md`;
  if (existsSync(att) && /## Diagnosis/.test(readFileSync(att, 'utf8'))) { log(`${day}: already diagnosed`); return; }
  log(`${day}: diagnosing ${flags.map(f => f.id).join(', ')}`);
  const a = agent(`You are diagnosing a flag raised by the nightly probe of the Loom app (repo: ${REPO}). READ-ONLY: change no file anywhere; do not commit; use node only to replay and inspect.

The triage model flagged these rows of ${day} as regressions of classes the ledger says were SHIPPED: ${JSON.stringify(flags)}.
The rows are in ${RUNS}${day}-results.jsonl (one JSON object per line, find them by "id"; rawActions / revisedActions / summary / weaveErrors / loop are the evidence). The class ledger is ${HERE}ledger.md. tools/synth-probe/corpus-lib.mjs (loadEnv, replayRow) replays recorded actions through the current code with no model call; PROBE.md explains the harness.

For EACH flagged id answer, in this order, in plain English a reader with no context can follow:
1. What the person asked for and what came out (one or two sentences, with the numbers).
2. Reproduce it offline from the recorded actions and say whether it reproduces.
3. The cause, as precisely as the evidence allows: the file and function, or the prompt rule the model did not follow. Say which of these it is: (a) a code regression in a shipped fix, (b) an authoring slip by the model that the shipped code does not prevent, (c) a mislabel — the row belongs to a different class (name it), (d) a probe artifact (for example the probe weaving with no machine size declared).
4. What you checked and what you did not.
5. The smallest fix you would try, and whether it would touch the verifier, the machinability gate or the claims check.

Finish with nothing after the last diagnosis. No preamble.`, { cwd: REPO, tools: ['Read', 'Grep', 'Glob', 'Bash(node:*)', 'Bash(ls:*)', 'Bash(git log:*)', 'Bash(git diff:*)'], minutes: 25, budget: 6 });
  const body = `\n## Diagnosis (unattended, ${new Date().toISOString().slice(0, 16)}Z${a.cost != null ? `, $${a.cost.toFixed(2)}` : ''})\n\n${a.ok ? a.text.trim() : `The diagnosis run did not finish${a.timedOut ? ' (timed out)' : ''}: ${a.text.slice(-400)}`}\n`;
  if (existsSync(att)) appendFileSync(att, body); else writeFileSync(att, `# Probe attention — ${day}\n${body}`);
  log(`${day}: diagnosis → runs/ATTENTION-${day}.md`);
}

// -------------------------------------------------------------------- pick
// INDEX.md is autoprompt's ranked table: | # | class | kind | synthetic | funnel | last 14 d | last seen |
function ranked() {
  const f = `${RUNS}fix-prompts/INDEX.md`;
  if (!existsSync(f)) return [];
  return readFileSync(f, 'utf8').split('\n').map(l => l.split('|').map(c => c.trim())).filter(c => /^\d+$/.test(c[1] ?? ''))
    .map(c => ({ rank: +c[1], key: c[2].replace(/^\[([^\]]+)\].*$/, '$1'), kind: c[3], synth: +c[4], funnel: +c[5], recent: +c[6], lastSeen: c[7] }));
}
const stateFile = `${AF}state.json`;
const state = readJson(stateFile, { attempts: [] });
const cooling = (key) => state.attempts.some(a => a.class === key && (Date.now() - Date.parse(a.day)) / 86400e3 < COOLDOWN_DAYS);

function pick() {
  const all = ranked();
  if (forced) return all.find(c => c.key === forced.toLowerCase()) ?? { key: forced.toLowerCase(), kind: 'forced', recent: 0 };
  return all.find(c => KINDS.has(c.kind) && c.recent >= 1 && !cooling(c.key)) ?? null;
}

// ------------------------------------------------------------------ gates
const PROTECTED = [/^ir\/verify\.js$/, /^ir\/machinability\.js$/, /^test\/verify-test\.mjs$/, /^test\/machinability-test\.mjs$/,
  /^tools\/synth-probe\/corpus.*\.jsonl$/, /^tools\/synth-probe\/(test-corpus|corpus-lib|autofix|nightly)\.mjs$/, /^AGENTS\.md$/, /^package(-lock)?\.json$/];
const SENSITIVE = /MACHINABILITY_LEVELS|allowOverlap|checkClaims|verifyJob|checkMachinability|edgeScopeRoot|EDGE_GRACE/;
const isTest = (f) => /^test\//.test(f) || /(^|\/)test[^/]*\.mjs$/.test(f);

// read ONCE: another session may add a test to package.json while a run is
// going, and a command the worktree has no file for is not a broken test
let TESTS = null;
function testCommands() {
  return (TESTS ??= JSON.parse(readFileSync(`${REPO}/package.json`, 'utf8')).scripts.test.split('&&').map(s => s.trim()).filter(Boolean));
}
function runTests(dir, { corpus }) {
  const res = {};
  for (const cmd of testCommands()) {
    const isCorpus = /test-corpus/.test(cmd);
    if (isCorpus && !corpus) continue;
    const [bin, ...a] = cmd.split(/\s+/);
    const r = sh(bin, a, { cwd: dir, timeout: (isCorpus ? 200 : 20) * 60_000 });
    res[cmd] = { ok: r.code === 0, tail: r.out.trim().split('\n').slice(-6).join('\n'), timedOut: r.timedOut };
    if (isCorpus) res[cmd].line = r.out.split('\n').find(l => l.startsWith('[corpus]')) ?? '';
  }
  return res;
}
// the live tree's changed and untracked files → content hash, so a change
// during the run can be NAMED. Other sessions edit this tree all day (it is
// where the work happens), so a difference is reported with its files for
// a person to place — the agent has no business there, a colleague does.
function treeState() {
  const m = {};
  for (const l of git(REPO, 'status', '--porcelain').stdout.split('\n').filter(Boolean)) {
    const f = l.slice(3).replace(/^"|"$/g, '');
    try { m[f] = createHash('sha1').update(readFileSync(`${REPO}/${f}`)).digest('hex'); } catch { m[f] = 'dir-or-gone'; }
  }
  return m;
}
const treeDiff = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(f => a[f] !== b[f]).sort();

// the class's own recent asks, with what they did on the night they were recorded
function evidenceRows(key) {
  const rows = [];
  for (const f of readdirSync(RUNS).filter(f => /^\d{4}-\d\d-\d\d-triage\.json$/.test(f)).sort().reverse()) {
    const day = f.slice(0, 10);
    if ((Date.now() - Date.parse(day)) / 86400e3 > 21) break;
    const ids = (readJson(RUNS + f, {}).classified ?? []).filter(c => String(c.class).toLowerCase() === key).map(c => c.id);
    if (!ids.length) continue;
    const prompts = readJson(`${RUNS}${day}-prompts.json`, []);
    const results = existsSync(`${RUNS}${day}-results.jsonl`) ? readFileSync(`${RUNS}${day}-results.jsonl`, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
    for (const id of ids) {
      const p = prompts.find(x => x.id === id), r = results.find(x => x.id === id);
      if (p && r && !p.photo && !rows.some(x => x.id === id)) rows.push({ id, day, prompt: p, before: { outcome: r.outcome, verified: r.verified ?? null, declined: (r.declined ?? []).length } });
    }
    if (rows.length >= RETEST_MAX) break;
  }
  return rows.slice(0, RETEST_MAX);
}
const good = (o) => o.outcome === 'FULFILLED' && o.verified === true;
const score = (o) => (good(o) ? 3 : o.verified === true ? 2 : o.outcome === 'DECLINED' ? 1 : 0);   // a built-and-checked partial beats an honest decline beats a build that fails its check

// -------------------------------------------------------------------- run
function fixRun() {
  const c = pick();
  if (!c) { log(`nothing to run: no open authoring/robustness class with evidence in the last 14 days that is out of its ${COOLDOWN_DAYS}-day cool-down`); return; }
  log(`picked ${c.key} (${c.kind}, ${c.recent} hits in 14 d${c.rank ? `, rank ${c.rank}` : ''})`);
  if (flag('--dry')) return;

  const name = `${DAY}-${c.key.replace(/[^a-z0-9-]+/g, '-')}`;
  const out = `${AF}${name}/`, wt = `${WT_ROOT}${name}`, branch = `unattended-fix/${name}`;   // not autofix/…: the repo's working branch is itself named autofix
  mkdirSync(out, { recursive: true });
  const report = { class: c.key, kind: c.kind, day: DAY, verdict: 'DID NOT RUN', reasons: [], notes: [] };
  const done = () => {
    // a run that never started (no worktree, no brief) does not use up the class's cool-down
    if (report.verdict !== 'DID NOT RUN') { state.attempts.push({ class: c.key, day: DAY, verdict: report.verdict }); writeFileSync(stateFile, JSON.stringify(state, null, 1)); }
    writeReport(out, name, report);
    git(REPO, 'worktree', 'remove', '--force', wt);
    git(REPO, 'branch', '-D', branch);
    log(`${c.key}: ${report.verdict} → runs/autofix/${name}/REPORT.md`);
  };

  // the brief, regenerated for this class (deterministic, no model call)
  const b = sh('node', ['autoprompt.mjs', c.key], { cwd: HERE });
  if (b.code !== 0) { report.reasons.push(`no brief: ${b.out.slice(-300)}`); return done(); }
  const brief = b.stdout;
  writeFileSync(`${out}brief.md`, brief);

  // a throwaway copy of the working tree as it stands: HEAD + the uncommitted
  // work (the live site IS the working tree), committed on a scratch branch
  // so the fix is exactly the diff from that commit
  rmSync(wt, { recursive: true, force: true }); git(REPO, 'worktree', 'prune'); git(REPO, 'branch', '-D', branch);
  mkdirSync(WT_ROOT, { recursive: true });
  const add = git(REPO, 'worktree', 'add', '-b', branch, wt, 'HEAD');
  if (add.code !== 0) { report.reasons.push(`could not make the worktree: ${add.out.slice(-300)}`); return done(); }
  const wip = sh('git', ['-C', REPO, 'diff', 'HEAD', '--binary']);
  if (wip.stdout.trim()) {
    const ap = sh('git', ['-C', wt, 'apply', '--whitespace=nowarn'], { input: wip.stdout });
    if (ap.code !== 0) { report.reasons.push(`could not carry the uncommitted work into the worktree: ${ap.out.slice(-300)}`); return done(); }
  }
  for (const f of git(REPO, 'ls-files', '--others', '--exclude-standard').stdout.split('\n').filter(Boolean)) cpSync(`${REPO}/${f}`, `${wt}/${f}`, { recursive: true });
  for (const f of ['node_modules', 'app/guests.local.mjs', 'app/exemplars.json', 'app/exemplars.json.gz', 'tools/synth-probe/corpus.local.jsonl', 'tools/synth-probe/runs'])
    if (existsSync(`${REPO}/${f}`) && !existsSync(`${wt}/${f}`)) symlinkSync(`${REPO}/${f}`, `${wt}/${f}`);
  git(wt, 'add', '-A');
  sh('git', ['-C', wt, '-c', 'user.name=loom-autofix', '-c', 'user.email=autofix@localhost', 'commit', '-q', '-m', `baseline: working tree of ${DAY} (scratch, never pushed)`]);
  const base = git(wt, 'rev-parse', 'HEAD').stdout.trim();

  log('baseline tests (everything but the corpus — the nightly just replayed it)…');
  const before = runTests(wt, { corpus: false });
  const liveBefore = treeState();
  const ev = evidenceRows(c.key);

  log(`agent at work in ${wt} (up to ${AGENT_MINUTES} min)…`);
  const a = agent(`You are running UNATTENDED, with nobody to answer questions, in a throwaway git worktree of the fabmo-loom repo:

  ${wt}

The brief below was written for the original checkout at ${REPO}. Wherever it names that path, use this worktree instead. The original is the LIVE website — never read-modify-write anything under it, and change nothing outside this worktree. A fix that needs a change in another repository (a guest app such as furniture_designer_app) is out of scope: stop and say so.

Rules that override the brief:
- Do not commit, push, merge or bless. Leave your changes uncommitted in this worktree. Never run test-corpus.mjs with --bless, and do not edit tools/synth-probe/corpus*.jsonl, ledger.md, or anything under tools/synth-probe/runs/ (that directory is a link to shared data).
- Never touch ir/verify.js, ir/machinability.js, MACHINABILITY_LEVELS, checkClaims or any overlap allowance, and never delete or loosen an existing test, to make something pass. If the honest fix needs one of those, STOP, change nothing, and say so in RESULT.md — a person will take it from there. That outcome is a success, not a failure.
- Prefer the smallest change that removes the cause. For an authoring slip that is usually a prompt rule or a catalog doc sentence plus a test in app/test.mjs; for a robustness bug, the fix plus a test that fails without it.
- Do not run the whole corpus (node tools/synth-probe/test-corpus.mjs takes about ninety minutes); the harness runs it after you. Run the focused tests you touch, and app/test.mjs.
- Live model calls cost money: at most ${RETEST_MAX} live-retest prompts in total.
- When you are done, or have decided not to build, write RESULT.md at the top of the worktree for a reader who has seen none of this: what was wrong (one paragraph), what you changed and why that removes the cause (files and functions), what you ran and what it printed, what you did NOT verify, and every decision you made that a person might have made differently. Plain sentences, no shorthand.

----- THE BRIEF -----

${brief}`, { cwd: wt, tools: ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash(node:*)', 'Bash(ls:*)', 'Bash(git diff:*)', 'Bash(git status:*)', 'Bash(git log:*)'], minutes: AGENT_MINUTES, budget: AGENT_BUDGET_USD });
  report.agentCost = a.cost; report.agentText = a.text;
  if (a.timedOut) report.notes.push(`The agent hit its ${AGENT_MINUTES}-minute limit; what it had changed by then was still judged.`);
  if (a.denials) report.notes.push(`${a.denials} tool call(s) were refused by the allow-list.`);
  if (existsSync(`${wt}/RESULT.md`)) { writeFileSync(`${out}RESULT.md`, readFileSync(`${wt}/RESULT.md`, 'utf8')); rmSync(`${wt}/RESULT.md`); }

  const strayed = treeDiff(liveBefore, treeState());
  if (strayed.length) report.notes.push(`Files in the LIVE working tree changed while the agent worked: ${strayed.slice(0, 12).join(', ')}${strayed.length > 12 ? ` (+${strayed.length - 12} more)` : ''}. That is normal if a session was working there at the time; if nobody was, the agent strayed and these need a look before anything else.`);

  // the fix = everything that differs from the baseline commit
  git(wt, 'add', '-A', '-N');
  const patch = sh('git', ['-C', wt, 'diff', base, '--binary']).stdout;
  const files = git(wt, 'diff', base, '--name-only').stdout.split('\n').filter(Boolean);
  report.files = files; report.stat = git(wt, 'diff', base, '--stat').stdout.trim();
  if (!files.length) { report.verdict = 'NO CHANGE'; report.reasons.push('The agent changed no file (see RESULT.md for why).'); return done(); }
  writeFileSync(`${out}fix.patch`, patch);

  const attended = [];
  for (const f of files) if (PROTECTED.some(re => re.test(f))) attended.push(`touches a protected file: ${f}`);
  const removed = (f) => git(wt, 'diff', base, '--', f).stdout.split('\n').filter(l => /^-[^-]/.test(l));
  for (const f of files.filter(isTest)) { const n = removed(f).length; if (n) attended.push(`removes or rewrites ${n} line(s) of an existing test: ${f}`); }
  const touched = patch.split('\n').filter(l => /^[-+][^-+]/.test(l) && SENSITIVE.test(l));
  if (touched.length) attended.push(`${touched.length} changed line(s) mention a gate (${[...new Set(touched.flatMap(l => l.match(new RegExp(SENSITIVE, 'g')) ?? []))].join(', ')})`);

  log('tests after (with the full corpus — about ninety minutes)…');
  const afterT = runTests(wt, { corpus: true });
  report.tests = Object.entries(afterT).map(([cmd, r]) => ({ cmd, ok: r.ok, was: before[cmd]?.ok ?? null, tail: r.ok ? '' : r.tail, line: r.line }));
  const broke = report.tests.filter(t => !t.ok && t.was !== false && !/test-corpus/.test(t.cmd));
  for (const t of broke) report.reasons.push(`a test that passed before now fails: ${t.cmd}`);
  const corpus = report.tests.find(t => /test-corpus/.test(t.cmd));
  const regress = Number(corpus?.line?.match(/(\d+) REGRESSION/)?.[1] ?? NaN);
  report.corpusLine = corpus?.line ?? '';
  if (!corpus?.line) report.reasons.push('the corpus check did not finish');
  else if (regress > 0) report.reasons.push(`the corpus check found ${regress} regression(s)`);

  // re-ask the class's own prompts through the same loop the nightly uses
  if (ev.length) {
    log(`re-asking ${ev.length} of the class's prompts live…`);
    const pf = `${wt}/tools/synth-probe/autofix-prompts.json`, rf = `${wt}/tools/synth-probe/results-autofix.jsonl`;
    writeFileSync(pf, JSON.stringify(ev.map(e => e.prompt)));
    sh('node', ['probe.mjs', './autofix-prompts.json', './results-autofix.jsonl'], { cwd: `${wt}/tools/synth-probe`, timeout: 40 * 60_000 });
    const rows = existsSync(rf) ? readFileSync(rf, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
    report.retest = ev.map(e => {
      const r = rows.find(x => x.id === e.id);
      const now = r ? { outcome: r.outcome, verified: r.verified ?? null, declined: (r.declined ?? []).length } : null;
      return { id: e.id, day: e.day, ask: e.prompt.prompt, before: e.before, after: now, change: !now ? 'no result' : score(now) > score(e.before) ? 'better' : score(now) < score(e.before) ? 'worse' : 'same' };
    });
    if (rows.length) writeFileSync(`${out}retest.jsonl`, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  } else report.notes.push('No recent prompt of this class could be re-asked (none in the last 21 days with a saved prompt), so there is no before/after.');
  const better = (report.retest ?? []).filter(r => r.change === 'better').length, worse = (report.retest ?? []).filter(r => r.change === 'worse').length;
  if (worse) report.reasons.push(`${worse} of the class's own prompts came out worse on the re-ask`);

  report.attended = attended;
  report.verdict = report.reasons.length ? 'FAILED A CHECK'
    : attended.length ? 'NEEDS A PERSON'
    : (report.retest?.length && !better) ? 'PASSES, BUT NO PROMPT IMPROVED'
    : 'READY TO APPLY';
  done();
}

function writeReport(out, name, r) {
  const o = (x) => (x ? `${x.outcome}${x.verified === true ? ', passed the check' : x.verified === false ? ', FAILED the check' : ''}${x.declined ? `, ${x.declined} left out` : ''}` : '—');
  const md = `# Unattended fix — ${r.class} (${r.day})

**Verdict: ${r.verdict}**

${r.reasons.length ? r.reasons.map(x => `- ${x}`).join('\n') + '\n' : ''}${(r.attended ?? []).length ? `\nWhy a person is needed (the run is otherwise judged as usual):\n${r.attended.map(x => `- ${x}`).join('\n')}\n` : ''}${r.notes.length ? '\n' + r.notes.map(x => `- ${x}`).join('\n') + '\n' : ''}
Class kind: ${r.kind}. Agent cost: ${r.agentCost != null ? `$${r.agentCost.toFixed(2)}` : 'unknown'}. Nothing was merged, committed or pushed; the live site is unchanged.

## The class's own prompts, re-asked live

${(r.retest ?? []).length ? `| Prompt | Night it was recorded | Then | Now | |\n|---|---|---|---|---|\n${r.retest.map(t => `| ${t.id} | ${t.day} | ${o(t.before)} | ${o(t.after)} | ${t.change} |`).join('\n')}\n\nOne ask each way, and the model does not answer the same way twice: read "better" on a single prompt as a hint, on most of them as a result.\n\n${r.retest.map(t => `- **${t.id}**: "${String(t.ask).slice(0, 240)}"`).join('\n')}` : 'None.'}

## Tests

${(r.tests ?? []).length ? `${r.tests.filter(t => t.ok).length} of ${r.tests.length} test commands pass. ${r.corpusLine || ''}\n${r.tests.filter(t => !t.ok).map(t => `\n- FAILS${t.was === false ? ' (it also failed before the fix)' : ''}: \`${t.cmd}\`\n\n\`\`\`\n${t.tail}\n\`\`\``).join('\n')}` : 'Not run.'}

## What changed

${r.files?.length ? '```\n' + r.stat + '\n```' : 'Nothing.'}

## To take it or leave it

${r.files?.length ? `Apply to the working tree (which is the live site): \`git -C ${REPO} apply tools/synth-probe/runs/autofix/${name}/fix.patch\`\n\nLeave it: do nothing. The class will not be tried again for ${COOLDOWN_DAYS} days; delete its line in \`runs/autofix/state.json\` to retry sooner.` : 'Nothing to apply.'}

## The agent's own account

${existsSync(`${out}RESULT.md`) ? 'See `RESULT.md` beside this file. Its last message:' : 'It wrote no RESULT.md. Its last message:'}

${String(r.agentText ?? '(none)').trim().slice(0, 4000)}
`;
  writeFileSync(`${out}REPORT.md`, md);
  const line = `- ${r.day} — **${r.class}** — ${r.verdict}${(r.retest ?? []).length ? ` (${r.retest.filter(t => t.change === 'better').length} of ${r.retest.length} prompts better)` : ''} — [report](${name}/REPORT.md)\n`;
  const q = `${AF}QUEUE.md`;
  if (!existsSync(q)) writeFileSync(q, '# Unattended fix runs — newest last\n\nEach line is one run. READY TO APPLY means every check passed and at least one of the class\'s prompts improved; nothing is ever applied for you.\n\n');
  appendFileSync(q, line);
}

if (after('--diagnose')) diagnose(DAY);
else if (after('--nightly')) {
  try { diagnose(DAY); } catch (e) { log(`diagnose failed: ${String(e?.message ?? e).slice(0, 200)}`); }
  // Brian, 2026-11-26: a fix run every night for the first week, then one a
  // week to hold the spend down. Diagnosis of a regression flag stays
  // nightly (it only runs when there is a flag). A run by hand ignores this.
  const due = DAY <= DAILY_UNTIL || new Date(`${DAY}T12:00:00Z`).getUTCDay() === WEEKLY_ON;
  if (due) fixRun(); else log(`${DAY}: no fix run tonight — weekly since ${DAILY_UNTIL}, next on a ${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][WEEKLY_ON]} (UTC)`);
}
else fixRun();

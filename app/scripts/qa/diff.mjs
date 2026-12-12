/**
 * Compares the latest pull (.tmp/qa/<ex>.json) with what was last synced to
 * the tracker (.tmp/qa/<ex>-synced.json) and prints what to write:
 *   node app/scripts/qa/diff.mjs koko-125          -> JSON { new_turns, new_sessions, changed_sessions, new_visitors, changed_visitors, pulled_at }
 *   node app/scripts/qa/diff.mjs koko-125 --ops    -> prints the db_write ops array (new docs `set`, changed fields `merge`
 *                                                     with ifVersion from .tmp/qa/<ex>-versions.json, meta/sync last)
 *   node app/scripts/qa/diff.mjs koko-125 --commit [v1,v2,...] -> marks the latest pull as synced; pass the versions
 *                                                     db_write returned, in op order, to record them
 * changed_* entries hold only the fields that changed (merge them; the page may
 * have set a visitor `name` or a turn verdict/note, which this never touches).
 */
import { readFileSync, writeFileSync, copyFileSync, existsSync, unlinkSync } from "node:fs";
const ex = process.argv[2];
const cur = `.tmp/qa/${ex}.json`, done = `.tmp/qa/${ex}-synced.json`;
const vfile = `.tmp/qa/${ex}-versions.json`, pfile = `.tmp/qa/${ex}-pending.json`;
const versions = existsSync(vfile) ? JSON.parse(readFileSync(vfile, "utf8")) : {};
if (process.argv.includes("--commit")) {
  const vs = process.argv[process.argv.indexOf("--commit") + 1];
  if (vs && existsSync(pfile)) {
    const paths = JSON.parse(readFileSync(pfile, "utf8"));
    vs.split(",").forEach((v, i) => {
      if (paths[i] === "meta/sync") writeFileSync(`.tmp/qa/${ex}-meta-version`, v);
      else if (paths[i]) versions[paths[i]] = Number(v);
    });
    writeFileSync(vfile, JSON.stringify(versions));
    unlinkSync(pfile);
  }
  copyFileSync(cur, done); console.log("committed"); process.exit(0);
}
const a = JSON.parse(readFileSync(cur, "utf8"));
const b = existsSync(done) ? JSON.parse(readFileSync(done, "utf8")) : { turns: [], sessions: [], visitors: [] };
const byId = (xs) => new Map(xs.map((x) => [x.id, x]));
const diff = (prev, next) => {
  const out = {};
  for (const k of Object.keys(next)) if (JSON.stringify(prev[k]) !== JSON.stringify(next[k])) out[k] = next[k];
  return out;
};
const split = (now, before) => {
  const old = byId(before), add = [], changed = [];
  for (const x of now) {
    const p = old.get(x.id);
    if (!p) add.push(x);
    else { const d = diff(p, x); if (Object.keys(d).length) changed.push({ id: x.id, ...d }); }
  }
  return [add, changed];
};
const oldTurns = new Set(b.turns.map((t) => t.id));
const [newSessions, changedSessions] = split(a.sessions, b.sessions);
const [newVisitors, changedVisitors] = split(a.visitors, b.visitors);
const out = {
  pulled_at: a.pulled_at,
  new_turns: a.turns.filter((t) => !oldTurns.has(t.id)),
  new_sessions: newSessions, changed_sessions: changedSessions,
  new_visitors: newVisitors, changed_visitors: changedVisitors,
};
if (process.argv.includes("--ops")) {
  const ops = [];
  const add = (op, path, data) => ops.push(versions[path] ? { op: op === "set" ? "merge" : op, path, ifVersion: versions[path], data } : { op, path, data });
  for (const t of out.new_turns) add("set", `turns/${t.id}`, t);
  for (const x of newSessions) add("set", `sessions/${x.id}`, x);
  for (const { id, ...d } of changedSessions) add("merge", `sessions/${id}`, d);
  for (const x of newVisitors) add("set", `visitors/${x.id}`, x);
  for (const { id, ...d } of changedVisitors) add("merge", `visitors/${id}`, d);
  const mv = Number(readFileSync(`.tmp/qa/${ex}-meta-version`, "utf8"));
  ops.push({ op: "merge", path: "meta/sync", ifVersion: mv, data: { pulled_at: a.pulled_at } });
  writeFileSync(pfile, JSON.stringify(ops.map((o) => o.path)));
  console.log(JSON.stringify(ops));
  process.exit(0);
}
const n = out.new_turns.length + newSessions.length + changedSessions.length + newVisitors.length + changedVisitors.length;
console.log(n ? JSON.stringify(out, null, 1) : `no changes (pulled ${a.pulled_at})`);

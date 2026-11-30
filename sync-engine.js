'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { createReadStream } = require('node:fs');

const DEFAULT_EXCLUDES = ['.obsidian', '.git', '.trash'];
async function digest(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
function inside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}
async function roots(source, target) {
  const a = await fs.realpath(source);
  const b = await fs.realpath(target);
  if (!(await fs.stat(a)).isDirectory() || !(await fs.stat(b)).isDirectory()) throw new Error('Select a folder, not a file.');
  if (inside(a, b) || inside(b, a)) throw new Error('The folders must be different and must not be nested inside each other. Keep your working vault outside iCloud Drive.');
  return [a, b];
}
async function scan(root, excludes = DEFAULT_EXCLUDES) {
  const result = new Map();
  const excluded = new Set(excludes.map(x => x.replaceAll('\\', '/').toLowerCase()));
  async function walk(dir, prefix = '') {
    for (const item of await fs.readdir(dir, { withFileTypes: true })) {
      const rel = prefix ? prefix + '/' + item.name : item.name;
      if (excluded.has(rel.toLowerCase())) continue;
      if (item.name.endsWith('.icloud')) throw new Error('An iCloud file has not been downloaded: ' + rel + '. Download the entire folder to your laptop, then try again.');
      if (item.isSymbolicLink()) throw new Error('Cannot sync symbolic links: ' + rel);
      const absolute = path.join(dir, item.name);
      if (item.isDirectory()) await walk(absolute, rel);
      else if (item.isFile()) {
        const before = await fs.stat(absolute);
        const hash = await digest(absolute);
        const after = await fs.stat(absolute);
        if (before.mtimeMs !== after.mtimeMs || before.size !== after.size) throw new Error('File is being edited: ' + rel + '. Please try again.');
        result.set(rel, { hash, size: after.size, mtimeMs: after.mtimeMs });
      }
      else throw new Error('Unsupported file type: ' + rel);
    }
  }
  await walk(root);
  return result;
}
async function makePlan(source, target, excludes = DEFAULT_EXCLUDES) {
  const [a, b] = await roots(source, target);
  const from = await scan(a, excludes);
  const to = await scan(b, excludes);
  const actions = [];
  let unchanged = 0;
  for (const [rel, file] of from) {
    const old = to.get(rel);
    if (old?.hash === file.hash) { unchanged++; continue; }
    actions.push({ rel, sourceHash: file.hash, targetHash: old?.hash ?? null, size: file.size, kind: old ? 'replace' : 'add' });
  }
  return { source: a, target: b, actions, unchanged, targetOnly: [...to.keys()].filter(k => !from.has(k)).length, excludes, createdAt: Date.now() };
}
async function currentHash(root, rel) {
  const file = path.resolve(root, ...rel.split('/'));
  if (!inside(root, file)) throw new Error('Invalid file path.');
  // Check every existing component so a directory cannot be swapped for a junction.
  let part = root;
  for (const segment of rel.split('/')) {
    part = path.join(part, segment);
    try {
      if ((await fs.lstat(part)).isSymbolicLink()) throw new Error('Symbolic link detected: ' + rel);
    } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  }
  try { return await digest(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
async function makeSyncPlan(local, cloud, excludes = DEFAULT_EXCLUDES) {
  const [source, target] = await roots(local, cloud);
  const left = await scan(source, excludes), right = await scan(target, excludes);
  const actions = [], conflicts = [];
  let unchanged = 0;
  for (const rel of new Set([...left.keys(), ...right.keys()])) {
    const a = left.get(rel), b = right.get(rel);
    if (a && b && a.hash === b.hash) { unchanged++; continue; }
    if (a && b && Math.abs(a.mtimeMs - b.mtimeMs) < 1) { conflicts.push(rel); continue; }
    const direction = !b || (a && a.mtimeMs > b.mtimeMs) ? 'upload' : 'download';
    const from = direction === 'upload' ? a : b, to = direction === 'upload' ? b : a;
    actions.push({ rel, direction, sourceHash: from.hash, targetHash: to?.hash ?? null,
      sourceMtime: from.mtimeMs, targetMtime: to?.mtimeMs ?? null,
      size: from.size, kind: to ? 'replace' : 'add' });
  }
  return { mode: 'sync', source, target, actions, conflicts, unchanged, targetOnly: 0, excludes, createdAt: Date.now() };
}
function actionPlan(plan, action) {
  return plan.mode === 'sync' && action.direction === 'download' ? { source: plan.target, target: plan.source } : plan;
}
async function check(plan, action) {
  plan = actionPlan(plan, action);
  if (await currentHash(plan.source, action.rel) !== action.sourceHash || await currentHash(plan.target, action.rel) !== action.targetHash) {
    throw new Error('File changed after preview: ' + action.rel + '. Please generate a new preview.');
  }
  if (action.sourceMtime !== undefined) {
    const from = await fs.stat(path.join(plan.source, ...action.rel.split('/')));
    const to = action.targetMtime === null ? null : await fs.stat(path.join(plan.target, ...action.rel.split('/')));
    if (Math.abs(from.mtimeMs - action.sourceMtime) >= 1 || (to && Math.abs(to.mtimeMs - action.targetMtime) >= 1)) throw new Error('Modification time changed: ' + action.rel + '. Please generate a new preview.');
  }
}
async function executePlan(plan, backupBase) {
  const [a, b] = await roots(plan.source, plan.target);
  const backupReal = await fs.realpath(backupBase);
  if (inside(a, backupReal) || inside(b, backupReal)) throw new Error('The backup folder must be outside both sync folders.');
  for (const action of plan.actions) await check(plan, action);
  const run = path.join(backupReal, new Date().toISOString().replaceAll(':', '-') + '-' + crypto.randomUUID().slice(0, 8));
  await fs.mkdir(run, { recursive: true });
  const report = { mode: plan.mode || 'one-way', source: a, target: b, conflicts: plan.conflicts || [], completed: [], backups: [], error: null };
  async function log() { await fs.writeFile(path.join(run, 'report.json'), JSON.stringify(report, null, 2), 'utf8'); }
  await log();
  try {
    for (const action of plan.actions) {
      await check(plan, action);
      const endpoints = actionPlan(plan, action);
      const src = path.join(endpoints.source, ...action.rel.split('/'));
      const dest = path.join(endpoints.target, ...action.rel.split('/'));
      const sourceStat = await fs.stat(src);
      const label = plan.mode === 'sync' ? action.direction + '/' + action.rel : action.rel;
      if (action.targetHash !== null) {
        const backup = path.join(run, 'original', ...label.split('/'));
        await fs.mkdir(path.dirname(backup), { recursive: true });
        await fs.copyFile(dest, backup);
        if (await digest(backup) !== action.targetHash) throw new Error('Destination file changed during backup: ' + action.rel);
        report.backups.push(label);
        await log();
      }
      await fs.mkdir(path.dirname(dest), { recursive: true });
      const temp = path.join(path.dirname(dest), '.manual-bridge-' + crypto.randomUUID() + '.tmp');
      try {
        await fs.copyFile(src, temp);
        if (await digest(temp) !== action.sourceHash) throw new Error('Source file changed while copying: ' + action.rel);
        await fs.utimes(temp, sourceStat.atime, sourceStat.mtime);
        await check(plan, action);
        await fs.rename(temp, dest);
      } finally { await fs.rm(temp, { force: true }).catch(() => {}); }
      report.completed.push(label);
      await log();
    }
    return { count: report.completed.length, backupPath: run };
  } catch (e) {
    report.error = e.message;
    await log();
    throw new Error(e.message + '\nCopied ' + report.completed.length + ' file(s). Report and backups: ' + run);
  }
}
module.exports = { makePlan, makeSyncPlan, executePlan, scan };

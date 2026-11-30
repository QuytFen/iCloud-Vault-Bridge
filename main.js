'use strict';
const { Plugin, PluginSettingTab, Setting, Modal, Notice, MarkdownView } = require('obsidian');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { makePlan, makeSyncPlan, executePlan } = (() => {
const module = { exports: {} };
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

return module.exports;
})();

function pickFolder() {
  return new Promise((resolve, reject) => {
    const script = 'Add-Type -AssemblyName System.Windows.Forms; $picker = New-Object System.Windows.Forms.FolderBrowserDialog; $picker.Description = "Choose the vault folder in iCloud Drive"; $picker.ShowNewFolderButton = $false; if ($picker.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; [Console]::Write($picker.SelectedPath) }; $picker.Dispose()';
    execFile('powershell.exe', ['-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-Command', script], { windowsHide: true, encoding: 'utf8' }, (err, stdout) => err ? reject(err) : resolve(stdout.trim()));
  });
}
class Preview extends Modal {
  constructor(app, plugin, plan, direction) { super(app); Object.assign(this, { plugin, plan, direction }); }
  onOpen() {
    const { contentEl } = this;
    contentEl.createEl('h2', { text: this.direction === 'upload' ? 'Upload — PC → iCloud' : this.direction === 'download' ? 'Download — iCloud → PC' : 'Two-way Sync — keep the newer version' });
    contentEl.createEl('p', { text: 'Source: ' + this.plan.source });
    contentEl.createEl('p', { text: 'Destination: ' + this.plan.target });
    const replace = this.plan.actions.filter(x => x.kind === 'replace').length;
    contentEl.createEl('p', { text: `${this.plan.actions.length - replace} new file(s) · ${replace} file(s) to overwrite · ${this.plan.unchanged} identical file(s). ${this.plan.conflicts.length} conflicting file(s) skipped.` });
    contentEl.createEl('p', { text: this.plan.mode !== 'sync' ? 'Copies files in the selected direction. Destination files with different content will be overwritten even if they are newer; existing versions are backed up. Destination-only files are kept. Wait for iCloud to finish downloading and close Obsidian on other devices before proceeding.' : 'For matching paths, the version with the newer modification time wins. Files found on only one side are copied to the other. Different content with equal timestamps is skipped. Existing versions are backed up; files are not deleted or merged. Wait for iCloud to finish downloading and close Obsidian on other devices before syncing.' });
    const list = contentEl.createEl('ul', { cls: 'micb-preview' });
    for (const action of this.plan.actions) list.createEl('li', { text: `${action.direction === 'upload' ? 'PC → iCloud' : 'iCloud → PC'} · ${action.kind === 'add' ? 'Add' : 'Overwrite'}: ${action.rel}` });
    for (const rel of this.plan.conflicts) list.createEl('li', { text: 'Skipped — different content, equal timestamps: ' + rel });
    new Setting(contentEl).addButton(b => b.setButtonText('Cancel').onClick(() => this.close())).addButton(b => b.setButtonText(this.plan.actions.length ? 'Back Up and Run' : 'No Changes').setCta().setDisabled(!this.plan.actions.length).onClick(async () => {
      b.setDisabled(true);
      this.close();
      await this.plugin.perform(this.plan, this.direction);
    }));
  }
  onClose() { this.contentEl.empty(); this.plugin.previewOpen = false; }
}
class BridgePanel extends Modal {
  constructor(app, plugin) { super(app); this.plugin = plugin; }
  onOpen() {
    this.contentEl.createEl('h2', { text: 'iCloud Vault Bridge' });
    this.contentEl.createEl('p', { text: 'Current vault: ' + this.plugin.vaultPath() });
    this.contentEl.createEl('p', { text: 'iCloud folder: ' + (this.plugin.settings.cloudPath || 'Not selected — open Path Settings below.') });
    this.contentEl.createEl('p', { text: 'Use Two-way Sync to update both folders and keep the newer version of each file. iCloud for Windows handles network uploads and downloads; this plugin cannot confirm server sync status.' });
    this.contentEl.createEl('p', { text: this.plugin.settings.autoSync ? `Auto Sync: On — every ${this.plugin.settings.autoSyncSeconds} seconds. ${this.plugin.autoStatus}` : 'Auto Sync: Off — enable it in Path Settings.' });
    new Setting(this.contentEl).addButton(b => b.setButtonText('Two-way Sync').setCta().onClick(() => { this.close(); this.plugin.preview(); }));
    new Setting(this.contentEl).addButton(b => b.setButtonText('Upload (PC → iCloud)').onClick(() => { this.close(); this.plugin.preview('upload'); })).addButton(b => b.setButtonText('Download (iCloud → PC)').onClick(() => { this.close(); this.plugin.preview('download'); }));
    new Setting(this.contentEl).addButton(b => b.setButtonText('Path Settings').onClick(() => { this.close(); this.app.setting.open(); this.app.setting.openTabById(this.plugin.manifest.id); }));
  }
  onClose() { this.contentEl.empty(); }
}
module.exports = class ManualBridge extends Plugin {
  async onload() {
    this.settings = Object.assign({ cloudPath: '', lastRun: '', autoSync: false, autoSyncSeconds: 60 }, await this.loadData());
    this.settings.autoSyncSeconds = [30, 60, 120, 300].includes(this.settings.autoSyncSeconds) ? this.settings.autoSyncSeconds : 60;
    this.unloaded = false;
    this.lastEditorChange = 0;
    this.editorRevision = 0;
    this.autoWarning = '';
    this.autoStatus = 'Waiting for the next check.';
    this.resetAutoSchedule();
    this.registerEvent(this.app.workspace.on('editor-change', () => {
      this.lastEditorChange = Date.now();
      this.editorRevision++;
    }));
    this.registerInterval(window.setInterval(() => {
      if (this.settings.autoSync && Date.now() >= this.nextAutoSyncAt) void this.autoSync();
    }, 5000));
    this.busy = false;
    this.previewOpen = false;
    this.addSettingTab(new BridgeSettings(this.app, this));
    this.addRibbonIcon('refresh-cw', 'Sync with iCloud', () => new BridgePanel(this.app, this).open());
    this.addCommand({ id: 'open-panel', name: 'Open Sync Panel', callback: () => new BridgePanel(this.app, this).open() });
    this.addCommand({ id: 'upload', name: 'Upload (PC → iCloud)', callback: () => this.preview('upload') });
    this.addCommand({ id: 'download', name: 'Download (iCloud → PC)', callback: () => this.preview('download') });
    this.addCommand({ id: 'sync', name: 'Two-way Sync (keep newer files)', callback: () => this.preview() });
  }
  onunload() { this.unloaded = true; }
  resetAutoSchedule() { this.nextAutoSyncAt = Date.now() + this.settings.autoSyncSeconds * 1000; }
  async flushEditor() {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (view?.file && view.getMode() === 'source') {
      const data = view.getViewData();
      if (await this.app.vault.read(view.file) !== data) await this.app.vault.modify(view.file, data);
    }
  }
  async autoSync() {
    if (this.unloaded || !this.settings.autoSync || this.busy || this.previewOpen) return;
    // Defer while the user is typing; retry on the next timer tick.
    if (Date.now() - this.lastEditorChange < 10000) return;
    this.resetAutoSchedule();
    if (process.platform !== 'win32') return;
    this.busy = true;
    try {
      if (!this.settings.cloudPath.trim()) throw new Error('Select your iCloud vault folder in the plugin settings first.');
      await this.flushEditor();
      const revision = this.editorRevision;
      const cloud = this.settings.cloudPath.trim();
      const plan = await makeSyncPlan(this.vaultPath(), cloud, ['.obsidian', '.git', '.trash', this.app.vault.configDir]);
      if (this.unloaded || !this.settings.autoSync || this.settings.cloudPath.trim() !== cloud || revision !== this.editorRevision) return;
      let result = { count: 0, backupPath: '' };
      if (plan.actions.length) {
        await fs.mkdir(this.backupPath(), { recursive: true });
        result = await executePlan(plan, this.backupPath());
        this.settings.lastRun = `${new Date().toLocaleString('en-US')} — Auto Sync: ${result.count} file(s); skipped ${plan.conflicts.length} conflict(s). Backups: ${result.backupPath}`;
        await this.saveSettings();
      }
      this.autoStatus = `${new Date().toLocaleTimeString('en-US')} — ${result.count} file(s) copied; ${plan.conflicts.length} conflict(s) skipped.`;
      const warning = plan.conflicts.length ? 'conflicts:' + [...plan.conflicts].sort().join('|') : '';
      if (warning && warning !== this.autoWarning) new Notice(`Auto Sync skipped ${plan.conflicts.length} conflicting file(s) with equal timestamps. Run Two-way Sync to review the preview.`, 15000);
      this.autoWarning = warning;
    } catch (e) {
      this.autoStatus = 'Auto Sync stopped: ' + e.message;
      if (this.autoWarning !== this.autoStatus) new Notice(this.autoStatus, 15000);
      this.autoWarning = this.autoStatus;
    } finally { this.busy = false; }
  }
  vaultPath() {
    if (typeof this.app.vault.adapter.getBasePath !== 'function') throw new Error('Only Obsidian desktop is supported.');
    return this.app.vault.adapter.getBasePath();
  }
  backupPath() { return path.join(os.homedir(), 'Documents', 'Manual-iCloud-Bridge-Backups'); }
  async saveSettings() { await this.saveData(this.settings); }
  async preview(direction) {
    if (this.busy || this.previewOpen) return new Notice('A preview or sync is already in progress.');
    if (process.platform !== 'win32') return new Notice('This plugin is for Windows only.');
    this.busy = true;
    const status = new Notice('Reading and comparing files…', 0);
    try {
      if (!this.settings.cloudPath.trim()) throw new Error('Select your iCloud vault folder in the plugin settings first.');
      // Flush the visible editor before hashing or receiving files.
      await this.flushEditor();
      const local = this.vaultPath();
      const cloud = this.settings.cloudPath.trim();
      const excludes = ['.obsidian', '.git', '.trash', this.app.vault.configDir];
      const plan = direction === 'upload' ? await makePlan(local, cloud, excludes)
        : direction === 'download' ? await makePlan(cloud, local, excludes)
        : await makeSyncPlan(local, cloud, excludes);
      if (direction === 'upload' || direction === 'download') {
        plan.conflicts = [];
        for (const action of plan.actions) action.direction = direction;
      }
      this.previewOpen = true;
      new Preview(this.app, this, plan, direction).open();
    } catch (e) { new Notice(e.message, 15000); }
    finally { status.hide(); this.busy = false; }
  }
  async perform(plan, direction) {
    if (this.busy) return;
    this.busy = true;
    const progress = new Notice('Backing up and copying files…', 0);
    try {
      await fs.mkdir(this.backupPath(), { recursive: true });
      const result = await executePlan(plan, this.backupPath());
      const label = direction === 'upload' ? 'Upload PC → iCloud' : direction === 'download' ? 'Download iCloud → PC' : 'Two-way Sync';
      this.settings.lastRun = `${new Date().toLocaleString('en-US')} — ${label}: ${result.count} file(s); skipped ${plan.conflicts.length} conflict(s). Backups: ${result.backupPath}`;
      await this.saveSettings();
      new Notice(`${label} completed: ${result.count} file(s) copied between folders; skipped ${plan.conflicts.length} conflict(s). Wait for iCloud for Windows to finish transferring files.`, 15000);
    } catch (e) { new Notice('Sync stopped: ' + e.message, 25000); }
    finally { progress.hide(); this.busy = false; }
  }
};
class BridgeSettings extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl('h2', { text: 'iCloud Vault Bridge' });
    containerEl.createEl('p', { text: 'Keep your working vault outside iCloud Drive. Select the iCloud vault folder created on your iPhone or iPad (the folder containing your .md files), not the entire iCloud Drive folder. Install and sign in to iCloud for Windows on your laptop to sync with your Apple devices.' });
    new Setting(containerEl).setName('iCloud Vault Folder').setDesc('Paste the full path or click Choose Folder. The plugin syncs your local vault with this folder.').addText(t => t.setPlaceholder('C:\\Users\\…\\iCloudDrive\\Obsidian\\Overall').setValue(this.plugin.settings.cloudPath).onChange(async value => { this.plugin.settings.cloudPath = value; await this.plugin.saveSettings(); })).addButton(b => b.setButtonText('Choose Folder').onClick(async () => {
      try { const selected = await pickFolder(); if (selected) { this.plugin.settings.cloudPath = selected; await this.plugin.saveSettings(); this.display(); } } catch (e) { new Notice('Could not open the folder picker. Paste the folder path into the field instead: ' + e.message); }
    }));
    new Setting(containerEl).setName('Auto Sync').setDesc('Automatically run two-way sync while Obsidian is open. Newer files overwrite older versions after backup, without a preview. Equal-timestamp conflicts are skipped. iCloud for Windows must be running.').addToggle(t => t.setValue(this.plugin.settings.autoSync).onChange(async enabled => {
      this.plugin.settings.autoSync = enabled;
      this.plugin.autoWarning = '';
      this.plugin.resetAutoSchedule();
      await this.plugin.saveSettings();
      this.display();
    }));
    new Setting(containerEl).setName('Auto Sync interval').setDesc('Checks pause while you type and resume after at least 10 seconds without editor changes. No sync runs while a manual preview or copy is active.').addDropdown(d => d.addOptions({ '30': '30 seconds', '60': '1 minute', '120': '2 minutes', '300': '5 minutes' }).setValue(String(this.plugin.settings.autoSyncSeconds)).onChange(async value => {
      this.plugin.settings.autoSyncSeconds = Number(value);
      this.plugin.resetAutoSchedule();
      await this.plugin.saveSettings();
    }));
    if (this.plugin.settings.autoSync) containerEl.createEl('p', { text: 'Auto Sync status: ' + this.plugin.autoStatus });
    containerEl.createEl('p', { text: 'Backups of overwritten files: ' + this.plugin.backupPath() });
    containerEl.createEl('p', { text: 'Syncs notes, Canvas files, and attachments. Excludes vault configuration folders, .git, and .trash. Existing duplicates are kept; files are not automatically merged.' });
    new Setting(containerEl).setName('Sync Panel').addButton(b => b.setButtonText('Open Sync Panel').onClick(() => new BridgePanel(this.app, this.plugin).open()));
    if (this.plugin.settings.lastRun) containerEl.createEl('p', { text: 'Last run: ' + this.plugin.settings.lastRun });
  }
}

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
  if (!(await fs.stat(a)).isDirectory() || !(await fs.stat(b)).isDirectory()) throw new Error('Hãy chọn thư mục, không chọn file.');
  if (inside(a, b) || inside(b, a)) throw new Error('Hai thư mục phải khác nhau và không được nằm bên trong nhau. Hãy làm việc ở vault ngoài iCloud.');
  return [a, b];
}
async function scan(root, excludes = DEFAULT_EXCLUDES) {
  const result = new Map();
  const excluded = new Set(excludes.map(x => x.replaceAll('\\', '/').toLowerCase()));
  async function walk(dir, prefix = '') {
    for (const item of await fs.readdir(dir, { withFileTypes: true })) {
      const rel = prefix ? prefix + '/' + item.name : item.name;
      if (excluded.has(rel.toLowerCase())) continue;
      if (item.name.endsWith('.icloud')) throw new Error('Có file iCloud chưa tải về: ' + rel + '. Hãy tải thư mục về máy đầy đủ rồi thử lại.');
      if (item.isSymbolicLink()) throw new Error('Không đồng bộ liên kết thư mục/file: ' + rel);
      const absolute = path.join(dir, item.name);
      if (item.isDirectory()) await walk(absolute, rel);
      else if (item.isFile()) {
        const before = await fs.stat(absolute);
        const hash = await digest(absolute);
        const after = await fs.stat(absolute);
        if (before.mtimeMs !== after.mtimeMs || before.size !== after.size) throw new Error('File đang được sửa: ' + rel + '. Hãy thử lại.');
        result.set(rel, { hash, size: after.size, mtimeMs: after.mtimeMs });
      }
      else throw new Error('Loại file không được hỗ trợ: ' + rel);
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
  if (!inside(root, file)) throw new Error('Đường dẫn file không hợp lệ.');
  // Check every existing component so a directory cannot be swapped for a junction.
  let part = root;
  for (const segment of rel.split('/')) {
    part = path.join(part, segment);
    try {
      if ((await fs.lstat(part)).isSymbolicLink()) throw new Error('Phát hiện liên kết: ' + rel);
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
    throw new Error('File đã thay đổi sau khi xem trước: ' + action.rel + '. Hãy xem trước lại.');
  }
  if (action.sourceMtime !== undefined) {
    const from = await fs.stat(path.join(plan.source, ...action.rel.split('/')));
    const to = action.targetMtime === null ? null : await fs.stat(path.join(plan.target, ...action.rel.split('/')));
    if (Math.abs(from.mtimeMs - action.sourceMtime) >= 1 || (to && Math.abs(to.mtimeMs - action.targetMtime) >= 1)) throw new Error('Thời gian sửa đã đổi: ' + action.rel + '. Hãy xem trước lại.');
  }
}
async function executePlan(plan, backupBase) {
  const [a, b] = await roots(plan.source, plan.target);
  const backupReal = await fs.realpath(backupBase);
  if (inside(a, backupReal) || inside(b, backupReal)) throw new Error('Thư mục sao lưu phải nằm ngoài cả hai thư mục đồng bộ.');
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
        if (await digest(backup) !== action.targetHash) throw new Error('File đích thay đổi trong khi sao lưu: ' + action.rel);
        report.backups.push(label);
        await log();
      }
      await fs.mkdir(path.dirname(dest), { recursive: true });
      const temp = path.join(path.dirname(dest), '.manual-bridge-' + crypto.randomUUID() + '.tmp');
      try {
        await fs.copyFile(src, temp);
        if (await digest(temp) !== action.sourceHash) throw new Error('File nguồn thay đổi khi đang chép: ' + action.rel);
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
    throw new Error(e.message + '\nĐã chép ' + report.completed.length + ' file. Báo cáo và sao lưu: ' + run);
  }
}
module.exports = { makePlan, makeSyncPlan, executePlan, scan };

return module.exports;
})();

function pickFolder() {
  return new Promise((resolve, reject) => {
    const script = 'Add-Type -AssemblyName System.Windows.Forms; $picker = New-Object System.Windows.Forms.FolderBrowserDialog; $picker.Description = "Chon thu muc vault trong iCloud Drive"; $picker.ShowNewFolderButton = $false; if ($picker.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; [Console]::Write($picker.SelectedPath) }; $picker.Dispose()';
    execFile('powershell.exe', ['-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-Command', script], { windowsHide: true, encoding: 'utf8' }, (err, stdout) => err ? reject(err) : resolve(stdout.trim()));
  });
}
class Preview extends Modal {
  constructor(app, plugin, plan, direction) { super(app); Object.assign(this, { plugin, plan, direction }); }
  onOpen() {
    const { contentEl } = this;
    contentEl.createEl('h2', { text: this.direction === 'upload' ? 'Tải lên — PC → iCloud' : this.direction === 'download' ? 'Tải xuống — iCloud → PC' : 'Sync hai chiều — lấy bản sửa mới nhất' });
    contentEl.createEl('p', { text: 'Nguồn: ' + this.plan.source });
    contentEl.createEl('p', { text: 'Đích: ' + this.plan.target });
    const replace = this.plan.actions.filter(x => x.kind === 'replace').length;
    contentEl.createEl('p', { text: `${this.plan.actions.length - replace} file mới · ${replace} file ghi đè · ${this.plan.unchanged} file giống nhau. ${this.plan.conflicts.length} file xung đột được bỏ qua.` });
    contentEl.createEl('p', { text: this.plan.mode !== 'sync' ? 'Chép một chiều theo hướng đã chọn. File khác nội dung ở đích sẽ bị ghi đè kể cả khi mới hơn nguồn; bản cũ được sao lưu. File chỉ có ở đích được giữ nguyên. Đợi iCloud tải đủ và đóng Obsidian trên thiết bị khác trước khi thực hiện.' : 'Cùng đường dẫn: lấy bản có thời gian sửa cuối mới hơn. File chỉ có một bên được chép sang bên kia. Khác nội dung nhưng trùng thời gian: bỏ qua, không ghi đè. Bản cũ được sao lưu; không tự xóa hay gộp file. Đợi iCloud tải đủ và đóng Obsidian trên thiết bị khác trước khi Sync.' });
    const list = contentEl.createEl('ul', { cls: 'micb-preview' });
    for (const action of this.plan.actions) list.createEl('li', { text: `${action.direction === 'upload' ? 'PC → iCloud' : 'iCloud → PC'} · ${action.kind === 'add' ? 'Thêm' : 'Ghi đè'}: ${action.rel}` });
    for (const rel of this.plan.conflicts) list.createEl('li', { text: 'Bỏ qua — khác nội dung, trùng thời gian: ' + rel });
    new Setting(contentEl).addButton(b => b.setButtonText('Hủy').onClick(() => this.close())).addButton(b => b.setButtonText(this.plan.actions.length ? 'Sao lưu và thực hiện' : 'Không có thay đổi').setCta().setDisabled(!this.plan.actions.length).onClick(async () => {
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
    this.contentEl.createEl('h2', { text: 'Đồng bộ thủ công' });
    this.contentEl.createEl('p', { text: 'Vault hiện tại: ' + this.plugin.vaultPath() });
    this.contentEl.createEl('p', { text: 'Thư mục iCloud: ' + (this.plugin.settings.cloudPath || 'Chưa chọn — mở phần Cài đặt bên dưới.') });
    this.contentEl.createEl('p', { text: 'Bấm Sync để cập nhật cả hai thư mục. Bản sửa cuối mới hơn được giữ. iCloud vẫn phụ trách tải lên và tải xuống qua mạng; plugin không xác nhận trạng thái máy chủ.' });
    new Setting(this.contentEl).addButton(b => b.setButtonText('Sync hai chiều').setCta().onClick(() => { this.close(); this.plugin.preview(); }));
    new Setting(this.contentEl).addButton(b => b.setButtonText('Tải lên (PC → iCloud)').onClick(() => { this.close(); this.plugin.preview('upload'); })).addButton(b => b.setButtonText('Tải xuống (iCloud → PC)').onClick(() => { this.close(); this.plugin.preview('download'); }));
    new Setting(this.contentEl).addButton(b => b.setButtonText('Cài đặt đường dẫn').onClick(() => { this.close(); this.app.setting.open(); this.app.setting.openTabById(this.plugin.manifest.id); }));
  }
  onClose() { this.contentEl.empty(); }
}
module.exports = class ManualBridge extends Plugin {
  async onload() {
    this.settings = Object.assign({ cloudPath: '', lastRun: '' }, await this.loadData());
    this.busy = false;
    this.previewOpen = false;
    this.addSettingTab(new BridgeSettings(this.app, this));
    this.addRibbonIcon('refresh-cw', 'Sync hai chiều với iCloud', () => new BridgePanel(this.app, this).open());
    this.addCommand({ id: 'open-panel', name: 'Mở bảng đồng bộ', callback: () => new BridgePanel(this.app, this).open() });
    this.addCommand({ id: 'upload', name: 'Tải lên (PC → iCloud)', callback: () => this.preview('upload') });
    this.addCommand({ id: 'download', name: 'Tải xuống (iCloud → PC)', callback: () => this.preview('download') });
    this.addCommand({ id: 'sync', name: 'Sync hai chiều (bản sửa mới nhất)', callback: () => this.preview() });
  }
  vaultPath() {
    if (typeof this.app.vault.adapter.getBasePath !== 'function') throw new Error('Chỉ hỗ trợ Obsidian desktop.');
    return this.app.vault.adapter.getBasePath();
  }
  backupPath() { return path.join(os.homedir(), 'Documents', 'Manual-iCloud-Bridge-Backups'); }
  async saveSettings() { await this.saveData(this.settings); }
  async preview(direction) {
    if (this.busy || this.previewOpen) return new Notice('Đang có một lần xem trước hoặc đồng bộ.');
    if (process.platform !== 'win32') return new Notice('Bản này dành cho Windows.');
    this.busy = true;
    const status = new Notice('Đang đọc và so sánh file…', 0);
    try {
      if (!this.settings.cloudPath.trim()) throw new Error('Hãy chọn thư mục iCloud trong cài đặt plugin trước.');
      // Flush the visible editor before hashing or receiving files.
      const view = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (view?.file && view.getMode() === 'source') {
        const data = view.getViewData();
        if (await this.app.vault.read(view.file) !== data) await this.app.vault.modify(view.file, data);
      }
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
    const progress = new Notice('Đang sao lưu và chép file…', 0);
    try {
      await fs.mkdir(this.backupPath(), { recursive: true });
      const result = await executePlan(plan, this.backupPath());
      const label = direction === 'upload' ? 'Tải lên PC → iCloud' : direction === 'download' ? 'Tải xuống iCloud → PC' : 'Sync hai chiều';
      this.settings.lastRun = `${new Date().toLocaleString('vi-VN')} — ${label}: ${result.count} file; bỏ qua ${plan.conflicts.length} xung đột. Sao lưu: ${result.backupPath}`;
      await this.saveSettings();
      new Notice(`Đã ${label}: ${result.count} file giữa hai thư mục; bỏ qua ${plan.conflicts.length} xung đột. Đợi ứng dụng iCloud truyền dữ liệu qua mạng.`, 15000);
    } catch (e) { new Notice('Dừng đồng bộ: ' + e.message, 25000); }
    finally { progress.hide(); this.busy = false; }
  }
};
class BridgeSettings extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl('h2', { text: 'Manual iCloud Bridge' });
    containerEl.createEl('p', { text: 'Mở vault làm việc ngoài iCloud. Chọn đúng thư mục vault iCloud đã tạo trên iPhone/iPad (thư mục chứa các file .md), không chọn toàn bộ iCloud Drive.' });
    new Setting(containerEl).setName('Thư mục vault trên iCloud').setDesc('Dán đường dẫn đầy đủ hoặc bấm Chọn thư mục. Plugin so sánh hai chiều với thư mục này.').addText(t => t.setPlaceholder('C:\\Users\\…\\iCloudDrive\\Obsidian\\Overall').setValue(this.plugin.settings.cloudPath).onChange(async value => { this.plugin.settings.cloudPath = value; await this.plugin.saveSettings(); })).addButton(b => b.setButtonText('Chọn thư mục').onClick(async () => {
      try { const selected = await pickFolder(); if (selected) { this.plugin.settings.cloudPath = selected; await this.plugin.saveSettings(); this.display(); } } catch (e) { new Notice('Không mở được hộp chọn. Hãy dán đường dẫn vào ô: ' + e.message); }
    }));
    containerEl.createEl('p', { text: 'Sao lưu file bị ghi đè: ' + this.plugin.backupPath() });
    containerEl.createEl('p', { text: 'Đồng bộ ghi chú, Canvas và tệp đính kèm. Bỏ qua cấu hình .obsidian, .git, .trash. Các bản trùng có sẵn được giữ nguyên; plugin không tự gộp.' });
    new Setting(containerEl).setName('Mở bảng thao tác').addButton(b => b.setButtonText('Mở bảng đồng bộ').onClick(() => new BridgePanel(this.app, this.plugin).open()));
    if (this.plugin.settings.lastRun) containerEl.createEl('p', { text: 'Lần gần nhất: ' + this.plugin.settings.lastRun });
  }
}

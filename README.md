# Manual iCloud Bridge

An Obsidian plugin for manually syncing a local Windows vault with a vault in iCloud Drive, so you can move your notes between your laptop, iPhone, and iPad.

**Version:** 1.2.0 · **Platform:** Windows desktop · **Obsidian:** 1.5.0 or later

## Requirements

- **Install and sign in to iCloud for Windows on your laptop, and enable iCloud Drive.** The plugin relies on the iCloud app to transfer files between your laptop and Apple devices.
- Use the same Apple Account for iCloud Drive on your laptop, iPhone, and iPad.
- On your iPhone or iPad, create or open an Obsidian vault stored in iCloud Drive.
- Keep your working Windows vault **outside iCloud Drive**. The plugin copies files between this local vault and the separate iCloud vault folder.
- In File Explorer, make the iCloud vault folder available offline using **Always keep on this device**, and wait for its files to finish downloading.

The plugin runs on Windows only. You do not need to install it on your iPhone or iPad.

## Features

| Action | What it does |
| --- | --- |
| **Sync hai chiều** — Two-way sync | Compares both folders and copies the version with the newer modification time. Files present on only one side are copied to the other. |
| **Tải lên (PC → iCloud)** — Upload | Copies files from your local vault to the iCloud vault folder. |
| **Tải xuống (iCloud → PC)** — Download | Copies files from the iCloud vault folder to your local vault. |

- Shows a preview before copying files.
- Backs up existing destination files before overwriting them.
- Supports notes, Canvas files, images, PDFs, and other attachments.
- Skips identical files and preserves modification times when copying.
- Excludes `.obsidian`, custom vault configuration folders, `.git`, and `.trash`.
- Offers commands through Obsidian's Command Palette.

> **One-way actions:** Upload and Download use the selected source as the winner, even if the destination file is newer. Review the preview before confirming.

The current plugin interface uses Vietnamese labels; the table above provides their English meanings.

## Install in Obsidian

1. Download the plugin files or extract the release ZIP.
2. Close Obsidian.
3. Inside your **local Windows vault**, create this folder:

   ```text
   <your-local-vault>/.obsidian/plugins/manual-icloud-bridge/
   ```

4. Copy these three files into it:

   ```text
   manual-icloud-bridge/
   ├── main.js
   ├── manifest.json
   └── styles.css
   ```

   Place the files directly inside `manual-icloud-bridge`; do not nest another folder with the same name inside it. No build step is required.

5. Open Obsidian and go to **Settings → Community plugins**. Enable community plugins if needed, then enable **Manual iCloud Bridge**.
6. Open the plugin settings and choose the matching **vault folder inside iCloud Drive**. Select the folder containing your notes, not the entire iCloud Drive directory.

Typical layout:

```text
Local working vault:  D:\Notes\MyVault
Separate iCloud copy: <iCloud Drive folder>\Obsidian\MyVault
```

Use the actual iCloud Drive location shown on your laptop.

## How to use

1. Close Obsidian on your iPhone or iPad and wait for iCloud for Windows to finish downloading changes.
2. In desktop Obsidian, click the plugin's sync ribbon icon, or press **Ctrl+P** and search for **Manual iCloud Bridge**.
3. Open the sync panel and choose **Sync hai chiều**, **Tải lên**, or **Tải xuống**. You can also run each action directly from the Command Palette.
4. Review the file list and copy direction. Click **Sao lưu và thực hiện** (Back up and execute) to proceed.
5. Wait for iCloud for Windows to finish uploading before opening the vault on your iPhone or iPad.

Try a single test note first. Avoid editing the vault on multiple devices at the same time.

## Sync behavior and limitations

- **Two-way sync uses file modification times**, not server history. Incorrect device clocks or changed file metadata can affect which version wins.
- If two files have different content but equal modification times (less than 1 ms apart), two-way sync skips them and reports a conflict.
- Files are not deleted. A file deleted on one side can be copied back from the other during two-way sync. One-way actions keep files that exist only at the destination.
- Renaming a file is treated as adding a new path; the old path is not automatically removed.
- The plugin does not merge note contents or combine existing numbered duplicates.
- If files change after the preview, the plugin checks for changes before copying and stops when it detects a mismatch. If a run fails partway through, files already copied remain in place.
- **The plugin copies files between two folders on your laptop.** iCloud for Windows handles the network transfer. A successful plugin run does not confirm that Apple devices have received the files.
- Use one sync method per vault to avoid competing changes.

## Backups

Overwritten files and a `report.json` log are saved in a separate folder for each run under:

```text
%USERPROFILE%\Documents\Manual-iCloud-Bridge-Backups
```

For two-way sync, previous versions are stored under `original/upload/` or `original/download/`. For one-way actions, they are stored directly under `original/`, preserving their relative paths.

To restore a file, close Obsidian, keep a copy of the current version, and copy the backup to the appropriate vault path. Backups are not automatically cleaned up.

## Update an existing installation

1. Disable the plugin or close Obsidian.
2. Replace `main.js`, `manifest.json`, and `styles.css` in the existing plugin folder.
3. **Keep `data.json`** to preserve your configured path and settings.
4. Restart Obsidian and enable the plugin if needed.

## Files

- `main.js` — Complete runnable plugin, including the sync engine.
- `manifest.json` — Plugin metadata.
- `styles.css` — Preview styling.
- `sync-engine.js` — Sync engine source for reference; already bundled in `main.js`.
- `HUONG-DAN.txt` — Vietnamese usage guide.

Place this `README.md` at the root of your GitHub repository to display it below the repository's file list.

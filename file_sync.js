#!/usr/bin/env node
/**
 * Standalone FTP/SFTP File Sync Tool
 * Watches local directories and syncs changes to remote server
 */

const fs = require('fs');
const path = require('path');
const { parseArgs } = require('util');

// ─── Config ────────────────────────────────────────────────────────────────────

class Config {
  static load(configPath) {
    try {
      const raw = fs.readFileSync(configPath, 'utf-8');
      return JSON.parse(raw);
    } catch (err) {
      if (err.code === 'ENOENT') {
        console.log(`Configuration file not found: ${configPath}`);
        Config.createExample(configPath);
        process.exit(1);
      }
      if (err instanceof SyntaxError) {
        console.log(`Invalid JSON in configuration file: ${err.message}`);
        process.exit(1);
      }
      throw err;
    }
  }

  static createExample(configPath) {
    const example = {
      protocol: 'sftp',
      host: 'example.com',
      port: 22,
      username: 'your_username',
      password: 'your_password',
      key_file: '',
      local_path: '/path/to/local/project',
      remote_path: '/path/to/remote/project',
      ignore_patterns: [
        '.git',
        'node_modules',
        '__pycache__',
        '*.pyc',
        '.DS_Store',
        '.vscode',
        '.idea',
      ],
      auto_create_dirs: true,
      passive_mode: true,
      auto_upload: true,
      auto_delete: true,
      sync_on_start: false,
    };

    try {
      fs.writeFileSync(configPath, JSON.stringify(example, null, 2) + '\n');
      console.log(`Created example configuration at: ${configPath}`);
      console.log('Please edit this file with your settings and run again.');
    } catch (e) {
      console.log(`Could not create example config: ${e.message}`);
    }
  }
}

// ─── Logger ────────────────────────────────────────────────────────────────────

function log(level, msg) {
  const ts = new Date().toTimeString().slice(0, 8);
  const tag = level.toUpperCase().padEnd(7);
  console.log(`${ts} - ${tag} - ${msg}`);
}

// ─── SFTPUploader ──────────────────────────────────────────────────────────────

class SFTPUploader {
  constructor(config) {
    this.config = config;
    this.client = null;
  }

  async connect() {
    const SftpClient = require('ssh2-sftp-client');
    this.client = new SftpClient();

    const opts = {
      host: this.config.host,
      port: this.config.port || 22,
      username: this.config.username,
    };

    if (this.config.key_file) {
      opts.privateKey = fs.readFileSync(this.config.key_file);
    } else {
      opts.password = this.config.password;
    }

    await this.client.connect(opts);
    log('info', `Connected to SFTP server: ${this.config.host}`);
  }

  async _reconnectIfNeeded() {
    try {
      await this.client.stat('.');
    } catch {
      log('info', 'SFTP connection lost, reconnecting...');
      await this.close();
      await this.connect();
    }
  }

  async upload(localPath, remotePath) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (attempt > 0) await this._reconnectIfNeeded();
        if (this.config.auto_create_dirs !== false) {
          await this._ensureRemoteDir(path.posix.dirname(remotePath));
        }
        await this.client.put(localPath, remotePath);
        return true;
      } catch (err) {
        if (attempt === 0) {
          log('warning', `Upload failed, retrying after reconnect: ${err.message}`);
        } else {
          log('error', `Upload failed for ${localPath}: ${err.message}`);
        }
      }
    }
    return false;
  }

  async delete(remotePath) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (attempt > 0) await this._reconnectIfNeeded();
        await this.client.delete(remotePath);
        return true;
      } catch (err) {
        if (err.code === 2 || /no such file/i.test(err.message)) return true; // already gone
        if (attempt === 0) {
          log('warning', `Delete failed, retrying after reconnect: ${err.message}`);
        } else {
          log('error', `Delete failed for ${remotePath}: ${err.message}`);
        }
      }
    }
    return false;
  }

  async _ensureRemoteDir(remoteDir) {
    if (!remoteDir || remoteDir === '/') return;
    try {
      await this.client.mkdir(remoteDir, true); // recursive
    } catch (err) {
      log('warning', `Could not create directory ${remoteDir}: ${err.message}`);
    }
  }

  async getRemoteSize(remotePath) {
    try {
      const stat = await this.client.stat(remotePath);
      return stat.size;
    } catch {
      return null;
    }
  }

  async download(remotePath, localPath) {
    try {
      const localDir = path.dirname(localPath);
      if (localDir) fs.mkdirSync(localDir, { recursive: true });
      await this.client.get(remotePath, localPath);
      return true;
    } catch (err) {
      log('error', `Download failed for ${remotePath}: ${err.message}`);
      return false;
    }
  }

  async walkRemote(remotePath) {
    const results = [];
    try {
      const list = await this.client.list(remotePath);
      for (const entry of list) {
        if (entry.name === '.' || entry.name === '..') continue;
        const fullPath = remotePath.replace(/\/+$/, '') + '/' + entry.name;
        if (entry.type === 'd') {
          const sub = await this.walkRemote(fullPath);
          results.push(...sub);
        } else {
          results.push(fullPath);
        }
      }
    } catch (err) {
      log('error', `Failed to list remote directory ${remotePath}: ${err.message}`);
    }
    return results;
  }

  async close() {
    if (this.client) {
      try { await this.client.end(); } catch { /* ignore */ }
    }
    log('info', 'SFTP connection closed');
  }
}

// ─── FTPUploader ───────────────────────────────────────────────────────────────

class FTPUploader {
  constructor(config) {
    this.config = config;
    this.client = null;
  }

  async connect() {
    const ftp = require('basic-ftp');
    this.client = new ftp.Client();

    const secure = this.config.protocol === 'ftps';
    await this.client.access({
      host: this.config.host,
      port: this.config.port || 21,
      user: this.config.username,
      password: this.config.password,
      secure,
    });

    if (this.config.passive_mode !== false) {
      this.client.ftp.socket; // basic-ftp defaults to passive
    }

    log('info', `Connected to FTP server: ${this.config.host}`);
  }

  async _reconnectIfNeeded() {
    try {
      await this.client.pwd();
    } catch {
      log('info', 'FTP connection lost, reconnecting...');
      await this.close();
      await this.connect();
    }
  }

  async upload(localPath, remotePath) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (attempt > 0) await this._reconnectIfNeeded();
        if (this.config.auto_create_dirs !== false) {
          await this._ensureRemoteDir(path.posix.dirname(remotePath));
        }
        await this.client.uploadFrom(localPath, remotePath);
        return true;
      } catch (err) {
        if (attempt === 0) {
          log('warning', `Upload failed, retrying after reconnect: ${err.message}`);
        } else {
          log('error', `Upload failed for ${localPath}: ${err.message}`);
        }
      }
    }
    return false;
  }

  async delete(remotePath) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (attempt > 0) await this._reconnectIfNeeded();
        await this.client.remove(remotePath);
        return true;
      } catch (err) {
        if (attempt === 0) {
          log('warning', `Delete failed, retrying after reconnect: ${err.message}`);
        } else {
          log('error', `Delete failed for ${remotePath}: ${err.message}`);
        }
      }
    }
    return false;
  }

  async _ensureRemoteDir(remoteDir) {
    if (!remoteDir || remoteDir === '/') return;
    try {
      await this.client.ensureDir(remoteDir);
      // ensureDir changes cwd, go back to root
      await this.client.cd('/');
    } catch (err) {
      log('warning', `Could not create directory ${remoteDir}: ${err.message}`);
    }
  }

  async getRemoteSize(remotePath) {
    try {
      return await this.client.size(remotePath);
    } catch {
      return null;
    }
  }

  async download(remotePath, localPath) {
    try {
      const localDir = path.dirname(localPath);
      if (localDir) fs.mkdirSync(localDir, { recursive: true });
      await this.client.downloadTo(localPath, remotePath);
      return true;
    } catch (err) {
      log('error', `Download failed for ${remotePath}: ${err.message}`);
      return false;
    }
  }

  async walkRemote(remotePath) {
    const results = [];
    try {
      const list = await this.client.list(remotePath);
      for (const entry of list) {
        if (entry.name === '.' || entry.name === '..') continue;
        const fullPath = remotePath.replace(/\/+$/, '') + '/' + entry.name;
        if (entry.isDirectory) {
          const sub = await this.walkRemote(fullPath);
          results.push(...sub);
        } else {
          results.push(fullPath);
        }
      }
    } catch (err) {
      log('error', `Failed to list remote directory ${remotePath}: ${err.message}`);
    }
    return results;
  }

  async close() {
    if (this.client) {
      try { this.client.close(); } catch { /* ignore */ }
    }
    log('info', 'FTP connection closed');
  }
}

// ─── FileSyncHandler ───────────────────────────────────────────────────────────

class FileSyncHandler {
  constructor(uploader, config) {
    this.uploader = uploader;
    this.config = config;
    this.localPath = path.resolve(config.local_path);
    this.remotePath = config.remote_path;
    this.ignorePatterns = config.ignore_patterns || [];
    this.pendingUploads = new Map(); // localPath -> timestamp
    this.uploadDelay = 500; // ms
    this._downloadedPaths = new Map(); // localPath -> timestamp
    this._processing = false;
  }

  shouldIgnore(filePath) {
    const relPath = path.relative(this.localPath, filePath);
    const parts = relPath.split(path.sep);

    for (const pattern of this.ignorePatterns) {
      if (pattern.startsWith('*')) {
        if (relPath.endsWith(pattern.slice(1))) return true;
      } else {
        if (parts.includes(pattern)) return true;
      }
    }
    return false;
  }

  markAsDownloaded(localFilePath) {
    const resolved = path.resolve(localFilePath);
    this._downloadedPaths.set(resolved, Date.now());
  }

  _isRecentlyDownloaded(localFilePath) {
    const resolved = path.resolve(localFilePath);
    const ts = this._downloadedPaths.get(resolved);
    if (ts != null) {
      if (Date.now() - ts < 10000) return true;
      this._downloadedPaths.delete(resolved);
    }
    return false;
  }

  getRemotePath(localFilePath) {
    const relPath = path.relative(this.localPath, localFilePath);
    return (this.remotePath + '/' + relPath.split(path.sep).join('/')).replace(/\/+/g, '/');
  }

  scheduleUpload(filePath) {
    if (this.config.auto_upload === false) return;
    if (this.shouldIgnore(filePath)) return;
    if (this._isRecentlyDownloaded(filePath)) {
      log('debug', `Skipping re-upload of downloaded file: ${path.basename(filePath)}`);
      return;
    }
    this.pendingUploads.set(filePath, Date.now());
  }

  scheduleDelete(filePath) {
    if (this.config.auto_delete === false) return;
    if (this.shouldIgnore(filePath)) return;

    const remotePath = this.getRemotePath(filePath);
    log('info', `Deleting: ${filePath} -> ${remotePath}`);
    this.uploader.delete(remotePath).catch((err) => {
      log('error', `Delete error: ${err.message}`);
    });
  }

  async processPendingUploads() {
    if (this._processing) return;
    this._processing = true;

    try {
      const now = Date.now();
      const toUpload = [];

      for (const [filePath, ts] of this.pendingUploads) {
        if (now - ts >= this.uploadDelay) {
          toUpload.push(filePath);
        }
      }

      for (const filePath of toUpload) {
        this.pendingUploads.delete(filePath);
      }

      for (const filePath of toUpload) {
        if (!fs.existsSync(filePath)) continue;
        const remotePath = this.getRemotePath(filePath);
        log('info', `Uploading: ${filePath} -> ${remotePath}`);
        const ok = await this.uploader.upload(filePath, remotePath);
        if (ok) {
          log('info', `\u2713 Uploaded: ${path.basename(filePath)}`);
        } else {
          log('error', `\u2717 Failed: ${path.basename(filePath)}`);
        }
      }
    } finally {
      this._processing = false;
    }
  }

  startWatching() {
    const chokidar = require('chokidar');

    const watcher = chokidar.watch(this.localPath, {
      ignored: (filePath) => this.shouldIgnore(filePath),
      persistent: true,
      ignoreInitial: true,
      awaitWriteFinish: false,
    });

    watcher
      .on('add', (filePath) => this.scheduleUpload(filePath))
      .on('change', (filePath) => this.scheduleUpload(filePath))
      .on('unlink', (filePath) => this.scheduleDelete(filePath));

    this._watcher = watcher;
    return watcher;
  }

  async stopWatching() {
    if (this._watcher) {
      await this._watcher.close();
    }
  }
}

// ─── FileSyncTool ──────────────────────────────────────────────────────────────

class FileSyncTool {
  constructor(configPath) {
    this.config = Config.load(configPath);
    this.uploader = this._createUploader();
    this.handler = null;
    this._interval = null;
  }

  _createUploader() {
    const protocol = (this.config.protocol || 'sftp').toLowerCase();
    if (protocol === 'sftp') return new SFTPUploader(this.config);
    if (protocol === 'ftp' || protocol === 'ftps') return new FTPUploader(this.config);
    throw new Error(`Unsupported protocol: ${protocol}`);
  }

  async syncAllFiles() {
    log('info', 'Checking for changed files...');
    const localBase = this.config.local_path;
    let synced = 0;
    let skipped = 0;

    const walkLocal = (dir) => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      const files = [];
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (this.handler.shouldIgnore(full)) continue;
        if (entry.isDirectory()) {
          files.push(...walkLocal(full));
        } else {
          files.push(full);
        }
      }
      return files;
    };

    const files = walkLocal(localBase);
    for (const filePath of files) {
      const remotePath = this.handler.getRemotePath(filePath);
      const localSize = fs.statSync(filePath).size;
      const remoteSize = await this.uploader.getRemoteSize(remotePath);

      if (remoteSize != null && remoteSize === localSize) {
        skipped++;
        continue;
      }

      log('info', `Uploading: ${filePath} -> ${remotePath}`);
      if (await this.uploader.upload(filePath, remotePath)) synced++;
    }

    log('info', `Sync complete (${synced} uploaded, ${skipped} unchanged)`);
  }

  async downloadAllFiles() {
    log('info', 'Downloading all files from remote...');
    const remoteBase = this.config.remote_path;
    const localBase = this.config.local_path;
    let count = 0;

    const remoteFiles = await this.uploader.walkRemote(remoteBase);
    for (const remoteFile of remoteFiles) {
      const relPath = remoteFile.slice(remoteBase.length).replace(/^\/+/, '');
      const localFile = path.join(localBase, relPath);

      if (this.handler.shouldIgnore(localFile)) continue;

      log('info', `Downloading: ${remoteFile} -> ${localFile}`);
      const ok = await this.uploader.download(remoteFile, localFile);
      if (ok) {
        this.handler.markAsDownloaded(localFile);
        log('info', `  Downloaded: ${relPath}`);
        count++;
      } else {
        log('error', `  Failed: ${relPath}`);
      }
    }

    log('info', `Download complete (${count} files)`);
  }

  async start() {
    try {
      await this.uploader.connect();
      this.handler = new FileSyncHandler(this.uploader, this.config);

      if (this.config.sync_on_start) {
        await this.syncAllFiles();
      }

      this.handler.startWatching();

      // Periodic flush of pending uploads
      this._interval = setInterval(() => {
        this.handler.processPendingUploads();
      }, 100);

      const watchPath = this.config.local_path;
      log('info', `Watching: ${watchPath}`);
      log('info', `Remote: ${this.config.protocol}://${this.config.host}${this.config.remote_path}`);
      log('info', `Auto-upload: ${this.config.auto_upload !== false ? 'enabled' : 'disabled'}`);
      log('info', 'Press Ctrl+C to stop');

      // Graceful shutdown
      const shutdown = async () => {
        log('info', 'Stopping...');
        clearInterval(this._interval);
        await this.handler.stopWatching();
        await this.uploader.close();
        process.exit(0);
      };

      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);

    } catch (err) {
      log('error', `Error: ${err.message}`);
      await this.uploader.close();
      process.exit(1);
    }
  }
}

// ─── CLI ───────────────────────────────────────────────────────────────────────

async function main() {
  const { values } = parseArgs({
    options: {
      config: { type: 'string', short: 'c', default: 'config.json' },
      'create-config': { type: 'boolean', default: false },
      'test-connection': { type: 'boolean', default: false },
      download: { type: 'boolean', default: false },
    },
    strict: true,
  });

  const configPath = values.config;

  if (values['create-config']) {
    Config.createExample(configPath);
    return;
  }

  if (values['test-connection']) {
    const config = Config.load(configPath);
    const protocol = (config.protocol || 'sftp').toLowerCase();
    const host = config.host || '?';
    const port = config.port || (protocol === 'sftp' ? 22 : 21);
    console.log(`Testing ${protocol.toUpperCase()} connection to ${host}:${port}...`);
    let uploader;
    try {
      if (protocol === 'sftp') {
        uploader = new SFTPUploader(config);
      } else if (protocol === 'ftp' || protocol === 'ftps') {
        uploader = new FTPUploader(config);
      } else {
        console.log(`Unsupported protocol: ${protocol}`);
        process.exit(1);
      }
      await uploader.connect();
      await uploader.close();
      console.log('Connection successful!');
    } catch (err) {
      console.log(`Connection failed: ${err.message}`);
      process.exit(1);
    }
    return;
  }

  if (values.download) {
    try {
      const tool = new FileSyncTool(configPath);
      await tool.uploader.connect();
      tool.handler = new FileSyncHandler(tool.uploader, tool.config);
      await tool.downloadAllFiles();
      await tool.uploader.close();
    } catch (err) {
      console.log(`Download failed: ${err.message}`);
      process.exit(1);
    }
    return;
  }

  try {
    const tool = new FileSyncTool(configPath);
    await tool.start();
  } catch (err) {
    console.log(`Fatal error: ${err.message}`);
    process.exit(1);
  }
}

main();

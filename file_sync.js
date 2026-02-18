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
    const configDir = path.dirname(path.resolve(configPath));
    const configDirName = path.relative(process.cwd(), configDir) || path.basename(configDir);

    const example = {
      protocol: 'sftp',
      host: 'example.com',
      port: 22,
      username: 'your_username',
      password: 'your_password',
      key_file: '',
      local_path: process.cwd(),
      remote_path: '/path/to/remote/project',
      ignore_patterns: [
        '.git',
        'node_modules',
        '__pycache__',
        '*.pyc',
        '.DS_Store',
        '.vscode',
        '.idea',
        '.sync-manifest.json',
        configDirName,
      ],
      auto_create_dirs: true,
      passive_mode: true,
      auto_upload: true,
      auto_delete: true,
      sync_on_start: false,
    };

    try {
      fs.mkdirSync(configDir, { recursive: true });
      fs.writeFileSync(configPath, JSON.stringify(example, null, 2) + '\n');
      console.log(`Created example configuration at: ${configPath}`);
      console.log('Please edit this file with your settings and run again.');
    } catch (e) {
      console.log(`Could not create example config: ${e.message}`);
    }
  }
}

// ─── SyncManifest ─────────────────────────────────────────────────────────────

class SyncManifest {
  constructor(manifestPath) {
    this.path = manifestPath;
    this.entries = {}; // { "rel/path": { localMtime, localSize, remoteMtime, remoteSize } }
    this._load();
  }

  _load() {
    try {
      const raw = fs.readFileSync(this.path, 'utf-8');
      this.entries = JSON.parse(raw);
    } catch {
      this.entries = {};
    }
  }

  save() {
    fs.writeFileSync(this.path, JSON.stringify(this.entries, null, 2) + '\n');
  }

  get(relPath) {
    return this.entries[relPath] || null;
  }

  set(relPath, localMtime, localSize, remoteMtime, remoteSize) {
    this.entries[relPath] = { localMtime, localSize, remoteMtime, remoteSize };
  }

  remove(relPath) {
    delete this.entries[relPath];
  }

  allPaths() {
    return Object.keys(this.entries);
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

  async getRemoteStat(remotePath) {
    try {
      const stat = await this.client.stat(remotePath);
      return { size: stat.size, mtime: stat.modifyTime };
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
        if (entry.name === '.' || entry.name === '..' || entry.name === '.sync-manifest.json') continue;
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

  async walkRemoteStats(remotePath) {
    const results = [];
    try {
      const list = await this.client.list(remotePath);
      for (const entry of list) {
        if (entry.name === '.' || entry.name === '..' || entry.name === '.sync-manifest.json') continue;
        const fullPath = remotePath.replace(/\/+$/, '') + '/' + entry.name;
        if (entry.type === 'd') {
          const sub = await this.walkRemoteStats(fullPath);
          results.push(...sub);
        } else {
          results.push({ path: fullPath, size: entry.size, mtime: entry.modifyTime });
        }
      }
    } catch (err) {
      log('error', `Failed to list remote directory ${remotePath}: ${err.message}`);
    }
    return results;
  }

  async rmdir(remotePath) {
    try {
      await this.client.rmdir(remotePath);
      return true;
    } catch (err) {
      if (err.code === 2 || /no such file/i.test(err.message)) return true;
      log('warning', `Could not remove directory ${remotePath}: ${err.message}`);
      return false;
    }
  }

  startKeepalive(intervalMs = 30000) {
    this._keepaliveTimer = setInterval(async () => {
      try {
        await this.client.stat('.');
      } catch {
        log('warning', 'Keepalive failed, will reconnect on next operation');
      }
    }, intervalMs);
  }

  stopKeepalive() {
    if (this._keepaliveTimer) {
      clearInterval(this._keepaliveTimer);
      this._keepaliveTimer = null;
    }
  }

  async close() {
    this.stopKeepalive();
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

  async getRemoteStat(remotePath) {
    try {
      const dir = remotePath.replace(/\/[^/]*$/, '') || '/';
      const name = remotePath.split('/').pop();
      const list = await this.client.list(dir);
      const entry = list.find((e) => e.name === name);
      if (!entry) return null;
      const mtime = entry.modifiedAt ? Math.floor(entry.modifiedAt.getTime() / 1000) : 0;
      return { size: entry.size, mtime };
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
        if (entry.name === '.' || entry.name === '..' || entry.name === '.sync-manifest.json') continue;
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

  async walkRemoteStats(remotePath) {
    const results = [];
    try {
      const list = await this.client.list(remotePath);
      for (const entry of list) {
        if (entry.name === '.' || entry.name === '..' || entry.name === '.sync-manifest.json') continue;
        const fullPath = remotePath.replace(/\/+$/, '') + '/' + entry.name;
        if (entry.isDirectory) {
          const sub = await this.walkRemoteStats(fullPath);
          results.push(...sub);
        } else {
          const mtime = entry.modifiedAt ? Math.floor(entry.modifiedAt.getTime() / 1000) : 0;
          results.push({ path: fullPath, size: entry.size, mtime });
        }
      }
    } catch (err) {
      log('error', `Failed to list remote directory ${remotePath}: ${err.message}`);
    }
    return results;
  }

  async rmdir(remotePath) {
    try {
      await this.client.removeDir(remotePath);
      return true;
    } catch (err) {
      log('warning', `Could not remove directory ${remotePath}: ${err.message}`);
      return false;
    }
  }

  startKeepalive(intervalMs = 30000) {
    this._keepaliveTimer = setInterval(async () => {
      try {
        await this.client.pwd();
      } catch {
        log('warning', 'Keepalive failed, will reconnect on next operation');
      }
    }, intervalMs);
  }

  stopKeepalive() {
    if (this._keepaliveTimer) {
      clearInterval(this._keepaliveTimer);
      this._keepaliveTimer = null;
    }
  }

  async close() {
    this.stopKeepalive();
    if (this.client) {
      try { this.client.close(); } catch { /* ignore */ }
    }
    log('info', 'FTP connection closed');
  }
}

// ─── FileSyncHandler ───────────────────────────────────────────────────────────

class FileSyncHandler {
  constructor(uploader, config, manifest) {
    this.uploader = uploader;
    this.config = config;
    this.manifest = manifest || null;
    this.localPath = path.resolve(config.local_path);
    this.remotePath = config.remote_path;
    this.ignorePatterns = config.ignore_patterns || [];
    this.pendingUploads = new Map(); // localPath -> timestamp
    this.uploadDelay = 500; // ms
    this._downloadedPaths = new Map(); // localPath -> timestamp
    this._processing = false;
    this._queue = []; // { type: 'upload'|'delete'|'rmdir', filePath, remotePath }
    this._queueRunning = false;
    this._shuttingDown = false;
    this._retryDelays = [1000, 3000, 10000]; // exponential backoff
  }

  shouldIgnore(filePath) {
    const relPath = path.relative(this.localPath, filePath);
    const parts = relPath.split(path.sep);

    // Always ignore the sync manifest file
    if (parts.includes('.sync-manifest.json')) return true;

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
    this._enqueue({ type: 'delete', filePath, remotePath });
  }

  scheduleRmdir(dirPath) {
    if (this.config.auto_delete === false) return;
    if (this.shouldIgnore(dirPath)) return;

    const remotePath = this.getRemotePath(dirPath);
    this._enqueue({ type: 'rmdir', filePath: dirPath, remotePath });
  }

  _enqueue(job) {
    // Deduplicate: remove older job for same filePath+type
    this._queue = this._queue.filter(
      (j) => !(j.filePath === job.filePath && j.type === job.type)
    );
    this._queue.push(job);
    this._drainQueue();
  }

  async _drainQueue() {
    if (this._queueRunning) return;
    this._queueRunning = true;

    try {
      while (this._queue.length > 0) {
        const job = this._queue.shift();
        await this._executeJob(job);
      }
    } finally {
      this._queueRunning = false;
    }
  }

  async _executeJob(job) {
    const maxAttempts = this._retryDelays.length + 1;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        if (attempt > 0) {
          const delay = this._retryDelays[attempt - 1];
          log('info', `Retry ${attempt}/${maxAttempts - 1} after ${delay}ms...`);
          await new Promise((r) => setTimeout(r, delay));
          await this.uploader._reconnectIfNeeded();
        }

        if (job.type === 'upload') {
          if (!fs.existsSync(job.filePath)) return;
          log('info', `Uploading: ${job.filePath} -> ${job.remotePath}`);
          if (this.config.auto_create_dirs !== false) {
            await this.uploader._ensureRemoteDir(path.posix.dirname(job.remotePath));
          }
          await this.uploader.upload(job.filePath, job.remotePath);
          log('info', `\u2713 Uploaded: ${path.basename(job.filePath)}`);
          // Update manifest
          if (this.manifest) {
            const rel = path.relative(this.localPath, job.filePath).split(path.sep).join('/');
            const localStat = fs.statSync(job.filePath);
            const rStat = await this.uploader.getRemoteStat(job.remotePath);
            this.manifest.set(rel,
              Math.floor(localStat.mtimeMs / 1000), localStat.size,
              rStat ? rStat.mtime : Math.floor(localStat.mtimeMs / 1000),
              rStat ? rStat.size : localStat.size);
            this.manifest.save();
          }
          return;
        }

        if (job.type === 'delete') {
          log('info', `Deleting: ${job.filePath} -> ${job.remotePath}`);
          await this.uploader.delete(job.remotePath);
          log('info', `\u2713 Deleted: ${path.basename(job.filePath)}`);
          // Update manifest
          if (this.manifest) {
            const rel = path.relative(this.localPath, job.filePath).split(path.sep).join('/');
            this.manifest.remove(rel);
            this.manifest.save();
          }
          return;
        }

        if (job.type === 'rmdir') {
          log('info', `Removing dir: ${job.remotePath}`);
          await this.uploader.rmdir(job.remotePath);
          log('info', `\u2713 Removed dir: ${path.basename(job.filePath)}`);
          return;
        }
      } catch (err) {
        if (attempt < maxAttempts - 1) {
          log('warning', `${job.type} failed (attempt ${attempt + 1}): ${err.message}`);
        } else {
          log('error', `\u2717 ${job.type} failed for ${job.filePath}: ${err.message}`);
        }
      }
    }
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
        const remotePath = this.getRemotePath(filePath);
        this._enqueue({ type: 'upload', filePath, remotePath });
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
      awaitWriteFinish: { stabilityThreshold: 300, pollInterval: 100 },
    });

    watcher
      .on('add', (filePath) => this.scheduleUpload(filePath))
      .on('change', (filePath) => this.scheduleUpload(filePath))
      .on('unlink', (filePath) => this.scheduleDelete(filePath))
      .on('unlinkDir', (dirPath) => this.scheduleRmdir(dirPath));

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

function conflictName(filePath) {
  const ts = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '');
  const ext = path.extname(filePath);
  const base = filePath.slice(0, filePath.length - ext.length);
  return `${base}.conflict-${ts}${ext}`;
}

class FileSyncTool {
  constructor(configPath) {
    this.configPath = configPath;
    this.config = Config.load(configPath);
    this.uploader = this._createUploader();
    this.handler = null;
    this._interval = null;

    const manifestPath = this.config.manifest_path ||
      path.join(path.dirname(path.resolve(configPath)), '.sync-manifest.json');
    this.manifest = new SyncManifest(manifestPath);
  }

  _createUploader() {
    const protocol = (this.config.protocol || 'sftp').toLowerCase();
    if (protocol === 'sftp') return new SFTPUploader(this.config);
    if (protocol === 'ftp' || protocol === 'ftps') return new FTPUploader(this.config);
    throw new Error(`Unsupported protocol: ${protocol}`);
  }

  _walkLocal(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (this.handler.shouldIgnore(full)) continue;
      if (entry.isDirectory()) {
        files.push(...this._walkLocal(full));
      } else {
        files.push(full);
      }
    }
    return files;
  }

  _relPath(localFilePath) {
    return path.relative(this.config.local_path, localFilePath).split(path.sep).join('/');
  }

  async syncAllFiles() {
    log('info', 'Starting bidirectional sync...');
    const localBase = this.config.local_path;
    const remoteBase = this.config.remote_path;
    let uploaded = 0, downloaded = 0, conflicts = 0, deleted = 0, skipped = 0;

    // Gather local files with stats
    const localFiles = this._walkLocal(localBase);
    const localMap = new Map(); // relPath -> { localPath, size, mtime }
    for (const fp of localFiles) {
      const rel = this._relPath(fp);
      const stat = fs.statSync(fp);
      localMap.set(rel, { localPath: fp, size: stat.size, mtime: Math.floor(stat.mtimeMs / 1000) });
    }

    // Gather remote files with stats
    const remoteFiles = await this.uploader.walkRemoteStats(remoteBase);
    const remoteMap = new Map(); // relPath -> { remotePath, size, mtime }
    for (const rf of remoteFiles) {
      const rel = rf.path.slice(remoteBase.length).replace(/^\/+/, '');
      if (this.handler.shouldIgnore(path.join(localBase, rel))) continue;
      remoteMap.set(rel, { remotePath: rf.path, size: rf.size, mtime: rf.mtime });
    }

    // Union of all known paths
    const allPaths = new Set([...localMap.keys(), ...remoteMap.keys(), ...this.manifest.allPaths()]);

    for (const rel of allPaths) {
      const local = localMap.get(rel);
      const remote = remoteMap.get(rel);
      const manifest = this.manifest.get(rel);
      const localPath = local ? local.localPath : path.join(localBase, rel);
      const remotePath = remote ? remote.remotePath : (remoteBase + '/' + rel).replace(/\/+/g, '/');

      if (local && remote && manifest) {
        // Both exist, compare against manifest
        const localChanged = local.mtime !== manifest.localMtime || local.size !== manifest.localSize;
        const remoteChanged = remote.mtime !== manifest.remoteMtime || remote.size !== manifest.remoteSize;

        if (localChanged && remoteChanged) {
          // Conflict
          const conflictPath = conflictName(localPath);
          fs.renameSync(localPath, conflictPath);
          log('warning', `CONFLICT: ${rel} — local saved as ${path.basename(conflictPath)}`);
          if (await this.uploader.download(remotePath, localPath)) {
            this.handler.markAsDownloaded(localPath);
            const newLocal = fs.statSync(localPath);
            this.manifest.set(rel, Math.floor(newLocal.mtimeMs / 1000), newLocal.size, remote.mtime, remote.size);
            conflicts++;
          }
        } else if (localChanged) {
          log('info', `Uploading (local changed): ${rel}`);
          if (await this.uploader.upload(localPath, remotePath)) {
            const rStat = await this.uploader.getRemoteStat(remotePath);
            this.manifest.set(rel, local.mtime, local.size, rStat ? rStat.mtime : local.mtime, rStat ? rStat.size : local.size);
            uploaded++;
          }
        } else if (remoteChanged) {
          log('info', `Downloading (remote changed): ${rel}`);
          if (await this.uploader.download(remotePath, localPath)) {
            this.handler.markAsDownloaded(localPath);
            const newLocal = fs.statSync(localPath);
            this.manifest.set(rel, Math.floor(newLocal.mtimeMs / 1000), newLocal.size, remote.mtime, remote.size);
            downloaded++;
          }
        } else {
          skipped++;
        }
      } else if (local && remote && !manifest) {
        // Both exist but not in manifest — first sync, compare sizes
        if (local.size === remote.size) {
          this.manifest.set(rel, local.mtime, local.size, remote.mtime, remote.size);
          skipped++;
        } else {
          // Treat as conflict on first sync
          const conflictPath = conflictName(localPath);
          fs.renameSync(localPath, conflictPath);
          log('warning', `CONFLICT (first sync): ${rel} — local saved as ${path.basename(conflictPath)}`);
          if (await this.uploader.download(remotePath, localPath)) {
            this.handler.markAsDownloaded(localPath);
            const newLocal = fs.statSync(localPath);
            this.manifest.set(rel, Math.floor(newLocal.mtimeMs / 1000), newLocal.size, remote.mtime, remote.size);
            conflicts++;
          }
        }
      } else if (local && !remote) {
        if (manifest) {
          // Was synced before, remote deleted
          if (this.config.auto_delete !== false) {
            log('info', `Deleting local (remote deleted): ${rel}`);
            fs.unlinkSync(localPath);
            this.manifest.remove(rel);
            deleted++;
          } else {
            skipped++;
          }
        } else {
          // New local file
          log('info', `Uploading (new local): ${rel}`);
          if (await this.uploader.upload(localPath, remotePath)) {
            const rStat = await this.uploader.getRemoteStat(remotePath);
            this.manifest.set(rel, local.mtime, local.size, rStat ? rStat.mtime : local.mtime, rStat ? rStat.size : local.size);
            uploaded++;
          }
        }
      } else if (!local && remote) {
        if (manifest) {
          // Was synced before, local deleted
          if (this.config.auto_delete !== false) {
            log('info', `Deleting remote (local deleted): ${rel}`);
            if (await this.uploader.delete(remotePath)) {
              this.manifest.remove(rel);
              deleted++;
            }
          } else {
            skipped++;
          }
        } else {
          // New remote file
          log('info', `Downloading (new remote): ${rel}`);
          if (await this.uploader.download(remotePath, localPath)) {
            this.handler.markAsDownloaded(localPath);
            const newLocal = fs.statSync(localPath);
            this.manifest.set(rel, Math.floor(newLocal.mtimeMs / 1000), newLocal.size, remote.mtime, remote.size);
            downloaded++;
          }
        }
      } else if (!local && !remote && manifest) {
        // Both deleted, clean up manifest
        this.manifest.remove(rel);
      }
    }

    this.manifest.save();
    log('info', `Sync complete (${uploaded} uploaded, ${downloaded} downloaded, ${conflicts} conflicts, ${deleted} deleted, ${skipped} unchanged)`);
  }

  async downloadAllFiles() {
    log('info', 'Downloading all files from remote...');
    const remoteBase = this.config.remote_path;
    const localBase = this.config.local_path;
    let count = 0;
    let conflicts = 0;

    const remoteFiles = await this.uploader.walkRemoteStats(remoteBase);
    for (const rf of remoteFiles) {
      const relPath = rf.path.slice(remoteBase.length).replace(/^\/+/, '');
      const localFile = path.join(localBase, relPath);

      if (this.handler.shouldIgnore(localFile)) continue;

      // Check for conflict if local file exists
      if (fs.existsSync(localFile)) {
        const manifest = this.manifest.get(relPath);
        if (manifest) {
          const localStat = fs.statSync(localFile);
          const localChanged = Math.floor(localStat.mtimeMs / 1000) !== manifest.localMtime ||
                               localStat.size !== manifest.localSize;
          if (localChanged) {
            const conflictPath = conflictName(localFile);
            fs.renameSync(localFile, conflictPath);
            log('warning', `CONFLICT: ${relPath} — local saved as ${path.basename(conflictPath)}`);
            conflicts++;
          }
        }
      }

      log('info', `Downloading: ${rf.path} -> ${localFile}`);
      const ok = await this.uploader.download(rf.path, localFile);
      if (ok) {
        this.handler.markAsDownloaded(localFile);
        const newLocal = fs.statSync(localFile);
        this.manifest.set(relPath, Math.floor(newLocal.mtimeMs / 1000), newLocal.size, rf.mtime, rf.size);
        log('info', `  Downloaded: ${relPath}`);
        count++;
      } else {
        log('error', `  Failed: ${relPath}`);
      }
    }

    this.manifest.save();
    log('info', `Download complete (${count} files, ${conflicts} conflicts)`);
  }

  async start() {
    try {
      await this.uploader.connect();
      this.uploader.startKeepalive();
      this.handler = new FileSyncHandler(this.uploader, this.config, this.manifest);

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
      let shuttingDown = false;
      const shutdown = async () => {
        if (shuttingDown) return;
        shuttingDown = true;
        this.handler._shuttingDown = true;
        log('info', 'Stopping... draining pending operations');
        clearInterval(this._interval);
        await this.handler.stopWatching();
        // Flush any remaining pending uploads into the queue
        this.handler._processing = false;
        await this.handler.processPendingUploads();
        // Wait for the queue to drain
        while (this.handler._queueRunning) {
          await new Promise((r) => setTimeout(r, 100));
        }
        log('info', 'All pending operations complete');
        await this.uploader.close();
        process.exit(0);
      };

      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      process.on('exit', () => {
        clearInterval(this._interval);
        this.uploader.stopKeepalive();
      });

    } catch (err) {
      log('error', `Error: ${err.message}`);
      await this.uploader.close();
      process.exit(1);
    }
  }
}

// ─── CLI ───────────────────────────────────────────────────────────────────────

const HELP_TEXT = `
Usage: ftp-sync [options]

Options:
  -c, --config <path>    Path to config file (default: .ftp-sync/config.json)
  --create-config        Create an example config file and exit
  --test-connection      Test the connection to the remote server and exit
  --sync                 Run a one-time bidirectional sync and exit
  --download             Download all files from remote and exit
  -h, --help             Show this help message and exit

Examples:
  ftp-sync                          Start watching with .ftp-sync/config.json
  ftp-sync -c my-config.json        Start watching with a custom config
  ftp-sync --create-config          Generate an example .ftp-sync/config.json
  ftp-sync --test-connection        Verify credentials and connectivity
  ftp-sync --sync                   One-time bidirectional sync
  ftp-sync --download               Download everything from remote
`.trim();

async function main() {
  const { values } = parseArgs({
    options: {
      config: { type: 'string', short: 'c', default: '.ftp-sync/config.json' },
      'create-config': { type: 'boolean', default: false },
      'test-connection': { type: 'boolean', default: false },
      download: { type: 'boolean', default: false },
      sync: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
  });

  if (values.help) {
    console.log(HELP_TEXT);
    return;
  }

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

  if (values.sync) {
    try {
      const tool = new FileSyncTool(configPath);
      await tool.uploader.connect();
      tool.handler = new FileSyncHandler(tool.uploader, tool.config, tool.manifest);
      await tool.syncAllFiles();
      await tool.uploader.close();
    } catch (err) {
      console.log(`Sync failed: ${err.message}`);
      process.exit(1);
    }
    return;
  }

  if (values.download) {
    try {
      const tool = new FileSyncTool(configPath);
      await tool.uploader.connect();
      tool.handler = new FileSyncHandler(tool.uploader, tool.config, tool.manifest);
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

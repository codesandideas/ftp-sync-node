# ftp-sync-node

A file synchronization tool that watches local directories and automatically syncs changes to remote servers via **FTP**, **FTPS**, or **SFTP**.

## Prerequisites

- Node.js >= 18.3.0

## Installation

### Local (project only)

```bash
git clone <repo-url>
cd ftp-sync-node
npm install
```

### Global (available everywhere)

Install globally so you can run `ftp-sync` from any directory:

```bash
npm install -g .
```

Or if published to npm:

```bash
npm install -g ftp-sync-node
```

To uninstall globally:

```bash
npm uninstall -g ftp-sync-node
```

> **Tip:** If you're actively developing the tool and want the global command to reflect your local changes in real time, use `npm link` instead:
>
> ```bash
> cd /path/to/ftp-sync-node
> npm link
> ```
>
> This creates a symlink so the global `ftp-sync` command always points to your local source. Undo with `npm unlink -g ftp-sync-node`.

## Quick Start

1. **Generate a config file:**

   ```bash
   ftp-sync --create-config
   ```

   This creates a `config.json` in the current directory with example values.

2. **Edit `config.json`** with your server details (see [Configuration](#configuration) below).

3. **Test the connection:**

   ```bash
   ftp-sync --test-connection
   ```

4. **Start syncing:**

   ```bash
   ftp-sync
   ```

   The tool will watch your local directory and automatically upload changes to the remote server. Press `Ctrl+C` to stop.

## Usage

```
ftp-sync [options]

Options:
  -c, --config <path>    Path to config file (default: config.json)
  --create-config        Generate an example config file
  --test-connection      Test connection to the remote server
  --download             Download all files from the remote server
```

### Examples

```bash
# Use a custom config file
ftp-sync -c my-project.json

# Download remote files to local (initial sync / recovery)
ftp-sync --download

# Without global install
node file_sync.js
npm start
```

## Configuration

| Field              | Type     | Default | Description                                      |
|--------------------|----------|---------|--------------------------------------------------|
| `protocol`         | string   | —       | `"ftp"`, `"ftps"`, or `"sftp"`                   |
| `host`             | string   | —       | Remote server hostname                            |
| `port`             | number   | —       | Server port (22 for SFTP, 21 for FTP/FTPS)        |
| `username`         | string   | —       | Login username                                    |
| `password`         | string   | `""`    | Login password (leave empty if using `key_file`)  |
| `key_file`         | string   | `""`    | Path to SSH private key (SFTP only)               |
| `local_path`       | string   | —       | Local directory to watch                          |
| `remote_path`      | string   | —       | Remote directory to sync to                       |
| `ignore_patterns`  | string[] | —       | File/directory patterns to ignore                 |
| `auto_create_dirs` | boolean  | `true`  | Create remote directories automatically           |
| `passive_mode`     | boolean  | `true`  | Use passive mode for FTP/FTPS                     |
| `auto_upload`      | boolean  | `true`  | Upload files on local changes                     |
| `auto_delete`      | boolean  | `true`  | Delete remote files when deleted locally          |
| `sync_on_start`    | boolean  | `false` | Sync all files when the tool starts               |

### Example config.json

```json
{
  "protocol": "sftp",
  "host": "example.com",
  "port": 22,
  "username": "your_username",
  "password": "your_password",
  "key_file": "",
  "local_path": "/path/to/local/project",
  "remote_path": "/path/to/remote/project",
  "ignore_patterns": [
    ".git",
    "node_modules",
    "__pycache__",
    "*.pyc",
    ".DS_Store",
    ".vscode",
    ".idea"
  ],
  "auto_create_dirs": true,
  "passive_mode": true,
  "auto_upload": true,
  "auto_delete": true,
  "sync_on_start": false
}
```

## Features

- **Multi-protocol** — FTP, FTPS, and SFTP support
- **Real-time sync** — watches for file changes and uploads automatically
- **SSH key auth** — password or private key authentication for SFTP
- **Ignore patterns** — skip files/directories you don't want synced
- **Auto-reconnect** — recovers from dropped connections
- **Download mode** — pull all remote files to local with `--download`
- **Debounced uploads** — handles rapid saves without duplicate uploads

## License

MIT

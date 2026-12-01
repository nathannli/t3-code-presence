# t3-code-presence

Zero-dependency Discord Rich Presence daemon for **T3 Code**. Reads `~/.t3/userdata/statev2.sqlite` read-only using Node's built-in `node:sqlite` and talks directly to Discord's local IPC socket over `node:net`.

## Requirements

- **Node.js 22.5+** (uses built-in `node:sqlite` and `node:net`, nothing to `npm install`)
- **Discord desktop app** running locally (or `arrpc` for Discord web)
- In Discord: **User Settings → Activity Privacy → Share your detected activities with others**

## Setup

1. Create an application in the [Discord Developer Portal](https://discord.com/developers/applications) (e.g. name it **T3 Code**).
2. Copy the **Application ID** from **General Information**.
3. Under **Rich Presence → Art Assets**, upload a `t3_logo` icon (and optional provider icons: `claude`, `codex`, `gemini`).
4. Create `config.json` from the example and paste your Application ID into `clientId`:

```bash
cp config.example.json config.json
```

5. Preview what will be sent to Discord without connecting:

```bash
node src/cli.js snapshot
```

6. Run the daemon:

```bash
node src/cli.js run
```

## CLI

```bash
node src/cli.js run              # run foreground daemon
node src/cli.js status           # show daemon state, pause state, last presence
node src/cli.js pause [30m|2h]   # hide presence temporarily (default 1h)
node src/cli.js resume           # resume presence immediately
node src/cli.js snapshot         # inspect current T3 Code snapshot and payload
```

## systemd user service (Linux)

```bash
mkdir -p ~/.config/systemd/user
cp t3-code-presence.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now t3-code-presence.service
```

## Privacy

- Thread titles and filesystem paths are omitted by default (`showThreadTitle: false`).
- Map any project title or workspace folder name to `"hidden"` in `config.json` under `projects` to clear presence whenever that project is active.
- Map a project to a custom string to rename it on Discord.

## Tests

```bash
npm test
```

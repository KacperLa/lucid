# Lucid in Herdr Pocket

Install this Lucid fork on the Herdr host, then run `lucid` in a Herdr pane:

```sh
lucid
```

The interactive TUI starts normally. A fresh hosted ACP v1 session also registers a private Unix socket automatically. Run Lucid as the same account Pocket connects to. There are no launch flags, wrapper scripts, tokens, or TCP listeners. No Herdr fork is required.

Registration needs Herdr to export `HERDR_PANE_ID` (the full pane ID) and `HERDR_SESSION` (the session name; unset means `default`). Without a valid `HERDR_PANE_ID` no socket is registered and there is no fallback. `--direct`, `--bypass`, resumed sessions, and background commands never register.

Pocket reads the registry using SFTP over its already authenticated SSH connection. The filename is `p2-<hash>.sock`, a short hash of the Herdr session name and full pane ID. That lets Pocket identify a candidate without opening every socket. When an agent is tapped, Pocket matches the socket's `describe` reply against the chosen session and pane, and checks both again when opening chat. A missing match opens the terminal; if the socket cannot be probed or its `describe` reply does not match, Pocket reports that Lucid chat could not be verified and offers a retry. Tapping a Lucid card in either **Agents** or **Spaces** opens verified native chat when available; the separate terminal icon opens the same pane's TUI.

The SSH server must allow SFTP and local Unix-socket forwarding (`AllowStreamLocalForwarding local` or `yes`). The registry is `.lucid-pocket` (mode 0700) in the account's home directory — the passwd home that SFTP reports, not `$HOME` — and sockets are mode 0600. Lucid and Pocket must both come from the current KacperLa forks: socket names and the chat protocol are not backward compatible with older builds. Because the name is deterministic, a second live Lucid in the same Herdr pane cannot register a duplicate socket; it keeps running in the terminal with a `Pocket chat unavailable: …` warning.

## Host requirements and recovery

Use Node.js 20.8.0 or newer. On Linux, the OS releases the registration lock when the Lucid host exits, including after a crash. Connecting from a Mac to a Linux host uses the Linux behavior.

Running Lucid on macOS uses a file lock. If the host exits abruptly, the lock can remain and block Pocket chat registration for that pane. The TUI warning shows the lock file path. Verify that no Lucid process is using that pane, remove only the indicated `.lock` file, and restart Lucid in the pane. If a process still owns the pane, leave its lock in place.

## Trust model

- The only access control is the filesystem: the 0700 registry and 0600 sockets restrict access to the Lucid/Pocket Unix account. Lucid refuses to register if that directory is not private and owned by the account.
- Any process running as that account can discover the sockets, read `describe` metadata (`label`, `paneId`, `herdrSession`), prompt the agent, cancel its active turn, and approve permissions. `paneId` and `herdrSession` identify a session; they are hashed into the advertised filename and also returned by `describe`; they are not credentials.
- There is no token or cryptographic authentication. A secret stored in the same 0700 directory would be readable by the same account, so it would not add a boundary. Treat the account as the security boundary: anything that can run as it can drive the chat and click approvals.

For diagnostics, `lucid pocket list --root <dir>` inspects a registry other than the account's default.

Both views share prompts, replies, progress, and one-time permissions. An approval decided in one view is closed in both. Shell approvals from any ACP backend can be decided in Pocket when the permission includes a full reviewable command and working directory. Pocket only offers one-time decisions; the command and directory are not retained in the approval replay journal. Approvals without enough reviewable detail (including unsupported commands, edits, fetches, and similar actions) are shown only in the Lucid terminal, with a notice in Pocket pointing there. Direct, resumed, and permission-bypass sessions do not register.

When a turn is running, **Stop** in Pocket requests cancellation of that turn only. It keeps the conversation and SSH connection open. Pocket shows a stopped turn only when Lucid reports cancellation; already completed work is not undone.

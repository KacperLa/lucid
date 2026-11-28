# Lucid in Herdr Pocket

Install this Lucid fork on the Herdr host, then run `lucid` in a Herdr pane:

```sh
lucid
```

The interactive TUI starts normally. A fresh hosted ACP v1 session also registers a private Unix socket automatically. Run Lucid as the same account Pocket connects to. There are no launch flags, wrapper scripts, tokens, or TCP listeners. No Herdr fork is required.

Pocket reads the registry using SFTP over its already authenticated SSH connection. The filename is `p2-<hash>.sock`, a short hash of the Herdr session name and full pane ID. That lets Pocket identify a candidate without opening every socket. When an agent is tapped, Pocket verifies the selected socket’s session and pane and checks both again when opening chat. A missing match opens the terminal; failed or ambiguous verification asks you to retry. **Spaces** always opens the TUI.

The SSH server must allow SFTP and local Unix-socket forwarding (`AllowStreamLocalForwarding local` or `yes`). The registry is `.lucid-pocket` (mode 0700) in the account's home directory — the passwd home that SFTP reports, not `$HOME` — and sockets are mode 0600. Lucid and Pocket must both come from the current KacperLa forks: socket names and the chat protocol are not backward compatible with older builds. If multiple live Lucid instances claim the same Herdr pane, close the duplicate before retrying.

For diagnostics, `lucid pocket list --root <dir>` inspects a registry other than the account's default.

Both views share prompts, replies, progress, and one-time permissions. An approval decided in one view is closed in both. Direct, resumed, and permission-bypass sessions do not register.

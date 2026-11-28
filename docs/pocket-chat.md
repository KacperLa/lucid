# Herdr Pocket chat preview

Start Lucid normally **inside a Herdr terminal pane**, with the Pocket socket enabled:

```sh
install -d -m 700 "$HOME/.lucid-pocket"
lucid --agent opencode --pocket-socket "$HOME/.lucid-pocket/chat.sock"
```

Use the Lucid binary from this branch (or run `node /path/to/lucid/bin/lucid.mjs`) and an installed ACP v1 agent. Start in the desired workspace, or pass `--cwd`. This launches a fresh shared conversation. Direct mode, resume, and bypass are not supported for this preview. If the socket is already in use, keep the existing session or shut it down normally before trying again. After a crash, remove the stale socket only after verifying nothing is listening on it.

On the host account that Pocket signs in to, point the executable `~/.local/bin/lucid-pocket-connect` launcher at the same socket:

```sh
#!/bin/sh
exec /absolute/path/to/node "$HOME/lucid-pocket-preview/bin/lucid.mjs" pocket-ssh \
  --socket "$HOME/.lucid-pocket/chat.sock" "$@"
```

Set the launcher mode to `0700`. The socket is owned by the host account and restricted to `0600` inside a `0700` directory. Pocket reaches it through its authenticated SSH session; no TCP listener, token file, phone pairing, or SSH forwarding is needed. Processes running as the same host user can access the socket, so use a dedicated SSH account if you need isolation from those processes.

In Pocket, refresh **Agents** and tap the matching Lucid entry to see native chat. **Spaces** still opens the same pane in the terminal. Discovery is read-only and cannot interrupt an active Pocket connection. The SSH launcher checks the Herdr pane ID when opening chat; this preview discovers only the one listener configured in the launcher.

Both views share the same prompts, replies, streamed progress and plans, small images, and one-time permissions. Only one prompt runs at a time. A decision in either view closes the approval in both. Closing the hosted session shuts down both surfaces; detaching preserves the session under Lucid’s normal hosted lifetime. Reconnect can replay recent events while the session is still running. Pocket does not expose hidden model reasoning or raw tool inputs and outputs.

## Existing TCP setup

Existing TCP previews are still supported. Keeping that setup requires both `--pocket-port PORT` and `--pocket-token-file FILE` for the TUI, and `pocket-ssh --port PORT --token-file FILE` for the launcher. The TCP bridge binds to remote IPv4 loopback and must not be exposed publicly. The standalone `lucid pocket --help` path still starts a separate, token-authenticated ACP session. Neither legacy option is needed for the Unix-socket setup.

Run the local mock integrations with `node --test test/pocket_shared.test.mjs test/pocket_bridge.test.mjs`. They exercise temporary Unix sockets and a loopback TCP listener, not a live provider.

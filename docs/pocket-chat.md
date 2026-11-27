# Herdr Pocket chat preview

This branch adds an opt-in authenticated TCP bridge to a **new, separate ACP v1 session**. It does not replace the TUI, attach to an existing Lucid terminal conversation, or open a public listener. The bridge stays running when the phone disconnects. Run it only against an agent and workspace you trust, with the agent's own sandbox and approval settings configured for review.

On the host, in this checkout:

```sh
mkdir -p -m 700 "$HOME/.lucid-pocket"
node bin/lucid.mjs pocket --agent opencode --port 8788 --token-file "$HOME/.lucid-pocket/chat.token"
```

Use an installed and configured ACP preset in place of `opencode` if desired. Run the command from the working directory you want the agent to use (or pass `--cwd`). The file is generated privately; its contents authenticate the bridge. Pair in the Pocket preview under **SSH connections → connected host → Lucid chat · Preview** using port 8788 and the token from that file. Do not send the token in chat or include it in screenshots. The bridge only accepts connections on remote IPv4 loopback; Android opens an SSH direct TCP channel to that loopback address using the existing pinned SSH connection. The SSH server must permit local TCP forwarding to that port. Do not bind or reverse-forward this bridge publicly.

The preview supports text prompts, agent text including ordinary questions, streamed tool status and plans, small inline ACP image messages, and one-time ACP permission decisions. Permission decisions are matched to one pending request, and the bridge never grants an approval automatically. Clients can reconnect to replay recent events and recover pending permissions. This is in-memory for the lifetime of the bridge; restarting starts a fresh conversation and creates a new token. Provider-specific structured forms and ACP v2 elicitation are not supported. Pocket does not parse tool output or model reasoning as chat.

The line protocol begins with `{"op":"hello","version":1,"token":"…"}`; the reply carries the bridge's instance ID and the starting cursor. Subsequent state-changing messages must carry the same instance ID and a unique request ID. Clients may supply `instance` and `after` when reconnecting. The bridge replays sequenced events and ends the replay with `synced`, then keeps the stream open. Prompt request IDs are deduplicated for that bridge instance; a stale decision cannot select an approval in a different session. If delivery is uncertain, check the replay before resending. Ctrl+C stops the bridge once it is running.

Local end-to-end mock: `node --test test/pocket_bridge.test.mjs`.

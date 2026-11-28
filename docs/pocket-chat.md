# Lucid in Herdr Pocket

Install Lucid so `lucid` and its Node runtime are on the host account’s SSH PATH. Then open a Herdr pane and run:

```sh
lucid
```

The regular interactive TUI starts as usual. With a hosted ACP v1 session, Lucid privately registers the pane on that account. Refresh **Agents** in Pocket and tap the Lucid entry to open native chat. **Spaces** still opens the terminal. If you launch Lucid in two Herdr panes, Pocket can discover both. No per-session flags, launcher, token file, TCP port, or SSH forwarding are required.

Pocket uses its existing authenticated SSH connection and Lucid’s built-in machine interface. Each bridge uses a Unix socket restricted to the SSH account in an owner-only directory; it is not a network listener. Run Lucid under the same account Pocket connects to. Discovery is read-only. An ambiguous pane is not opened. If a safe socket is unavailable, the TUI still works. Direct and permission-bypass sessions do not register.

Both views share prompts, replies, progress, and one-time permissions. An approval decided in one view is closed in both. A fresh hosted conversation registers automatically; attaching to a saved session is not part of the Pocket preview yet.

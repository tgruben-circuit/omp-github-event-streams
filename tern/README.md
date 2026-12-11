# PR Watch notifications

From the OMP plugin's source directory, run `tern plugin link ./tern`. Restart OMP in a local Tern pane and start `/pr-watch` again.

The companion shows a short-lived banner in the top-right corner of the Tern window containing the watched pane. It does not move focus, post a macOS notification, or start an AI turn. The banner contains only an event summary; the full review and link stay in the OMP card. This is a separate visual alert, not a Tern agent-completion or inbox entry.

The local bridge uses short, pane-scoped alerts in `~/.omp/pr-watch-tern/`. Remote panes are not supported. To turn off the window banner, run `tern plugin unlink omp-pr-watch`.

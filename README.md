# omp-github-event-streams

Wait for GitHub pull-request events in [omp](https://github.com/can1357/oh-my-pi) without polling.

The extension registers a model-callable `github_pr_wait` tool and `/pr-watch` commands. It uses the GitHub CLI for authentication, subscription management, streaming, and reconnection. Events trigger a fresh PR-state fetch; they are not treated as authoritative state.

## Requirements

- omp with extension and async-job support. Tested with omp 19.4.11.
- GitHub CLI 2.105.0 or newer.
- A GitHub.com account enabled for GitHub Event Streams.
- `gh auth login` with read access to the pull request.

GitHub Event Streams is in public preview. GitHub Enterprise Server and GHE.com are not currently supported.

## Install

From a published npm package:

```sh
omp plugin install omp-github-event-streams
```

From a Git repository:

```sh
omp plugin install github:tgruben-circuit/omp-github-event-streams
```

For local development:

```sh
git clone https://github.com/tgruben-circuit/omp-github-event-streams.git
omp plugin link ./omp-github-event-streams
```

Restart omp after installing or updating the extension.

## Wait for one event

Ask the agent to wait for a PR review, state change, head update, merge conflict, or completed check suite. The agent can call:

```json
{
  "pr": "https://github.com/OWNER/REPO/pull/123",
  "events": ["review", "state"],
  "timeout": 1800
}
```

`pr` also accepts `pr://OWNER/REPO/123`.

Available event names:

| Name | Meaning |
| --- | --- |
| `review` | A review, single review comment, or review reply was submitted |
| `checks` | A check suite on the PR head completed |
| `state` | The PR was merged, closed, reopened, marked ready, or converted to draft |
| `head` | The PR head commit changed |
| `conflict` | GitHub detected a merge conflict |

The default events are `review`, `state`, `head`, and `conflict`. `timeout` is in seconds and defaults to 1800.

The tool starts an omp background job when the session supports jobs. The agent can continue other work and use `wait` when no work remains. A timeout returns a normal result rather than an error.

## Watch continuously

Start an explicit persistent watch:

```text
/pr-watch https://github.com/OWNER/REPO/pull/123
/pr-watch https://github.com/OWNER/REPO/pull/123 review,checks,state
```

List or stop watches:

```text
/pr-watch
/pr-unwatch https://github.com/OWNER/REPO/pull/123
/pr-unwatch all
```

Persistent watches run in the background for the life of the session. Each update shows what happened, the PR number and title, and one link (to the review or check when available, otherwise to the PR). The extension formats this display-only card and shows an in-app notice. The card is excluded from model context and does not start an agent turn. For reviews, the card includes the review note and up to five inline comments or suggestions, with file and line when available. The in-app notice previews the first inline comment, or the review note if there are no inline comments. Long feedback is truncated; use the review link for the full text. The notice is not a macOS notification banner. Checks are opt-in because one push can produce several check-suite events.

The model-callable `github_pr_wait` tool is separate: when the agent explicitly uses it, the result is available to the agent. Use `/pr-watch` for notification-only monitoring.

## Optional Tern window banners

The `tern/` companion shows a short-lived banner in the Tern window containing the watched pane. From the package directory, run:

```sh
tern plugin link ./tern
```

Restart omp in a local Tern pane and start `/pr-watch` again. Remote panes and macOS notification banners are not supported. To disable the companion, run `tern plugin unlink omp-pr-watch`.

## Behavior and limits

- The extension fetches current PR state after the stream attaches and after each event.
- Review and check-suite events also fetch the event's `api_url`.
- One-shot subscriptions are deleted after an event, timeout, cancellation, or failure.
- Persistent watches resubscribe after each event or hourly timeout.
- Streams have no replay. The extension resynchronizes PR state after reconnects, but cannot recover an event history.
- PR conversation comments do not currently produce events.
- Check-suite events do not cover REST-created commit statuses. Aggregate check state still comes from the fresh PR fetch.
- No token is stored by the package, and no public webhook endpoint is required.

## Development

Run the package checks:

```sh
node --test index.test.mjs
npm pack --dry-run
```

To publish to npm:

```sh
npm publish
```

## Uninstall

```sh
omp plugin uninstall omp-github-event-streams
```

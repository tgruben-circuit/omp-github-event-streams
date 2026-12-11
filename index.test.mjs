import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { __testing } from "./index.ts";

const { formatWatchEvent, publishTernAlert, reviewSummary, waitForPrEvent } = __testing;
const pr = {
	number: 123,
	title: "Add the harness service shell",
	url: "https://github.com/example/repo/pull/123",
	state: "OPEN",
	isDraft: true,
	headRefOid: "abcdef012345",
	headRefName: "topic",
	baseRefName: "main",
	mergeable: "MERGEABLE",
	statusCheckRollup: [{ conclusion: "SUCCESS" }],
};
const event = (kind, data) => ({ type: `com.github.pull_request.${kind}.v1`, data });

test("review card links the whole PR line to the review and escapes the title", () => {
	const url = `${pr.url}#pullrequestreview-1`;
	assert.equal(formatWatchEvent(event("review.submitted"), { ...pr, title: "Update handler [TITAN-1976]" }, {
		summary: reviewSummary("COMMENTED", "octocat"), url,
	}), `Review Feedback: @octocat\n\n[PR #123 (draft) — Update handler &#91;TITAN-1976&#93;](${url})`);
	assert.equal(reviewSummary("CHANGES_REQUESTED", "octocat"), "@octocat requested changes");
	assert.equal(reviewSummary("APPROVED", "octocat"), "@octocat approved");
});

test("notices show event-specific details and fall back to the PR link", () => {
	const cases = [
		[event("review.submitted"), "Review activity"],
		[event("state.changed"), "PR state changed: draft"],
		[event("head.changed"), "New revision: abcdef0"],
		[event("merge_conflict"), "Merge conflict detected"],
		[event("check_suite.status.changed", { conclusion: "TIMED_OUT" }), "Check suite: timed out"],
	];
	for (const [input, summary] of cases) {
		const lines = formatWatchEvent(input, pr).split("\n");
		assert.equal(lines.length, 3);
		assert.equal(lines[0], summary);
		assert.equal(lines[1], "");
		assert.ok(lines[2].endsWith(`](${pr.url})`));
	}
});

test("a check suite links directly to its details when available", () => {
	const url = `${pr.url}/checks`;
	assert.equal(formatWatchEvent(event("check_suite.status.changed"), pr, {
		summary: "CI: failure", url,
	}), `CI: failure\n\n[PR #123 (draft) — Add the harness service shell](${url})`);
});

test("an invalid detail link falls back to the PR link", () => {
	const card = formatWatchEvent(event("review.submitted"), pr, { summary: "Review activity", url: "javascript:alert(1)" });
	assert.ok(card.endsWith(`](${pr.url})`));
	assert.doesNotMatch(card, /javascript:/);
});

test("Tern alerts are pane-scoped, single-line, and clean up stale files", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "omp-tern-alert-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	await writeFile(join(dir, "1-42-abcd.txt"), "stale");
	await publishTernAlert(undefined, "not in Tern", dir);
	await publishTernAlert("../42", "invalid pane", dir);
	assert.deepEqual(await readdir(dir), ["1-42-abcd.txt"]);
	await publishTernAlert("42", "PR #123 · Review feedback\nfrom @octocat", dir);
	const names = await readdir(dir);
	assert.equal(names.length, 1);
	assert.match(names[0], /^\d+-42-[a-f0-9-]+\.txt$/);
	assert.equal(await readFile(join(dir, names[0]), "utf8"), "PR #123 · Review feedback from @octocat");
});

test("watch follows the event's review URL and combines the review and inline text", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "omp-pr-watch-"));
	const oldPath = process.env.PATH;
	t.after(async () => {
		process.env.PATH = oldPath;
		await rm(dir, { recursive: true, force: true });
	});
	await writeFile(join(dir, "gh"), `#!/bin/sh
case "$1 $2 $3 $4" in
  'event subscription create '*) echo '{"id":"sub-1"}' ;;
  'event listen '*) echo '${JSON.stringify(event("review.submitted", { api_url: "https://api.github.com/repos/example/repo/pulls/123/reviews/42" }))}' ;;
  'event subscription delete '*) ;;
  'pr view '*) echo '${JSON.stringify(pr)}' ;;
  'api --hostname github.com repos/example/repo/pulls/123/reviews/42')
    case "$6" in *'body: .body'*) echo '{"state":"COMMENTED","author":"octocat","body":"Looks good overall."}' ;;
    *) echo '{"state":"COMMENTED","author":"octocat"}' ;; esac ;;
  'api --hostname github.com repos/example/repo/pulls/123/reviews/42/comments?per_page=6')
    case "$6" in *'.html_url'*) echo '[{"body":"Use the existing helper.","path":"internal/watch.go","line":42,"url":"${pr.url}#discussion_r21"},{"body":"Add a test.","path":"internal/watch_test.go","url":"${pr.url}#discussion_r22"}]' ;; *) exit 2 ;; esac ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
	process.env.PATH = `${dir}:${oldPath}`;

	const watched = await waitForPrEvent(pr.url, ["review"], 1, undefined, undefined, undefined, true);
	assert.equal(watched.alert, "PR #123 · Review Feedback: @octocat");
	assert.match(watched.notice, /Use the existing helper\./);
	assert.match(watched.watchText, /Review note\n\nLooks good overall\./);
	assert.equal(watched.watchText.split("\n")[2], `[PR #123 (draft) — Add the harness service shell](${pr.url}#discussion_r21)`);
	assert.ok(watched.watchText.includes(`[Inline comment · internal/watch.go:42](${pr.url}#discussion_r21)\n\nUse the existing helper.`));
	assert.ok(watched.watchText.includes(`[Inline comment · internal/watch&#95;test.go](${pr.url}#discussion_r22)\n\nAdd a test.`));
	assert.doesNotMatch(watched.text, /Looks good overall|Use the existing helper/);

	const oneShot = await waitForPrEvent(pr.url, ["review"], 1);
	assert.doesNotMatch(oneShot.watchText, /Looks good overall|Use the existing helper/);
});

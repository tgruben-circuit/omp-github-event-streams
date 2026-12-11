import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const EVENT_TYPES = {
	review: "com.github.pull_request.review.submitted.v1",
	checks: "com.github.pull_request.check_suite.status.changed.v1",
	state: "com.github.pull_request.state.changed.v1",
	head: "com.github.pull_request.head.changed.v1",
	conflict: "com.github.pull_request.merge_conflict.v1",
} as const;

const EVENT_NAMES = ["review", "checks", "state", "head", "conflict"] as const;
const DEFAULT_EVENTS = ["review", "state", "head", "conflict"] as const;
const DEFAULT_TIMEOUT_SECONDS = 1800;
const WATCH_INTERVAL_SECONDS = 3600;
const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;
const MAX_INLINE_COMMENTS = 5;
const MAX_FEEDBACK_CHARS = 2000;

type EventName = (typeof EVENT_NAMES)[number];
type Progress = (text: string) => void | Promise<void>;
type WarningLogger = (text: string) => void;

interface CloudEvent {
	id?: string;
	type?: string;
	data?: {
		api_url?: string;
		conclusion?: string;
	};
}

interface PrState {
	number: number;
	title: string;
	url: string;
	state: string;
	isDraft: boolean;
	headRefOid: string;
	headRefName: string;
	baseRefName: string;
	mergeable?: string;
	reviewDecision?: string;
	updatedAt?: string;
	statusCheckRollup?: Array<Record<string, unknown>> | null;
}

interface InlineComment {
	body?: string;
	path?: string;
	line?: number | null;
	url?: string;
}

interface ReviewFeedback {
	body?: string;
	comments?: InlineComment[];
	unavailable?: "review" | "inline";
}

interface EventDetail {
	summary: string;
	url?: string;
	feedback?: ReviewFeedback;
}

interface WaitResult {
	alert: string;
	notice: string;
	text: string;
	watchText: string;
	event: CloudEvent;
	pr: PrState;
}

interface ProcessResult {
	code: number | null;
	stdout: string;
	stderr: string;
}

async function publishTernAlert(pane: string | undefined, text: string, inbox = join(homedir(), ".omp", "pr-watch-tern")): Promise<void> {
	if (!pane || !/^\d+$/.test(pane)) return;
	const now = Math.floor(Date.now() / 1000);
	const target = join(inbox, `${now}-${pane}-${randomUUID()}.txt`);
	const temporary = `${target}.tmp`;
	await mkdir(inbox, { recursive: true, mode: 0o700 });
	try {
		await writeFile(temporary, limitText(cleanFeedback(text).replace(/\s+/g, " "), 200), { mode: 0o600, flag: "wx" });
		await rename(temporary, target);
	} finally {
		await unlink(temporary).catch(() => undefined);
	}
	for (const name of await readdir(inbox)) {
		const stamp = /^(\d+)-\d+-[a-f0-9-]+\.txt(?:\.tmp)?$/.exec(name)?.[1];
		if (stamp && now - Number(stamp) > 30) await unlink(join(inbox, name)).catch(() => undefined);
	}
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function normalizePrUrl(input: string): string {
	const value = input.trim();
	const internal = /^pr:\/\/([^/]+)\/([^/]+)\/(\d+)$/.exec(value);
	if (internal) return `https://github.com/${internal[1]}/${internal[2]}/pull/${internal[3]}`;
	const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/.exec(value);
	if (!match) {
		throw new Error("PR must be a GitHub pull request URL or pr://owner/repo/number");
	}
	return `https://github.com/${match[1]}/${match[2]}/pull/${match[3]}`;
}

function eventHeading(type?: string): string {
	switch (type) {
		case EVENT_TYPES.review: return "Review activity";
		case EVENT_TYPES.checks: return "Check suite completed";
		case EVENT_TYPES.state: return "PR state changed";
		case EVENT_TYPES.head: return "PR head updated";
		case EVENT_TYPES.conflict: return "Merge conflict detected";
		default: return "GitHub PR update";
	}
}

function parseEventNames(input?: readonly string[]): EventName[] {
	if (!input || input.length === 0) return [...DEFAULT_EVENTS];
	const names = input.flatMap(value => value.split(",")).map(value => value.trim()).filter(Boolean);
	const unique = [...new Set(names)];
	for (const name of unique) {
		if (!EVENT_NAMES.includes(name as EventName)) {
			throw new Error(`Unknown event "${name}". Choose from ${EVENT_NAMES.join(", ")}`);
		}
	}
	if (unique.length === 0) throw new Error("At least one event type is required");
	return unique as EventName[];
}

function parseTimeout(value?: number): number {
	if (value === undefined) return DEFAULT_TIMEOUT_SECONDS;
	if (!Number.isInteger(value) || value < 1 || value > 86400) {
		throw new Error("timeout must be an integer from 1 to 86400 seconds");
	}
	return value;
}

function runProcess(args: string[], signal?: AbortSignal): Promise<ProcessResult> {
	const { promise, resolve, reject } = Promise.withResolvers<ProcessResult>();
	if (signal?.aborted) {
		reject(new Error("Cancelled"));
		return promise;
	}
	const child = spawn("gh", args, { stdio: ["ignore", "pipe", "pipe"] });
	let stdout = "";
	let stderr = "";
	const append = (current: string, chunk: string): string => {
		if (current.length >= MAX_CAPTURE_BYTES) return current;
		return (current + chunk).slice(0, MAX_CAPTURE_BYTES);
	};
	const onAbort = () => child.kill("SIGTERM");
	signal?.addEventListener("abort", onAbort, { once: true });
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stdout.on("data", chunk => { stdout = append(stdout, chunk); });
	child.stderr.on("data", chunk => { stderr = append(stderr, chunk); });
	child.on("error", error => {
		signal?.removeEventListener("abort", onAbort);
		reject(error);
	});
	child.on("close", code => {
		signal?.removeEventListener("abort", onAbort);
		if (signal?.aborted) {
			reject(new Error("Cancelled"));
			return;
		}
		resolve({ code, stdout, stderr });
	});
	return promise;
}

async function runGh(args: string[], signal?: AbortSignal): Promise<string> {
	const result = await runProcess(args, signal);
	if (result.code !== 0) {
		throw new Error(result.stderr.trim() || `gh ${args[0]} exited with status ${result.code}`);
	}
	return result.stdout.trim();
}

async function runGhJson<T>(args: string[], signal?: AbortSignal): Promise<T> {
	const output = await runGh(args, signal);
	return JSON.parse(output) as T;
}

async function readPrState(pr: string, signal?: AbortSignal): Promise<PrState> {
	return runGhJson<PrState>([
		"pr", "view", pr,
		"--json", "number,title,url,state,isDraft,headRefOid,headRefName,baseRefName,mergeable,reviewDecision,updatedAt,statusCheckRollup",
	], signal);
}

function formatPrState(pr: PrState): string {
	const lines = [
		`PR #${pr.number}: ${pr.title}`,
		`URL: ${pr.url}`,
		`State: ${pr.state}${pr.isDraft ? " (draft)" : ""}`,
		`Branch: ${pr.headRefName} -> ${pr.baseRefName}`,
		`Head: ${pr.headRefOid}`,
	];
	if (pr.reviewDecision) lines.push(`Review decision: ${pr.reviewDecision}`);
	if (pr.mergeable) lines.push(`Mergeable: ${pr.mergeable}`);
	const checks = pr.statusCheckRollup ?? [];
	if (checks.length > 0) {
		const counts = new Map<string, number>();
		for (const check of checks) {
			const result = String(check.conclusion ?? check.state ?? check.status ?? "unknown").toLowerCase();
			counts.set(result, (counts.get(result) ?? 0) + 1);
		}
		lines.push(`Checks: ${[...counts].map(([name, count]) => `${name}=${count}`).join(", ")}`);
	}
	return lines.join("\n");
}

function humanizeStatus(value: string): string {
	return value.toLowerCase().replaceAll("_", " ");
}

function reviewSummary(state?: string, author?: string): string {
	const reviewer = author ? `@${author}` : undefined;
	switch (state?.toUpperCase()) {
		case "APPROVED": return reviewer ? `${reviewer} approved` : "Review approved";
		case "CHANGES_REQUESTED": return reviewer ? `${reviewer} requested changes` : "Changes requested";
		case "COMMENTED": return reviewer ? `Review Feedback: ${reviewer}` : "Review feedback was submitted";
		case "DISMISSED": return "Review dismissed";
		default: return reviewer ? `Review activity by ${reviewer}` : "Review activity";
	}
}

function cleanFeedback(value?: string): string {
	return (value ?? "").replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "").trim();
}

function limitText(text: string, max: number): string {
	const characters = Array.from(text);
	return characters.length <= max ? text : `${characters.slice(0, max - 1).join("")}…`;
}

function markdownLink(label: string, url?: string): string {
	// Backslash-escaped brackets (\[ and \]) are math delimiters in Tern.
	const literal = label.replace(/[&\\[\]*_`<>$~]/g, char => `&#${char.charCodeAt(0)};`);
	return url ? `[${literal}](${url})` : literal;
}

function formatFeedback(feedback?: ReviewFeedback): string[] {
	if (!feedback) return [];
	const body = cleanFeedback(feedback.body);
	const sections = body ? [`Review note\n\n${limitText(body, MAX_FEEDBACK_CHARS)}`] : [];
	const comments = feedback.comments ?? [];
	for (const comment of comments.slice(0, MAX_INLINE_COMMENTS)) {
		const text = cleanFeedback(comment.body);
		if (!text) continue;
		const path = cleanFeedback(comment.path).replace(/\s+/g, " ");
		const location = path ? ` · ${path}${comment.line ? `:${comment.line}` : ""}` : "";
		const label = markdownLink(`Inline comment${location}`, webLink(comment.url));
		sections.push(`${label}\n\n${limitText(text, MAX_FEEDBACK_CHARS)}`);
	}
	if (comments.length > MAX_INLINE_COMMENTS) sections.push("More inline comments on GitHub.");
	if (feedback.unavailable === "inline") sections.push("Inline comments couldn’t be loaded. Open the review on GitHub.");
	if (feedback.unavailable === "review") sections.push("Review text couldn’t be loaded. Open the PR on GitHub.");
	return sections;
}

function formatWatchEvent(event: CloudEvent, pr: PrState, detail?: EventDetail): string {
	let summary = detail?.summary ?? eventHeading(event.type);
	switch (event.type) {
		case EVENT_TYPES.state:
			summary = `PR state changed: ${pr.isDraft && pr.state === "OPEN" ? "draft" : humanizeStatus(pr.state)}`;
			break;
		case EVENT_TYPES.head:
			summary = `New revision: ${pr.headRefOid.slice(0, 7)}`;
			break;
		case EVENT_TYPES.checks:
			if (!detail && event.data?.conclusion) summary = `Check suite: ${humanizeStatus(event.data.conclusion)}`;
			break;
	}
	const draft = pr.isDraft && pr.state === "OPEN" && event.type !== EVENT_TYPES.state ? " (draft)" : "";
	const label = `PR #${pr.number}${draft} — ${cleanFeedback(pr.title).replace(/\s+/g, " ")}`;
	const commentUrl = detail?.feedback?.comments?.slice(0, MAX_INLINE_COMMENTS)
		.map(comment => cleanFeedback(comment.body) ? webLink(comment.url) : undefined)
		.find(Boolean);
	const url = commentUrl ?? webLink(detail?.url) ?? webLink(pr.url);
	return [summary, markdownLink(label, url), ...formatFeedback(detail?.feedback)].join("\n\n");
}

function webLink(value?: string): string | undefined {
	if (!value) return;
	try {
		const url = new URL(value);
		if (url.protocol !== "https:" || url.username || url.password) return;
		return url.href.replace(/[()]/g, char => char === "(" ? "%28" : "%29");
	} catch {
		return undefined;
	}
}

function reviewEndpoint(apiUrl: string): string | undefined {
	return /^https:\/\/api\.github\.com\/(repos\/[a-z0-9_.-]+\/[a-z0-9_.-]+\/pulls\/\d+\/reviews\/\d+|repositories\/\d+\/pulls\/\d+\/reviews\/\d+)$/i.exec(apiUrl)?.[1];
}

async function readEventDetail(event: CloudEvent, signal?: AbortSignal, includeReviewFeedback = false): Promise<EventDetail | undefined> {
	const apiUrl = event.data?.api_url;
	if (!apiUrl) return;
	if (event.type === EVENT_TYPES.review) {
		const endpoint = reviewEndpoint(apiUrl);
		if (!endpoint) {
			return includeReviewFeedback
				? { summary: eventHeading(event.type), feedback: { unavailable: "review" } }
				: undefined;
		}
		const review = await runGhJson<{ state?: string; author?: string; url?: string; body?: string }>([
			"api", "--hostname", "github.com", endpoint,
			"--jq", `{state: .state, author: .user.login, url: .html_url${includeReviewFeedback ? ", body: .body" : ""}}`,
		], signal);
		const detail: EventDetail = { summary: reviewSummary(review.state, review.author), url: review.url };
		if (includeReviewFeedback) {
			try {
				const comments = await runGhJson<InlineComment[]>([
					"api", "--hostname", "github.com", `${endpoint}/comments?per_page=${MAX_INLINE_COMMENTS + 1}`,
					"--jq", "map({body, path, line, url: .html_url})",
				], signal);
				detail.feedback = { body: review.body, comments };
			} catch (error) {
				if (signal?.aborted) throw error;
				detail.feedback = { body: review.body, unavailable: "inline" };
			}
		}
		return detail;
	}
	if (event.type === EVENT_TYPES.checks) {
		const check = await runGhJson<{ status?: string; conclusion?: string; app?: string; url?: string }>([
			"api", apiUrl,
			"--jq", "{status: .status, conclusion: .conclusion, app: .app.name, url: .html_url}",
		], signal);
		const status = check.conclusion || event.data?.conclusion || check.status;
		return {
			summary: status ? `${check.app || "Check suite"}: ${humanizeStatus(status)}` : `${check.app || "Check suite"} completed`,
			url: check.url,
		};
	}
}

function listenForEvent(
	subscriptionId: string,
	timeoutSeconds: number,
	signal: AbortSignal | undefined,
	onReady: () => Promise<void>,
): Promise<CloudEvent | null> {
	const { promise, resolve, reject } = Promise.withResolvers<CloudEvent | null>();
	if (signal?.aborted) {
		reject(new Error("Cancelled"));
		return promise;
	}
	const child = spawn("gh", [
		"event", "listen", "--subscription", subscriptionId, "--timeout", `${timeoutSeconds}s`,
	], { stdio: ["ignore", "pipe", "pipe"] });
	let stdoutBuffer = "";
	let stderr = "";
	let event: CloudEvent | undefined;
	let readyChain = Promise.resolve();
	let readyError: unknown;
	let readyMessages = 0;
	const onAbort = () => child.kill("SIGTERM");
	signal?.addEventListener("abort", onAbort, { once: true });
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stdout.on("data", chunk => {
		stdoutBuffer += chunk;
		for (;;) {
			const newline = stdoutBuffer.indexOf("\n");
			if (newline < 0) break;
			const line = stdoutBuffer.slice(0, newline).trim();
			stdoutBuffer = stdoutBuffer.slice(newline + 1);
			if (line && !event) {
				try { event = JSON.parse(line) as CloudEvent; } catch { /* Keep listening for a valid event line. */ }
			}
		}
	});
	child.stderr.on("data", chunk => {
		stderr = (stderr + chunk).slice(-MAX_CAPTURE_BYTES);
		const count = stderr.split("Listening for events.").length - 1;
		if (count > readyMessages) {
			readyMessages = count;
			readyChain = readyChain.then(onReady).catch(error => {
				readyError = error;
				child.kill("SIGTERM");
			});
		}
	});
	child.on("error", error => {
		signal?.removeEventListener("abort", onAbort);
		reject(error);
	});
	child.on("close", code => {
		signal?.removeEventListener("abort", onAbort);
		void readyChain.then(() => {
			if (readyError) {
				reject(readyError);
				return;
			}
			if (signal?.aborted) {
				reject(new Error("Cancelled"));
				return;
			}
			if (code === 8) {
				resolve(null);
				return;
			}
			if (code !== 0) {
				reject(new Error(stderr.trim() || `gh event listen exited with status ${code}`));
				return;
			}
			if (!event) {
				reject(new Error("gh event listen exited without an event"));
				return;
			}
			resolve(event);
		});
	});
	return promise;
}

async function deleteSubscription(id: string, logWarning?: WarningLogger): Promise<void> {
	try {
		await runGh(["event", "subscription", "delete", id], AbortSignal.timeout(10000));
	} catch (error) {
		logWarning?.(`Could not delete GitHub event subscription ${id}: ${errorText(error)}`);
	}
}

async function waitForPrEvent(
	prInput: string,
	eventInput: readonly string[] | undefined,
	timeoutInput: number | undefined,
	signal: AbortSignal | undefined,
	onProgress?: Progress,
	logWarning?: WarningLogger,
	includeReviewFeedback = false,
): Promise<WaitResult | null> {
	const pr = normalizePrUrl(prInput);
	const events = parseEventNames(eventInput);
	const timeout = parseTimeout(timeoutInput);
	const subscription = await runGhJson<{ id: string }>([
		"event", "subscription", "create", "--resource", pr,
		"--event", events.map(name => EVENT_TYPES[name]).join(","), "--json", "id",
	], signal);
	try {
		await onProgress?.(`Listening for ${events.join(", ")} on ${pr}`);
		const event = await listenForEvent(subscription.id, timeout, signal, async () => {
			const current = await readPrState(pr, signal);
			await onProgress?.(`Connected to GitHub Event Streams.\n${formatPrState(current)}`);
		});
		if (!event) return null;
		const [current, detail] = await Promise.all([
			readPrState(pr, signal),
			readEventDetail(event, signal, includeReviewFeedback).catch(error => {
				if (signal?.aborted || !includeReviewFeedback || event.type !== EVENT_TYPES.review) throw error;
				return { summary: eventHeading(event.type), feedback: { unavailable: "review" } } satisfies EventDetail;
			}),
		]);
		const heading = eventHeading(event.type);
		const text = [
			heading,
			detail?.summary || (event.data?.conclusion ? `Conclusion: ${event.data.conclusion}` : ""),
			detail?.url,
			formatPrState(current),
		].filter(Boolean).join("\n");
		const alert = `PR #${current.number} · ${detail?.summary ?? heading}`;
		const preview = detail?.feedback?.comments?.find(comment => cleanFeedback(comment.body))?.body ?? detail?.feedback?.body;
		const notice = preview ? `${alert}\n${limitText(cleanFeedback(preview).replace(/\s+/g, " "), 200)}` : alert;
		return {
			alert,
			notice,
			text,
			watchText: formatWatchEvent(event, current, detail),
			event,
			pr: current,
		};
	} finally {
		await deleteSubscription(subscription.id, logWarning);
	}
}

function timeoutText(pr: string, timeout: number): string {
	return `No matching GitHub event for ${pr} within ${timeout} seconds.`;
}

export default function githubEventStreams(pi: ExtensionAPI) {
	const z = pi.zod;
	// A watch is UI-only. Agent-managed async jobs can deliver results to the model.
	const watches = new Map<string, { controller: AbortController; events: EventName[] }>();
	const stopAllWatches = () => {
		for (const watch of watches.values()) watch.controller.abort();
		watches.clear();
	};
	const logWarning = (text: string) => pi.logger.warn(text);

	pi.setLabel("GitHub Event Streams");

	pi.registerTool({
		name: "github_pr_wait",
		label: "Wait for GitHub PR Event",
		description: "Wait for the next GitHub pull request review, check, state, head, or merge-conflict event. Starts an omp background job when available; use wait when no other work remains. Fetches fresh PR state after each event. Does not cover PR conversation comments.",
		loadMode: "essential",
		approval: "read",
		strict: true,
		parameters: z.object({
			pr: z.string().describe("GitHub PR URL or pr://owner/repo/number"),
			events: z.array(z.enum(EVENT_NAMES)).optional().describe("Events to await: review, checks, state, head, conflict. Defaults to review, state, head, conflict."),
			timeout: z.number().optional().describe("Wait timeout in seconds, 1-86400; default 1800"),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const pr = normalizePrUrl(params.pr);
			const events = parseEventNames(params.events);
			const timeout = parseTimeout(params.timeout);
			const run = async (jobSignal: AbortSignal | undefined, progress?: Progress): Promise<string> => {
				const result = await waitForPrEvent(pr, events, timeout, jobSignal, progress, logWarning);
				return result?.text ?? timeoutText(pr, timeout);
			};
			if (ctx.startAsyncJob) {
				const jobId = ctx.startAsyncJob(
					`GitHub PR #${pr.split("/").pop()} event`,
					async ({ signal: jobSignal, reportProgress }) => run(jobSignal, reportProgress),
					{ intent: `Wait for ${events.join(", ")} on ${pr}` },
				);
				return {
					content: [{ type: "text", text: `Started GitHub event wait ${jobId} for ${pr}. Use wait when no other work remains.` }],
					details: { jobId, pr, events, timeout, transport: "github-event-stream" },
				};
			}
			const result = await waitForPrEvent(pr, events, timeout, signal, async text => {
				onUpdate?.({ content: [{ type: "text", text }], details: { pr, events } });
			}, logWarning);
			return {
				content: [{ type: "text", text: result?.text ?? timeoutText(pr, timeout) }],
				details: { pr, events, timedOut: result === null, event: result?.event, state: result?.pr },
			};
		},
	});

	pi.registerCommand("pr-watch", {
		description: "Watch a PR: /pr-watch <PR URL> [review,checks,state,head,conflict]; no arguments lists watches",
		handler: async (args, ctx) => {
			const input = args.trim();
			if (!input) {
				const rows = [...watches].map(([pr, watch]) => `${pr} — ${watch.events.join(", ")}`);
				ctx.ui.notify(rows.length ? rows.join("\n") : "No PR watches are active.", "info");
				return;
			}
			const [prInput, eventInput] = input.split(/\s+/, 2);
			const pr = normalizePrUrl(prInput);
			const events = parseEventNames(eventInput ? [eventInput] : undefined);
			if (watches.has(pr)) {
				ctx.ui.notify(`Already watching ${pr}.`, "warning");
				return;
			}
			const controller = new AbortController();
			const { signal } = controller;
			watches.set(pr, { controller, events });
			ctx.ui.notify(`Watching ${pr} for ${events.join(", ")}.`, "info");
			void (async () => {
				try {
					while (!signal.aborted) {
						const result = await waitForPrEvent(pr, events, WATCH_INTERVAL_SECONDS, signal, undefined, logWarning, true);
						if (!result || signal.aborted) continue;
						ctx.ui.notify(result.notice, "info");
						pi.sendMessage({
							customType: "github-pr-event",
							content: result.watchText,
							display: true,
							attribution: "agent",
							excludeFromContext: true,
						}, { triggerTurn: false });
						void publishTernAlert(process.env.TERN_PANE, result.alert).catch(error => {
							logWarning(`Could not send Tern notification: ${errorText(error)}`);
						});
					}
				} catch (error) {
					if (!signal.aborted) {
						ctx.ui.notify(`Stopped watching ${pr}: ${errorText(error)}`, "error");
					}
				} finally {
					if (watches.get(pr)?.controller === controller) watches.delete(pr);
				}
			})();
		},
	});

	pi.registerCommand("pr-unwatch", {
		description: "Stop a PR watch: /pr-unwatch <PR URL|all>",
		handler: async (args, ctx) => {
			const input = args.trim();
			if (input === "all") {
				stopAllWatches();
				ctx.ui.notify("Stopped all PR watches.", "info");
				return;
			}
			const pr = normalizePrUrl(input);
			const watch = watches.get(pr);
			if (!watch) {
				ctx.ui.notify(`No active watch for ${pr}.`, "warning");
				return;
			}
			watch.controller.abort();
			watches.delete(pr);
			ctx.ui.notify(`Stopped watching ${pr}.`, "info");
		},
	});

	pi.on("session_shutdown", stopAllWatches);
}

export const __testing = {
	normalizePrUrl,
	parseEventNames,
	parseTimeout,
	formatPrState,
	formatWatchEvent,
	publishTernAlert,
	reviewSummary,
	waitForPrEvent,
};

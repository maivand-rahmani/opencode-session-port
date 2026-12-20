/**
 * Deterministic synthetic OpenCode 2.0.22-shaped session history for the
 * storage measurement matrix (Phase 0, 2026-12-20).
 *
 * Why synthetic: the measurements in this lane run in a cloud workspace that
 * cannot reach the owner's live OpenCode database or real checkpoints. The
 * generator reproduces the SHAPE recorded in
 * `docs/evidence/checkpoint-compression-analysis-20261113.md` and
 * `checkpoint-retention-20261113.md` (252 sessions, ~97% child sessions holding
 * ~87% of bytes, ~90 messages per session, content mix tool 52% / reasoning
 * 35% / text 1.2% / other ~11%) and is CALIBRATED so its single-stream gzip-6
 * and Brotli-11 ratios land near the real 2.74 and 4.00. It is never a
 * substitute for a re-measurement on the real database.
 *
 * Content comes from a corpus of this repository's own source and docs (code
 * reads and prose), with seeded token-level mutation so that long-range exact
 * repeats occur at a rate comparable to the real data rather than at the rate
 * of a 5 MiB corpus copied 50 times. The mutation rate is the calibration
 * knob (`mutationRate`).
 *
 * Everything is seeded: the same options always produce the same bytes.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export interface FixtureOptions {
	/** Total project sessions (roots + children). */
	readonly sessions: number;
	/** Average serialized bytes per session (real 2026-11-13 data: ~1.03 MB). */
	readonly bytesPerSession: number;
	/** PRNG seed. */
	readonly seed: number;
	/** Probability that a corpus word is replaced by a random token (calibration knob). */
	readonly mutationRate: number;
	/** History span in days; timestamps are spread evenly over it. */
	readonly spanDays: number;
	/** Fixed "now" for the history end (ms since epoch). */
	readonly endTime: number;
}

export const DEFAULT_FIXTURE: FixtureOptions = Object.freeze({
	sessions: 252,
	bytesPerSession: 860_000,
	seed: 20261220,
	mutationRate: 0.2,
	spanDays: 60,
	endTime: Date.UTC(2026, 11, 20, 12, 0, 0),
});

export interface FixtureMessage {
	readonly [key: string]: unknown;
	readonly id: string;
	readonly type: string;
	readonly time: { readonly created: number; readonly completed?: number };
}

export interface FixtureSession {
	readonly info: { readonly [key: string]: unknown; readonly id: string; readonly parentID?: string; readonly time: { created: number; updated: number } };
	readonly messages: FixtureMessage[];
}

/* ---------------------------------------------------------------- PRNG */

/** mulberry32: small, deterministic, good enough for synthetic content. */
export function createRandom(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/* --------------------------------------------------------------- corpus */

interface Corpus {
	readonly code: string[];
	readonly prose: string[];
}

let cachedCorpus: Corpus | undefined;

function walk(directory: string, out: string[]): void {
	for (const entry of readdirSync(directory).sort()) {
		if (entry === "node_modules" || entry.startsWith(".")) continue;
		const path = join(directory, entry);
		const stats = statSync(path);
		if (stats.isDirectory()) walk(path, out);
		else out.push(path);
	}
}

/**
 * Loads the repo-local corpus once. Only files that existed on the measured
 * commit count, so the corpus (and therefore the fixture bytes) changes when
 * the repository's src/tests/scripts/docs change; the evidence records the
 * commit the matrix ran on.
 */
export function loadCorpus(repoRoot: string): Corpus {
	if (cachedCorpus !== undefined) return cachedCorpus;
	const files: string[] = [];
	for (const directory of ["src", "tests", "scripts", "docs"]) walk(join(repoRoot, directory), files);
	const code: string[] = [];
	const prose: string[] = [];
	for (const file of files) {
		if (file.includes("storage-matrix")) continue;
		const text = readFileSync(file, "utf8");
		if (/\.(ts|tsx|mjs|js|json)$/.test(file)) code.push(text);
		else if (file.endsWith(".md")) prose.push(text);
	}
	cachedCorpus = { code, prose };
	return cachedCorpus;
}

const ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_";

function randomToken(random: () => number): string {
	const length = 3 + Math.floor(random() * 9);
	let token = "";
	for (let index = 0; index < length; index++) token += ALPHABET[Math.floor(random() * ALPHABET.length)];
	return token;
}

/** Takes a random slice of about `bytes` characters and mutates words at `rate`. */
function slice(random: () => number, pool: readonly string[], bytes: number, rate: number): string {
	let out = "";
	while (out.length < bytes) {
		const source = pool[Math.floor(random() * pool.length)]!;
		const start = Math.floor(random() * Math.max(1, source.length - 1));
		out += source.slice(start, start + (bytes - out.length));
	}
	if (rate <= 0) return out;
	return out.replace(/[A-Za-z_][A-Za-z0-9_]{2,}/g, (word) => (random() < rate ? randomToken(random) : word));
}

/** Reasoning-like prose: prose corpus words, shuffled in short runs, then mutated. */
function reasoning(random: () => number, corpus: Corpus, bytes: number, rate: number): string {
	const base = slice(random, corpus.prose, bytes, 0);
	const sentences = base.split(/(?<=[.!?])\s+/);
	for (let index = sentences.length - 1; index > 0; index--) {
		if (random() < 0.5) {
			const swap = Math.floor(random() * (index + 1));
			[sentences[index], sentences[swap]] = [sentences[swap]!, sentences[index]!];
		}
	}
	const joined = sentences.join(" ");
	return joined.replace(/[A-Za-z_][A-Za-z0-9_]{2,}/g, (word) => (random() < rate * 1.6 ? randomToken(random) : word));
}

/**
 * Tool output in the host's shapes: `read` returns line-numbered file text
 * (`00042| ...`), `grep`/`glob` return path-prefixed match lines, other tools
 * return raw text. The line prefixes are the main source of short-range
 * redundancy that gzip's 32 KiB window can exploit.
 */
function toolOutput(random: () => number, corpus: Corpus, name: string, bytes: number, rate: number): string {
	const body = slice(random, corpus.code, bytes, rate);
	if (name === "read") {
		const first = 1 + Math.floor(random() * 400);
		return `<file>\n${body
			.split("\n")
			.map((line, index) => `${String(first + index).padStart(5, "0")}| ${line}`)
			.join("\n")}\n</file>`;
	}
	if (name === "grep" || name === "glob") {
		const file = `src/${randomToken(random)}/${randomToken(random)}.ts`;
		return body
			.split("\n")
			.map((line, index) => `${file}:${index + 1}: ${line}`)
			.join("\n");
	}
	return body;
}

/* --------------------------------------------------------------- shape */

const TOOL_NAMES = ["read", "bash", "grep", "edit", "glob", "write", "task", "webfetch"] as const;

function hexId(random: () => number, prefix: string, length = 26): string {
	let id = prefix;
	for (let index = 0; index < length; index++) id += ALPHABET[Math.floor(random() * 62)];
	return id;
}

export interface Fixture {
	readonly projectID: string;
	readonly plans: readonly SessionPlan[];
	readonly options: FixtureOptions;
	/** Deterministically builds one session; nothing is cached. */
	materialize(index: number): FixtureSession;
}

/**
 * Plans the fixture without building message content. Roots are ~2.8% of
 * sessions and hold ~13% of bytes; children hold the rest. Each root has
 * occasional compaction messages, and the latest lands so that roughly 5% of
 * child sessions are created after it, matching the measured since-compaction
 * reduction (248 -> 13.6 MiB). Sessions are built on demand by `materialize`
 * from a per-session seed, so a 2,000-session fixture never sits in memory
 * and the pipeline's own memory is what gets measured.
 */
export function generateFixture(repoRoot: string, options: FixtureOptions = DEFAULT_FIXTURE): Fixture {
	const random = createRandom(options.seed);
	const corpus = loadCorpus(repoRoot);
	const projectID = "prj_synthetic_storage_matrix";
	const rootCount = Math.max(2, Math.round(options.sessions * 0.028));
	const childCount = options.sessions - rootCount;
	const totalBytes = options.sessions * options.bytesPerSession;
	const rootBytes = (totalBytes * 0.13) / rootCount;
	const childBytes = childCount > 0 ? (totalBytes * 0.87) / childCount : 0;
	const spanMs = options.spanDays * 86_400_000;
	const start = options.endTime - spanMs;
	const plans: SessionPlan[] = [];
	const rootIDs: string[] = [];
	for (let index = 0; index < rootCount; index++) {
		const id = hexId(random, "ses_");
		rootIDs.push(id);
		plans.push({
			id,
			projectID,
			created: start + Math.floor((index / rootCount) * spanMs * 0.3),
			end: options.endTime - Math.floor(random() * 3_600_000),
			targetBytes: rootBytes,
			compactions: true,
			seed: Math.floor(random() * 2 ** 31),
		});
	}
	for (let index = 0; index < childCount; index++) {
		const created = start + Math.floor(((index + 0.5) / childCount) * spanMs);
		const duration = 600_000 + Math.floor(random() * 7_200_000);
		plans.push({
			id: hexId(random, "ses_"),
			projectID,
			parentID: rootIDs[Math.floor(random() * rootIDs.length)]!,
			created,
			end: Math.min(options.endTime, created + duration),
			targetBytes: childBytes * (0.4 + random() * 1.2),
			compactions: false,
			seed: Math.floor(random() * 2 ** 31),
		});
	}
	return {
		projectID,
		plans,
		options,
		materialize: (index) => buildSession(createRandom(plans[index]!.seed), corpus, options, plans[index]!),
	};
}

export interface SessionPlan {
	readonly seed: number;
	readonly id: string;
	readonly projectID: string;
	readonly parentID?: string;
	readonly created: number;
	readonly end: number;
	readonly targetBytes: number;
	readonly compactions: boolean;
}

function buildSession(random: () => number, corpus: Corpus, options: FixtureOptions, plan: SessionPlan): FixtureSession {
	const messages: FixtureMessage[] = [];
	const rate = options.mutationRate;
	// ~1.03 MB per ~90 messages => ~11.4 KB per message on average; a turn is user + assistant.
	const turnBytes = 22_800;
	const turns = Math.max(1, Math.round(plan.targetBytes / turnBytes));
	const step = Math.max(1, Math.floor((plan.end - plan.created) / (turns * 2 + 1)));
	let clock = plan.created;
	const spanMs = options.spanDays * 86_400_000;
	// Latest compaction across roots ~ at 95% of the span so ~5% of children come after it.
	const compactionAt = options.endTime - spanMs * 0.05;
	let compactedLate = false;
	for (let turn = 0; turn < turns; turn++) {
		clock += step;
		messages.push({
			id: hexId(random, "msg_"),
			type: "user",
			text: slice(random, corpus.prose, 120 + Math.floor(random() * 500), rate),
			time: { created: clock },
		});
		clock += step;
		const content: unknown[] = [];
		const reasoningBytes = Math.floor(turnBytes * 0.35 * (0.3 + random() * 1.4));
		content.push({ type: "reasoning", text: reasoning(random, corpus, reasoningBytes, rate), time: { created: clock - step + 5, completed: clock - 5 } });
		const toolCalls = 1 + Math.floor(random() * 3);
		for (let call = 0; call < toolCalls; call++) {
			const name = TOOL_NAMES[Math.floor(random() * TOOL_NAMES.length)]!;
			const toolBytes = Math.floor((turnBytes * 0.52 * (0.2 + random() * 1.6)) / toolCalls);
			const output = toolOutput(random, corpus, name, toolBytes, rate);
			content.push({
				type: "tool",
				id: hexId(random, "call_", 24),
				name,
				executed: true,
				state: {
					status: "completed",
					input: name === "bash" ? { command: slice(random, corpus.code, 60, rate) } : { path: `src/${randomToken(random)}/${randomToken(random)}.ts` },
					content: [{ type: "text", text: output }],
					// The host keeps a short preview and structured counters beside the output.
					metadata: {
						bytes: output.length,
						lines: output.split("\n").length,
						truncated: false,
						preview: output.slice(0, 600),
						diagnostics: [],
						exit: name === "bash" ? 0 : null,
					},
					time: { start: clock - step + 10, end: clock - 10 },
				},
			});
		}
		content.push({ type: "text", text: slice(random, corpus.prose, 80 + Math.floor(random() * 420), rate) });
		messages.push({
			id: hexId(random, "msg_"),
			type: "assistant",
			agent: plan.parentID === undefined ? "build" : "general",
			model: { id: "claude-sonnet", providerID: "anthropic", variant: "default" },
			content,
			finish: "tool-calls",
			cost: Math.round(random() * 10_000) / 100_000,
			tokens: {
				input: Math.floor(random() * 90_000),
				output: Math.floor(random() * 4_000),
				reasoning: Math.floor(random() * 3_000),
				cache: { read: Math.floor(random() * 80_000), write: Math.floor(random() * 9_000) },
			},
			snapshot: { start: hexId(random, "", 40), end: hexId(random, "", 40), files: [`src/${randomToken(random)}.ts`, `tests/${randomToken(random)}.test.ts`] },
			summary: {
				diffs: Array.from({ length: 1 + Math.floor(random() * 4) }, () => ({
					file: `src/${randomToken(random)}/${randomToken(random)}.ts`,
					additions: Math.floor(random() * 120),
					deletions: Math.floor(random() * 60),
					status: random() < 0.8 ? "modified" : "added",
				})),
			},
			path: { cwd: "/workspace/project", root: "/workspace/project" },
			time: { created: clock - step + 1, completed: clock },
		});
		if (plan.compactions) {
			const lateCompaction = !compactedLate && clock >= compactionAt;
			if (lateCompaction || random() < 0.01) {
				compactedLate ||= lateCompaction;
				messages.push({
					id: hexId(random, "msg_"),
					type: "compaction",
					status: "completed",
					summary: slice(random, corpus.prose, 1_500, rate),
					time: { created: clock + 1, completed: clock + 2 },
				});
				clock += 3;
			}
		}
	}
	const last = messages[messages.length - 1]!;
	const info = {
		id: plan.id,
		projectID: plan.projectID,
		...(plan.parentID !== undefined ? { parentID: plan.parentID } : {}),
		slug: randomToken(random),
		title: slice(random, corpus.prose, 40, 0).replace(/\s+/g, " ").trim(),
		version: "2.0.22",
		location: { directory: "/workspace/project" },
		cost: 0,
		tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
		time: { created: plan.created, updated: (last.time.completed ?? last.time.created) as number },
	};
	return { info, messages };
}

/* ------------------------------------------------------------ fake port */

/** Applies a creation cutoff to one built session (history as it stood at `cutoff`). */
export function sessionAt(session: FixtureSession, cutoff: number): FixtureSession {
	if (cutoff === Number.POSITIVE_INFINITY) return session;
	const messages = session.messages.filter(
		(message) => message.time.created <= cutoff && (message.time.completed ?? message.time.created) <= cutoff,
	);
	const last = messages[messages.length - 1];
	const updated = last === undefined ? session.info.time.created : ((last.time.completed ?? last.time.created) as number);
	return { info: { ...session.info, time: { ...session.info.time, updated } }, messages };
}

/**
 * A `SessionDependencyReadPort` over the fixture with the host's page
 * envelopes (`{ data, cursor: { next } }`). Session infos are built once
 * (cheap); messages are rebuilt for the session being paged and only that
 * one session is held, so the fake host stays small. `cutoff` simulates the
 * history at an earlier time.
 */
export function createFixturePort(fixture: Fixture, cutoff = Number.POSITIVE_INFINITY) {
	const indexes = fixture.plans
		.map((plan, index) => ({ plan, index }))
		.filter(({ plan }) => plan.created <= cutoff)
		.map(({ index }) => index);
	let current: { index: number; session: FixtureSession } | undefined;
	const build = (index: number): FixtureSession => {
		if (current?.index !== index) current = { index, session: sessionAt(fixture.materialize(index), cutoff) };
		return current.session;
	};
	const infos = new Map<string, { index: number; info: FixtureSession["info"] }>();
	const orderedIDs: string[] = [];
	for (const index of indexes) {
		const info = build(index).info;
		infos.set(info.id, { index, info });
		orderedIDs.push(info.id);
	}
	current = undefined;
	return {
		sessionCount: orderedIDs.length,
		async listSessions(request: { project: string; limit: number; cursor?: string }) {
			const offset = request.cursor === undefined ? 0 : Number(request.cursor);
			const data = orderedIDs.slice(offset, offset + request.limit).map((id) => infos.get(id)!.info);
			const next = offset + request.limit < orderedIDs.length ? String(offset + request.limit) : null;
			return { data, cursor: { next } };
		},
		async listMessages(request: { sessionID: string; limit: number; cursor?: string }) {
			const entry = infos.get(request.sessionID);
			if (entry === undefined) throw new Error("unknown session");
			const messages = build(entry.index).messages;
			const offset = "cursor" in request && request.cursor !== undefined ? Number(request.cursor) : 0;
			const data = messages.slice(offset, offset + request.limit);
			const next = offset + request.limit < messages.length ? String(offset + request.limit) : null;
			return { data, cursor: { next } };
		},
		async getSession(sessionID: string) {
			const entry = infos.get(sessionID);
			if (entry === undefined) throw new Error("unknown session");
			return entry.info;
		},
	};
}

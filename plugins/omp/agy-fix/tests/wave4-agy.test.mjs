import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { AGY_CHECKPOINT_STEP_TYPE, createAgyCompactionLimitTracker } from "../src/agy-limits.mjs";
import {
	boundedMessageTexts,
	canResumeMapped,
	createAnchor,
	extractPendingToolCallId,
	hasMutatedLivePrefix,
	hasThinkingBlock,
	makeSentinelMessage,
	prefixMatchesAnchor,
	snapshotTranscript,
	stripStaleCheckpointsAfter,
} from "../src/anchor-state.mjs";
import {
	createGeminiDirResolver,
	findLastAgyConversationId,
	findValidNativeRestore,
	hasNativeCheckpoint,
	isFallbackableReplayError,
	isXmlDialectDefaultEnabled,
} from "../src/checkpoint-verifier.mjs";
import { blocksTotalBytes } from "../src/chunker.mjs";
import {
	SYSTEM_CLOSE,
	SYSTEM_OPEN,
	SYSTEM_SEP,
	createDemoter,
	createSystemPromptRegistry,
	systemBlockBytes,
} from "../src/demoter.mjs";
import {
	ACCOUNT_DISABLED_NOTICE,
	AGENT_NAME,
	BRIDGE_AGENT_MD,
	ChunkIngestError,
	ForkFallbackError,
	RestoreFallbackError,
	attachSystemToFinalBlocks,
	ensureBridgeAgentDefinition,
	makeAccountDisabledError,
	resolveRealAgyBinary,
	sendIngestChunk,
} from "../src/ingest.mjs";
import { installOmpHooks } from "../src/omp-hooks.mjs";
import * as patchModule from "../src/patch.mjs";
import {
	MAX_KNOWN_SENTINELS,
	PROACTIVE_REINJECT_MARGIN_TOKENS,
	USAGE_DROP_MIN_PREVIOUS_TOKENS,
	USAGE_DROP_RATIO,
	createSessionToolsTracker,
} from "../src/session-tools-tracker.mjs";
import * as transportModule from "../src/transport.mjs";

const [{ transcriptDigest }, { conversationStorePath, readConversationCheckpoint }, { stableStringifyJson }] =
	await Promise.all([
		import("@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile"),
		import("@oh-my-pi/pi-ai/providers/antigravity-cli/conversation-store"),
		import("@oh-my-pi/pi-utils"),
	]);

const INBAND_TOOLS_HEADER =
	"# Tools\n\nYou may call one or more functions to assist with the user query.\nTool calls are emitted as text using the exact syntax below, not as native provider tool messages.";

const tempDirs = [];
afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		try {
			fs.rmSync(dir, { recursive: true, force: true });
		} catch {}
	}
});

function makeTempDir(prefix = "agy-wave4-") {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeInbandSystem(toolLabel) {
	return [
		"Custom plugin note.",
		INBAND_TOOLS_HEADER,
		`<tools>\n{"name":"${toolLabel}"}\n</tools>`,
	].join("\n\n");
}

function encodeVarint(value) {
	const bytes = [];
	let v = value;
	while (v >= 0x80) {
		bytes.push((v & 0x7f) | 0x80);
		v = Math.floor(v / 128);
	}
	bytes.push(v & 0x7f);
	return Uint8Array.from(bytes);
}

function pbVarint(fieldNum, value) {
	return Buffer.concat([encodeVarint(fieldNum * 8), encodeVarint(value)]);
}

function pbBytes(fieldNum, buf) {
	return Buffer.concat([encodeVarint(fieldNum * 8 + 2), encodeVarint(buf.length), buf]);
}

function encodeGenMetadata({ usedTokens, maxTokenLimit }) {
	const m10 = Buffer.concat([
		...(usedTokens !== undefined ? [pbVarint(1, usedTokens)] : []),
		...(maxTokenLimit !== undefined ? [pbVarint(4, maxTokenLimit)] : []),
	]);
	const m9 = pbBytes(10, m10);
	const f1 = Buffer.concat([pbVarint(3, 1535), pbBytes(9, m9)]);
	return pbBytes(1, f1);
}

function writeAgySqliteFixture(storePath, { conversationId = "conv-1", steps = [], genMetadatas = [] } = {}) {
	fs.mkdirSync(path.dirname(storePath), { recursive: true });
	const db = new Database(storePath, { create: true });
	try {
		db.run("CREATE TABLE IF NOT EXISTS trajectory_meta (trajectory_id TEXT PRIMARY KEY, cascade_id TEXT)");
		db.run("CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, step_payload BLOB)");
		db.run("CREATE TABLE IF NOT EXISTS parent_references (idx INTEGER PRIMARY KEY, parent_idx INTEGER)");
		db.run("CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER DEFAULT 0)");
		db.run("CREATE TABLE IF NOT EXISTS executor_metadata (idx INTEGER PRIMARY KEY, data BLOB)");
		db.run("INSERT OR REPLACE INTO trajectory_meta (trajectory_id, cascade_id) VALUES (?, ?)", [
			conversationId,
			conversationId,
		]);
		for (const step of steps) {
			db.run("INSERT OR REPLACE INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)", [
				step.idx,
				step.stepType ?? 1,
				Buffer.from(step.payload ?? "", "utf8"),
			]);
			db.run("INSERT OR REPLACE INTO parent_references (idx, parent_idx) VALUES (?, ?)", [step.idx, 0]);
		}
		for (const gen of genMetadatas) {
			const blob = encodeGenMetadata(gen);
			db.run("INSERT OR REPLACE INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)", [
				gen.idx,
				blob,
				blob.length,
			]);
		}
		db.run("INSERT OR REPLACE INTO executor_metadata (idx, data) VALUES (0, X'01')");
	} finally {
		db.close();
	}
	return storePath;
}

const AGY_MODEL = { id: "gemini-4-neon", provider: "antigravity-cli", api: "antigravity-acp" };
const OTHER_MODEL = { id: "gpt-5", provider: "openai", api: "openai-responses" };

// ---------------------------------------------------------------------------
// 1. ingest.mjs — errors, binary resolution, bridge agent, chunk merging, sendIngestChunk
// ---------------------------------------------------------------------------
describe("Wave 4 agy-fix: ingest.mjs", () => {
	test("custom error classes and makeAccountDisabledError contract table", () => {
		class FakeProviderHttpError extends Error {
			constructor(message, status, opts) {
				super(message);
				this.name = "FakeProviderHttpError";
				this.status = status;
				this.code = opts?.code;
			}
		}

		const rootCause = new Error("root-cause");
		for (const [Ctor, expectedName] of [
			[ForkFallbackError, "ForkFallbackError"],
			[RestoreFallbackError, "RestoreFallbackError"],
			[ChunkIngestError, "ChunkIngestError"],
		]) {
			const plain = new Ctor("msg");
			expect(plain).toBeInstanceOf(Error);
			expect(plain.name).toBe(expectedName);
			expect(plain.cause).toBeUndefined();
			const wrapped = new Ctor("msg2", rootCause);
			expect(wrapped.cause).toBe(rootCause);
		}

		const withCtor = makeAccountDisabledError("  ToS banned  ", FakeProviderHttpError);
		expect(withCtor).toBeInstanceOf(FakeProviderHttpError);
		expect(withCtor.status).toBe(403);
		expect(withCtor.code).toBe("ACCOUNT_DISABLED");
		expect(withCtor.message).toBe("Antigravity CLI account disabled (403): ToS banned");

		const fallback = makeAccountDisabledError(null, null);
		expect(fallback).toBeInstanceOf(Error);
		expect(fallback.name).toBe("ProviderHttpError");
		expect(fallback.status).toBe(403);
		expect(fallback.code).toBe("ACCOUNT_DISABLED");
		expect(fallback.message).toContain("This service has been disabled in this account");

		expect(
			ACCOUNT_DISABLED_NOTICE.test("⚠ This service has been disabled in this account for violation of Terms of Service."),
		).toBe(true);
		expect(
			ACCOUNT_DISABLED_NOTICE.test("  ⚠️   this service has been disabled in this account for violation of terms of service"),
		).toBe(true);
		expect(ACCOUNT_DISABLED_NOTICE.test("Normal response discussing Terms of Service")).toBe(false);
	});

	test("attachSystemToFinalBlocks places <developer> on finalBlocks within byte limit, preserves immutability, and splits overflow into prefixChunks", () => {
		const budget = 10_000;
		const smallSystem = "plugin-rule-alpha";
		const sysBytes = systemBlockBytes(smallSystem);
		const exactFinalText = "x".repeat(budget - sysBytes - 2);
		const overflowFinalText = "x".repeat(budget - sysBytes + 200);

		const prefix = [[{ type: "text", text: "history-chunk-0" }]];
		const exactFinal = [{ type: "text", text: exactFinalText }];
		const prefixSnap = structuredClone(prefix);
		const mergedExact = attachSystemToFinalBlocks(prefix, exactFinal, smallSystem, budget, budget);
		// Exact fit: `<developer>` goes onto `finalBlocks` (NOT prefixChunks[0]), without mutating inputs.
		expect(prefix).toEqual(prefixSnap);
		expect(mergedExact.prefixChunks).toHaveLength(1);
		expect(mergedExact.prefixChunks[0][0].text).toBe("history-chunk-0");
		expect(mergedExact.finalBlocks[0].text).toBe(
			`${SYSTEM_OPEN}\n${smallSystem}\n${SYSTEM_CLOSE}${SYSTEM_SEP}${exactFinalText}`,
		);
		expect(blocksTotalBytes(mergedExact.finalBlocks)).toBeLessThanOrEqual(budget);

		// Overflow: splits leading portion of `finalBlocks` into `prefixChunks` so `<developer>` STILL lands on `finalBlocks` <= budget!
		const overflowFinal = [{ type: "text", text: overflowFinalText }];
		const separated = attachSystemToFinalBlocks(prefix, overflowFinal, smallSystem, budget, budget);
		expect(separated.prefixChunks.length).toBeGreaterThanOrEqual(2);
		expect(separated.prefixChunks[0][0].text).toBe("history-chunk-0");
		expect(separated.finalBlocks[0].text).toContain(`${SYSTEM_OPEN}\n${smallSystem}\n${SYSTEM_CLOSE}`);
		expect(blocksTotalBytes(separated.finalBlocks)).toBeLessThanOrEqual(budget);
		for (const c of separated.prefixChunks) {
			expect(blocksTotalBytes(c)).toBeLessThanOrEqual(budget);
		}

		// Oversized system prompt (> budget) splits cleanly without exceeding budget.
		const hugeSystem = Array.from({ length: 400 }, (_, i) => `line-${String(i).padStart(4, "0")}-${"z".repeat(40)}`).join("\n");
		const hugeRes = attachSystemToFinalBlocks(prefix, [{ type: "text", text: "payload" }], hugeSystem, budget, budget);
		expect(hugeRes.prefixChunks.length).toBeGreaterThan(2);
		for (const chunk of [...hugeRes.prefixChunks, hugeRes.finalBlocks]) {
			expect(blocksTotalBytes(chunk)).toBeLessThanOrEqual(budget);
		}

		// Degenerate inputs: empty systemText preserves inputs unchanged.
		const unchanged = attachSystemToFinalBlocks(prefix, exactFinal, "", budget, budget);
		expect(unchanged.prefixChunks).toEqual(prefix);
		expect(unchanged.finalBlocks).toEqual(exactFinal);
	});

	test("resolveRealAgyBinary combinatorial table (external agy-shim bypass vs custom path vs demoter off)", async () => {
		const geminiDir = "/tmp/agy-home/gemini";
		const cases = [
			{
				label: "unset PI_AGY_PATH delegates to resolveAgyBinary",
				env: {},
				expected: "resolved-default",
				calls: { resolve: 1, install: 0 },
			},
			{
				label: "agy-shim + AGY_SHIM_REAL bypasses shim directly",
				env: { PI_AGY_PATH: "/opt/bin/agy-shim", AGY_SHIM_REAL: " /opt/real/agy " },
				expected: "/opt/real/agy",
				calls: { resolve: 0, install: 0 },
			},
			{
				label: "agy-shim.exe without AGY_SHIM_REAL installs managed binary in sibling bin",
				env: { PI_AGY_PATH: "/opt/bin/AGY-SHIM.EXE" },
				expected: `installed:${path.posix.join(path.posix.dirname(geminiDir), "bin")}`,
				calls: { resolve: 0, install: 1 },
			},
			{
				label: "agy-shim with demoter disabled keeps resolveAgyBinary",
				env: { PI_AGY_PATH: "/opt/bin/agy-shim", AGY_FIX_DEMOTE_SYSTEM: "0", AGY_SHIM_REAL: "/opt/real/agy" },
				expected: "resolved-default",
				calls: { resolve: 1, install: 0 },
			},
			{
				label: "custom non-shim PI_AGY_PATH delegates verbatim to resolveAgyBinary",
				env: { PI_AGY_PATH: "/usr/local/bin/my-agy-wrapper", AGY_SHIM_REAL: "/opt/real/agy" },
				expected: "resolved-default",
				calls: { resolve: 1, install: 0 },
			},
		];

		for (const row of cases) {
			let resolveCalls = 0;
			let installCalls = 0;
			const actual = await resolveRealAgyBinary(
				{
					resolveAgyBinary: async () => {
						resolveCalls += 1;
						return "resolved-default";
					},
					ensureAgyInstalled: async (binDir) => {
						installCalls += 1;
						return `installed:${binDir}`;
					},
					agyGeminiDir: () => geminiDir,
				},
				row.env,
			);
			expect(actual, row.label).toBe(row.expected);
			expect({ resolve: resolveCalls, install: installCalls }, row.label).toEqual(row.calls);
		}
	});

	test("ensureBridgeAgentDefinition creates, keeps idempotently, and repairs tampered bridge agent file", async () => {
		const dir = makeTempDir("agy-bridge-");
		const target = path.join(dir, "config", "agents", `${AGENT_NAME}.md`);

		await ensureBridgeAgentDefinition(dir);
		expect(fs.readFileSync(target, "utf8")).toBe(BRIDGE_AGENT_MD);

		// Repair corrupted content on subsequent run.
		fs.writeFileSync(target, "tampered-content", "utf8");
		await ensureBridgeAgentDefinition(dir);
		expect(fs.readFileSync(target, "utf8")).toBe(BRIDGE_AGENT_MD);
	});

	test("sendIngestChunk adversarial matrix: pre-aborted, cancelled ok, non-cancelled, leaked output, ToS 403, timeout", async () => {
		class FakeHttpError extends Error {
			constructor(message, status, opts) {
				super(message);
				this.status = status;
				this.code = opts?.code;
			}
		}

		const scenarios = [
			{
				name: "pre-aborted signal never invokes prompt or beginIngest",
				preAborted: true,
				behavior: async () => ({ stopReason: "cancelled" }),
				expectError: { instance: ChunkIngestError, match: /aborted before send/i },
				expectPrompts: 0,
				expectBegin: 0,
			},
			{
				name: "happy cancelled chunk with zero output settles cleanly and closes ingest",
				behavior: async (_conn, _ctrl, waitCancel) => {
					await waitCancel;
					return { stopReason: "cancelled" };
				},
				expectOk: { stopReason: "cancelled" },
				expectPrompts: 1,
				expectBegin: 1,
			},
			{
				name: "non-cancelled stopReason fails with ChunkIngestError",
				behavior: async () => ({ stopReason: "end_turn" }),
				expectError: { instance: ChunkIngestError, match: /Expected cancelled stopReason/i },
				expectPrompts: 1,
				expectBegin: 1,
			},
			{
				name: "assistant output emitted during ingest fails even when stopReason is cancelled",
				behavior: async (_conn, ctrl) => {
					ctrl.noteIngestUpdate({
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: "leaked reply" },
					});
					return { stopReason: "cancelled" };
				},
				expectError: { instance: ChunkIngestError, match: /Unexpected assistant output/i },
				expectPrompts: 1,
				expectBegin: 1,
			},
			{
				name: "ToS disabled notice during ingest surfaces 403 ACCOUNT_DISABLED instead of ChunkIngestError",
				behavior: async (_conn, ctrl) => {
					ctrl.noteIngestUpdate({
						sessionUpdate: "agent_message_chunk",
						content: {
							type: "text",
							text: "⚠️ This service has been disabled in this account for violation of Terms of Service.",
						},
					});
					return { stopReason: "cancelled" };
				},
				expectError: { instance: FakeHttpError, status: 403, code: "ACCOUNT_DISABLED" },
				expectPrompts: 1,
				expectBegin: 1,
			},
			{
				name: "stalled prompt rejects on timeoutMs and issues cancel without leaking ingest state",
				timeoutMs: 40,
				behavior: async () => new Promise(() => {}),
				expectError: { instance: ChunkIngestError, match: /timed out/i },
				expectPrompts: 1,
				expectBegin: 1,
			},
		];

		for (const row of scenarios) {
			const controller = transportModule.createTransportController();
			const origBegin = controller.beginIngest.bind(controller);
			const origEnd = controller.endIngest.bind(controller);
			let beginCount = 0;
			let endCount = 0;
			controller.beginIngest = (...args) => {
				beginCount += 1;
				return origBegin(...args);
			};
			controller.endIngest = (...args) => {
				endCount += 1;
				return origEnd(...args);
			};

			const ac = new AbortController();
			if (row.preAborted) ac.abort();

			let promptCalls = 0;
			let cancelCalls = 0;
			const cancelDeferred = Promise.withResolvers();
			const rawConnection = {
				async prompt() {
					promptCalls += 1;
					return await row.behavior(rawConnection, controller, cancelDeferred.promise);
				},
				async cancel() {
					cancelCalls += 1;
					cancelDeferred.resolve();
				},
			};

			const run = sendIngestChunk(rawConnection, "sess-1", [{ type: "text", text: "chunk" }], controller, {
				initialDelayMs: 5,
				retryMs: 5,
				timeoutMs: row.timeoutMs ?? 500,
				signal: ac.signal,
				transportId: Symbol("t"),
				ProviderHttpError: FakeHttpError,
			});

			if (row.expectOk) {
				const res = await run;
				expect(res, row.name).toEqual(row.expectOk);
				expect(cancelCalls, row.name).toBeGreaterThanOrEqual(1);
			} else {
				let caught = null;
				try {
					await run;
				} catch (err) {
					caught = err;
				}
				expect(caught, row.name).toBeInstanceOf(row.expectError.instance);
				if (row.expectError.match) expect(caught.message, row.name).toMatch(row.expectError.match);
				if (row.expectError.status) expect(caught.status, row.name).toBe(row.expectError.status);
				if (row.expectError.code) expect(caught.code, row.name).toBe(row.expectError.code);
			}

			expect(promptCalls, row.name).toBe(row.expectPrompts);
			expect(beginCount, row.name).toBe(row.expectBegin);
			expect(endCount, row.name).toBe(row.expectBegin);
			expect(controller.isIngesting(), row.name).toBe(false);
		}
	});
});

// ---------------------------------------------------------------------------
// 2. session-tools-tracker.mjs — all 4 re-injection triggers + 64-entry LRU bound
// ---------------------------------------------------------------------------
describe("Wave 4 agy-fix: session-tools-tracker.mjs", () => {
	test("exports expected tuning constants", () => {
		expect(MAX_KNOWN_SENTINELS).toBe(64);
		expect(PROACTIVE_REINJECT_MARGIN_TOKENS).toBe(24_576);
		expect(USAGE_DROP_MIN_PREVIOUS_TOKENS).toBe(100_000);
		expect(USAGE_DROP_RATIO).toBe(0.5);
	});

	test("Path 0 (dynamic toolset change): re-injects once on hash change and stays quiet until next mutation", () => {
		const demoter = createDemoter({ enabled: true });
		const tracker = createSessionToolsTracker({ demoter });
		const sysA = makeInbandSystem("tool_alpha");
		const sysB = makeInbandSystem("tool_beta");

		tracker.recordSessionSystem("s-dyn", sysA, { injectedNow: true });
		expect(tracker.consumeReinjectSystem("s-dyn", [{ type: "text", text: "hi" }])).toBeNull();

		// Updating the session system without `injectedNow` changes `toolsHash` relative to `lastInjectedToolsHash`.
		tracker.recordSessionSystem("s-dyn", sysB);
		expect(tracker.consumeReinjectSystem("s-dyn", [{ type: "text", text: "hi" }])).toBe(sysB);
		// Second turn with unchanged toolset must NOT re-inject.
		expect(tracker.consumeReinjectSystem("s-dyn", [{ type: "text", text: "hi again" }])).toBeNull();

		// When demoter is disabled, re-injection is always suppressed.
		const offTracker = createSessionToolsTracker({ demoter: createDemoter({ enabled: false }) });
		offTracker.recordSessionSystem("s-off", sysA, { injectedNow: true });
		offTracker.recordSessionSystem("s-off", sysB);
		expect(offTracker.consumeReinjectSystem("s-off", [])).toBeNull();
	});

	test("Path 1 (SQLite CORTEX_STEP_TYPE_CHECKPOINT): re-injects once per checkpoint and advances lastInjectedStepIdx", () => {
		const dir = makeTempDir("agy-ckpt-");
		const storePath = path.join(dir, "conv-ckpt.pb");
		writeAgySqliteFixture(storePath, {
			conversationId: "conv-ckpt",
			steps: [
				{ idx: 0, stepType: 1 },
				{ idx: 1, stepType: 2 },
			],
		});

		const demoter = createDemoter({ enabled: true });
		const tracker = createSessionToolsTracker({
			demoter,
			resolveStorePath: (sid) => (sid === "conv-ckpt" ? storePath : null),
		});
		const sys = makeInbandSystem("bash");
		tracker.recordSessionSystem("conv-ckpt", sys, { injectedNow: true });

		// No checkpoint step yet -> no reinjection.
		expect(tracker.consumeReinjectSystem("conv-ckpt", [])).toBeNull();

		// Insert a real SQLite checkpoint step (step_type = 23).
		const db = new Database(storePath);
		try {
			db.run("INSERT INTO steps (idx, step_type, step_payload) VALUES (5, ?, X'')", [AGY_CHECKPOINT_STEP_TYPE]);
			db.run("INSERT INTO steps (idx, step_type, step_payload) VALUES (6, 1, X'')");
		} finally {
			db.close();
		}

		// Must trigger once and advance lastInjectedStepIdx past step 6.
		expect(tracker.consumeReinjectSystem("conv-ckpt", [])).toBe(sys);
		expect(tracker.consumeReinjectSystem("conv-ckpt", [])).toBeNull();

		// A later checkpoint at idx 9 must trigger again.
		const db2 = new Database(storePath);
		try {
			db2.run("INSERT INTO steps (idx, step_type, step_payload) VALUES (9, ?, X'')", [AGY_CHECKPOINT_STEP_TYPE]);
		} finally {
			db2.close();
		}
		expect(tracker.consumeReinjectSystem("conv-ckpt", [])).toBe(sys);
		expect(tracker.consumeReinjectSystem("conv-ckpt", [])).toBeNull();
	});

	test("Path 2 (ACP usage_update drop): enforces threshold (>= 100k and < 0.5x) and resets flag after one injection", () => {
		const demoter = createDemoter({ enabled: true });
		const tracker = createSessionToolsTracker({ demoter });
		const sys = makeInbandSystem("read");

		// Sub-threshold drop (90k -> 20k) must NOT trigger.
		tracker.recordSessionSystem("s-small", sys, { injectedNow: true });
		tracker.noteUsageUpdate("s-small", 90_000);
		tracker.noteUsageUpdate("s-small", 20_000);
		expect(tracker.consumeReinjectSystem("s-small", [])).toBeNull();

		// Boundary ratio (150k -> 75k === 0.5x, NOT strictly < 0.5x) must NOT trigger.
		tracker.recordSessionSystem("s-half", sys, { injectedNow: true });
		tracker.noteUsageUpdate("s-half", 150_000);
		tracker.noteUsageUpdate("s-half", 75_000);
		expect(tracker.consumeReinjectSystem("s-half", [])).toBeNull();

		// Genuine compaction drop (150k -> 50k < 0.5x) triggers exactly once.
		tracker.recordSessionSystem("s-drop", sys, { injectedNow: true });
		tracker.noteUsageUpdate("s-drop", 150_000);
		tracker.noteUsageUpdate("s-drop", 50_000);
		expect(tracker.consumeReinjectSystem("s-drop", [])).toBe(sys);
		expect(tracker.consumeReinjectSystem("s-drop", [])).toBeNull();
	});

	test("Path 3 (proactive near max_token_limit): triggers at limit - 24576 and deduplicates at same token watermark", () => {
		const demoter = createDemoter({ enabled: true });
		const tracker = createSessionToolsTracker({ demoter });
		const sys = makeInbandSystem("edit");

		tracker.recordSessionSystem("s-limit", sys, { injectedNow: true });
		tracker.noteSessionLimit("s-limit", 100_000);
		tracker.noteUsageUpdate("s-limit", 74_000);

		// 74_000 + ceil((300 + 2) / 3) = 74_101 < 75_424 -> does not trigger.
		expect(tracker.consumeReinjectSystem("s-limit", [{ type: "text", text: "a".repeat(300) }])).toBeNull();

		// 74_000 + ceil((5_500 + 2) / 3) = 75_834 >= 100_000 - 24_576 (75_424) -> triggers once!
		const heavyPrompt = [{ type: "text", text: "a".repeat(5_500) }];
		expect(tracker.consumeReinjectSystem("s-limit", heavyPrompt)).toBe(sys);
		// Same token watermark must NOT re-trigger.
		expect(tracker.consumeReinjectSystem("s-limit", heavyPrompt)).toBeNull();

		// Once usage advances above previous watermark, triggers again near limit.
		tracker.noteUsageUpdate("s-limit", 75_500);
		expect(tracker.consumeReinjectSystem("s-limit", heavyPrompt)).toBe(sys);
		expect(tracker.consumeReinjectSystem("s-limit", heavyPrompt)).toBeNull();
	});

	test("LRU capacity bound evicts oldest session once > 64 sessions are tracked, and onCloseSession/clear remove state", () => {
		const demoter = createDemoter({ enabled: true });
		const tracker = createSessionToolsTracker({ demoter });
		const sys = makeInbandSystem("grep");

		// Arm session 0 with a pending usage drop so we can observe whether it survives.
		tracker.recordSessionSystem("sess-0", sys, { injectedNow: true });
		tracker.noteUsageUpdate("sess-0", 150_000);
		tracker.noteUsageUpdate("sess-0", 40_000);

		// Register 64 newer sessions (sess-1 .. sess-64) -> total 65 > MAX_KNOWN_SENTINELS (64) evicts sess-0.
		for (let i = 1; i <= MAX_KNOWN_SENTINELS; i += 1) {
			tracker.recordSessionSystem(`sess-${i}`, sys, { injectedNow: true });
		}
		tracker.noteUsageUpdate(`sess-${MAX_KNOWN_SENTINELS}`, 150_000);
		tracker.noteUsageUpdate(`sess-${MAX_KNOWN_SENTINELS}`, 40_000);

		expect(tracker.consumeReinjectSystem("sess-0", [])).toBeNull();
		expect(tracker.consumeReinjectSystem(`sess-${MAX_KNOWN_SENTINELS}`, [])).toBe(sys);

		// Explicit onCloseSession and clear drop pending state.
		tracker.noteUsageUpdate("sess-1", 150_000);
		tracker.noteUsageUpdate("sess-1", 40_000);
		tracker.onCloseSession("sess-1");
		expect(tracker.consumeReinjectSystem("sess-1", [])).toBeNull();

		tracker.noteUsageUpdate("sess-2", 150_000);
		tracker.noteUsageUpdate("sess-2", 40_000);
		tracker.clear();
		expect(tracker.consumeReinjectSystem("sess-2", [])).toBeNull();
	});

	test("end-to-end transportController delegates step context + resolveModelLimit cleanly to tracker", () => {
		const demoter = createDemoter({ enabled: true });
		const sysA = makeInbandSystem("tool_one");
		const sysB = makeInbandSystem("tool_two");
		const controller = transportModule.createTransportController({
			demoter,
			resolveModelLimit: (provider, id) =>
				provider === "antigravity-cli" && id === "gemini-4-neon" ? 100_000 : undefined,
		});

		controller.recordSessionSystem("s-ctrl", sysA, { injectedNow: true });
		// Refresh via activeStepRawSystem triggers Path 0.
		controller.setStepContext({ rawSystem: sysB, model: AGY_MODEL });
		expect(controller.consumeReinjectSystem("s-ctrl", [])).toBe(sysB);
		expect(controller.consumeReinjectSystem("s-ctrl", [])).toBeNull();

		// Proactive Path 3 using resolveModelLimit when noteSessionLimit was never called.
		controller.noteTurnUpdate({ sessionUpdate: "usage_update", used: 92_000 }, "s-ctrl");
		expect(controller.consumeReinjectSystem("s-ctrl", [{ type: "text", text: "go" }])).toBe(sysB);
	});
});

// ---------------------------------------------------------------------------
// 3. checkpoint-verifier.mjs & anchor-state.mjs
// ---------------------------------------------------------------------------
describe("Wave 4 agy-fix: checkpoint-verifier.mjs", () => {
	test("isXmlDialectDefaultEnabled combinatorial table", () => {
		const matrix = [
			[undefined, true],
			[null, true],
			[{}, true],
			[{ AGY_FIX_XML_DIALECT: "0" }, false],
			[{ AGY_FIX_XML_DIALECT: "false" }, false],
			[{ AGY_FIX_XML_DIALECT: " OFF " }, false],
			[{ AGY_FIX_XML_DIALECT: "native" }, false],
			[{ AGY_FIX_XML_DIALECT: "1" }, true],
			[{ PI_DIALECT: "auto" }, true],
			[{ PI_DIALECT: " AUTO " }, true],
			[{ PI_DIALECT: "" }, true],
			[{ PI_DIALECT: "json" }, false],
			[{ PI_DIALECT: "xml" }, false],
			[{ AGY_FIX_XML_DIALECT: "1", PI_DIALECT: "json" }, false],
			[{ AGY_FIX_XML_DIALECT: "off", PI_DIALECT: "auto" }, false],
		];
		for (const [env, expected] of matrix) {
			expect(isXmlDialectDefaultEnabled(env), JSON.stringify(env)).toBe(expected);
		}
	});

	test("isFallbackableReplayError classifies direct errors, nested causes, replay patterns, and rejects unrelated errors", () => {
		const matrix = [
			[null, false],
			[undefined, false],
			[new ForkFallbackError("fork failed"), true],
			[new RestoreFallbackError("restore degraded"), true],
			[new Error("outer", { cause: new ForkFallbackError("inner") }), true],
			[new Error("outer", { cause: new RestoreFallbackError("inner") }), true],
			[new Error("Prompt is above the 150000-byte limit"), true],
			[new Error("conversation replay is 180000 bytes"), true],
			[new Error("Official ACP session/fork failed for conv-1"), true],
			[new Error("Tier 1A restore silently degraded to fresh newSession"), true],
			[new Error("Refused to send unexpanded agy-fix sentinel prompt"), true],
			[new Error("Antigravity CLI checkpoint mismatch"), true],
			[new ChunkIngestError("chunk timeout"), false],
			[new Error("HTTP 502 bad gateway"), false],
		];
		for (const [err, expected] of matrix) {
			expect(isFallbackableReplayError(err), String(err?.message ?? err)).toBe(expected);
		}
	});

	test("findLastAgyConversationId selects last valid antigravityCli assistant message", () => {
		const messages = [
			{ role: "user", content: "hi" },
			{ role: "assistant", content: "a1", providerPayload: { type: "antigravityCli", conversationId: "conv-old" } },
			{ role: "assistant", content: "a2", providerPayload: { type: "otherProvider", conversationId: "wrong" } },
			{ role: "assistant", content: "a3", providerPayload: { type: "antigravityCli", conversationId: "conv-new" } },
			{ role: "assistant", content: "a4", providerPayload: { type: "antigravityCli", conversationId: "" } },
			{ role: "user", content: "follow-up" },
		];
		expect(findLastAgyConversationId(messages)).toBe("conv-new");
		expect(findLastAgyConversationId([])).toBeNull();
		expect(findLastAgyConversationId(null)).toBeNull();
	});

	test("hasNativeCheckpoint and findValidNativeRestore verify SQLite prefix fingerprints, v2 prefix, and reject tampering or retired ids", () => {
		const geminiDir = makeTempDir("agy-native-ckpt-");
		const convId = "00000000-0000-4000-8000-000000000042";
		const storePath = conversationStorePath(geminiDir, convId);
		writeAgySqliteFixture(storePath, {
			conversationId: convId,
			steps: [
				{ idx: 0, stepType: 1, payload: "step-0-original" },
				{ idx: 1, stepType: 2, payload: "step-1-original" },
			],
			genMetadatas: [{ idx: 0, usedTokens: 1000, maxTokenLimit: 512_000 }],
		});

		const u1 = { role: "user", content: [{ type: "text", text: "hello" }] };
		const a1 = { role: "assistant", content: [{ type: "text", text: "world" }] };
		const u2 = { role: "user", content: [{ type: "text", text: "next turn" }] };
		const digest = transcriptDigest([u1, a1]);
		const checkpoint = readConversationCheckpoint(geminiDir, convId, digest);
		expect(checkpoint).toBeTruthy();

		const fullMessages = [
			u1,
			{ ...a1, providerPayload: { type: "antigravityCli", conversationId: convId, digest, checkpoint } },
			u2,
		];

		expect(hasNativeCheckpoint(conversationStorePath, geminiDir, convId, checkpoint, digest)).toBe(true);
		const found = findValidNativeRestore(fullMessages, {
			geminiDir,
			conversationStorePath,
			transcriptDigest,
			retiredConversationIds: new Set(),
		});
		expect(found).toEqual({
			anchorIndex: 1,
			conversationId: convId,
			digest,
			checkpoint,
			replay: [u2],
		});

		// Retired conversation id must be skipped even though on-disk checkpoint is valid.
		expect(
			findValidNativeRestore(fullMessages, {
				geminiDir,
				conversationStorePath,
				transcriptDigest,
				retiredConversationIds: new Set([convId]),
			}),
		).toBeNull();

		// Zero-count checkpoint must be rejected.
		expect(
			hasNativeCheckpoint(conversationStorePath, geminiDir, convId, { ...checkpoint, steps: 0 }, digest),
		).toBe(false);

		// Mutating a covered SQLite row (simulating in-place #park mutation) invalidates the prefix fingerprint.
		const db = new Database(storePath);
		try {
			db.run("UPDATE steps SET step_payload = ? WHERE idx = 1", [Buffer.from("mutated-in-place", "utf8")]);
		} finally {
			db.close();
		}
		expect(hasNativeCheckpoint(conversationStorePath, geminiDir, convId, checkpoint, digest)).toBe(false);
		expect(
			findValidNativeRestore(fullMessages, {
				geminiDir,
				conversationStorePath,
				transcriptDigest,
				retiredConversationIds: new Set(),
			}),
		).toBeNull();

		// Non-SQLite placeholder store honors v2: sidecar fingerprints and rejects v1: legacy records.
		const fakeConv = "00000000-0000-4000-8000-000000000099";
		const fakeStore = conversationStorePath(geminiDir, fakeConv);
		fs.mkdirSync(path.dirname(fakeStore), { recursive: true });
		fs.writeFileSync(fakeStore, "not-sqlite-blob", "utf8");
		const ck = { steps: 2, generations: 1, executions: 1 };
		fs.writeFileSync(`${fakeStore}.checkpoints`, `${JSON.stringify({ digest: "d-v1", fingerprint: "v1:abc", checkpoint: ck })}\n`);
		expect(hasNativeCheckpoint(conversationStorePath, geminiDir, fakeConv, ck, "d-v1")).toBe(false);
		fs.appendFileSync(`${fakeStore}.checkpoints`, `${JSON.stringify({ digest: "d-v2", fingerprint: "v2:abc", checkpoint: ck })}\n`);
		expect(hasNativeCheckpoint(conversationStorePath, geminiDir, fakeConv, ck, "d-v2")).toBe(true);
	});

	test("createGeminiDirResolver matches credentialVersion (refresh & remote-refresh), hintConversationId, and newest mtime", () => {
		const root = makeTempDir("agy-resolver-");
		const acctA = path.join(root, "acct-a");
		const acctB = path.join(root, "acct-b");
		const tokenA = path.join(acctA, "antigravity-cli", "antigravity-oauth-token");
		const tokenB = path.join(acctB, "antigravity-cli", "antigravity-oauth-token");
		fs.mkdirSync(path.dirname(tokenA), { recursive: true });
		fs.mkdirSync(path.dirname(tokenB), { recursive: true });

		const expiryIso = "2027-01-01T00:00:00.000Z";
		fs.writeFileSync(tokenA, JSON.stringify({ token: { refresh_token: "ref-alpha" } }));
		fs.writeFileSync(tokenB, JSON.stringify({ token: { access_token: "acc-beta", expiry: expiryIso } }));

		const convInA = "00000000-0000-4000-8000-0000000000a1";
		const storeInA = conversationStorePath(acctA, convInA);
		fs.mkdirSync(path.dirname(storeInA), { recursive: true });
		fs.writeFileSync(storeInA, "placeholder");

		const nowSec = Date.now() / 1000;
		fs.utimesSync(tokenA, nowSec - 60, nowSec - 60);
		fs.utimesSync(tokenB, nowSec, nowSec);

		const resolveDir = createGeminiDirResolver({ agyGeminiDir: () => root, conversationStorePath });
		const refreshVer = createHash("sha256").update(JSON.stringify(["ref-alpha"])).digest("hex");
		const remoteVer = createHash("sha256")
			.update(JSON.stringify(["remote-oauth-refresh", "acc-beta", Date.parse(expiryIso)]))
			.digest("hex");

		expect(resolveDir(refreshVer, null)).toBe(acctA);
		expect(resolveDir(remoteVer, null)).toBe(acctB);
		expect(resolveDir(null, convInA)).toBe(acctA);
		expect(resolveDir(null, null)).toBe(acctB);
	});
});

describe("Wave 4 agy-fix: anchor-state.mjs", () => {
	const digestDeps = { transcriptDigest, stableStringifyJson };

	test("stripStaleCheckpointsAfter preserves reference when unchanged and strips only checkpoints after anchorIndex", () => {
		const ckpt = { steps: 2, generations: 1, executions: 1 };
		const a0 = {
			role: "assistant",
			content: [{ type: "text", text: "r0" }],
			providerPayload: { type: "antigravityCli", conversationId: "c1", digest: "d0", checkpoint: ckpt },
		};
		const a2 = {
			role: "assistant",
			content: [{ type: "text", text: "r2" }],
			providerPayload: { type: "antigravityCli", conversationId: "c1", digest: "d2", checkpoint: ckpt },
		};
		const messages = [a0, { role: "user", content: "u1" }, a2];

		// Nothing after index 2 -> exact same array reference.
		expect(stripStaleCheckpointsAfter(messages, 2)).toBe(messages);

		// Anchor at 0 -> keeps a0.checkpoint, strips a2.checkpoint without mutating original a2.
		const stripped = stripStaleCheckpointsAfter(messages, 0);
		expect(stripped).not.toBe(messages);
		expect(stripped[0].providerPayload.checkpoint).toEqual(ckpt);
		expect(stripped[2].providerPayload.checkpoint).toBeUndefined();
		expect(stripped[2].providerPayload.conversationId).toBe("c1");
		expect(stripped[2].providerPayload.digest).toBe("d2");
		expect(a2.providerPayload.checkpoint).toEqual(ckpt);

		// Anchor at -1 -> strips all checkpoints.
		const strippedAll = stripStaleCheckpointsAfter(messages, -1);
		expect(strippedAll[0].providerPayload.checkpoint).toBeUndefined();
		expect(strippedAll[2].providerPayload.checkpoint).toBeUndefined();
	});

	test("thinking-stripped continuation vs mutated thinking vs prunedAt/toolCallId tampering across all 3 matchers", () => {
		const u0 = { role: "user", content: [{ type: "text", text: "run ls" }] };
		const a1WithThinking = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "secret chain of thought" },
				{ type: "text", text: "calling tool" },
				{ type: "toolCall", id: "tc_1", name: "bash", arguments: { cmd: "ls" } },
			],
		};
		const a1StrippedThinking = {
			role: "assistant",
			content: [
				{ type: "text", text: "calling tool" },
				{ type: "toolCall", id: "tc_1", name: "bash", arguments: { cmd: "ls" } },
			],
		};
		const a1MutatedThinking = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "DIFFERENT thinking" },
				{ type: "text", text: "calling tool" },
				{ type: "toolCall", id: "tc_1", name: "bash", arguments: { cmd: "ls" } },
			],
		};
		const tr2 = {
			role: "toolResult",
			toolCallId: "tc_1",
			toolName: "bash",
			isError: false,
			content: [{ type: "text", text: "file.txt" }],
		};
		const nextUser = { role: "user", content: [{ type: "text", text: "thanks" }] };

		expect(hasThinkingBlock(a1WithThinking)).toBe(true);
		expect(hasThinkingBlock(a1StrippedThinking)).toBe(false);
		expect(extractPendingToolCallId(a1WithThinking)).toBe("tc_1");
		expect(extractPendingToolCallId(u0)).toBeUndefined();

		const prefix = [u0, a1WithThinking, tr2];
		const lastTranscript = snapshotTranscript(prefix, transcriptDigest, stableStringifyJson);
		const anchor = createAnchor(prefix, null, transcriptDigest, stableStringifyJson);

		const matrix = [
			{
				label: "exact prefix + user tail",
				msgs: [...prefix, nextUser],
				mutated: false,
				anchorOk: true,
				resumeOk: true,
			},
			{
				label: "stateless client stripped assistant thinking block",
				msgs: [u0, a1StrippedThinking, tr2, nextUser],
				mutated: false,
				anchorOk: true,
				resumeOk: true,
			},
			{
				label: "assistant kept a DIFFERENT thinking block -> rejected",
				msgs: [u0, a1MutatedThinking, tr2, nextUser],
				mutated: true,
				anchorOk: false,
				resumeOk: false,
			},
			{
				label: "toolResult carries prunedAt -> rejected",
				msgs: [u0, a1WithThinking, { ...tr2, prunedAt: 12345 }, nextUser],
				mutated: true,
				anchorOk: false,
				resumeOk: false,
			},
			{
				label: "toolResult toolCallId tampered -> rejected",
				msgs: [u0, a1WithThinking, { ...tr2, toolCallId: "tc_tampered" }, nextUser],
				mutated: true,
				anchorOk: false,
				resumeOk: false,
			},
			{
				label: "same length as anchor (no trailing input) -> prefixMatchesAnchor & canResumeMapped both false",
				msgs: [...prefix],
				mutated: false,
				anchorOk: false,
				resumeOk: false,
			},
		];

		for (const row of matrix) {
			expect(hasMutatedLivePrefix(row.msgs, lastTranscript, digestDeps), row.label).toBe(row.mutated);
			expect(prefixMatchesAnchor(anchor, row.msgs, digestDeps), row.label).toBe(row.anchorOk);
			expect(canResumeMapped(row.msgs, lastTranscript, undefined, digestDeps), row.label).toBe(row.resumeOk);
		}

		// Pending toolCallId gating on canResumeMapped.
		const pendingSnap = snapshotTranscript([u0, a1WithThinking], transcriptDigest, stableStringifyJson);
		expect(canResumeMapped([u0, a1StrippedThinking, tr2, nextUser], pendingSnap, "tc_1", digestDeps)).toBe(true);
		expect(canResumeMapped([u0, a1StrippedThinking, nextUser], pendingSnap, "tc_1", digestDeps)).toBe(false);
		expect(
			canResumeMapped([u0, a1StrippedThinking, { ...tr2, toolCallId: "wrong" }], pendingSnap, "tc_1", digestDeps),
		).toBe(false);
		// Non-input tail (assistant message) without pending tool must fail resume.
		expect(canResumeMapped([...prefix, a1StrippedThinking], lastTranscript, undefined, digestDeps)).toBe(false);
	});

	test("boundedMessageTexts, createAnchor, snapshotTranscript enforce UTF-8 byte cap while preserving digests, and makeSentinelMessage registers token", () => {
		// "汉" is 3 UTF-8 bytes; 4 chars = 12 bytes.
		const msgs = [{ role: "user", content: "汉汉汉汉" }];
		expect(boundedMessageTexts(msgs, 12)).toBe(true);
		expect(boundedMessageTexts(msgs, 11)).toBe(false);
		expect(boundedMessageTexts(msgs, 0)).toBe(false);

		const keptSnap = snapshotTranscript(msgs, transcriptDigest, stableStringifyJson, 12);
		expect(keptSnap[0].texts).toEqual(["汉汉汉汉"]);
		const droppedSnap = snapshotTranscript(msgs, transcriptDigest, stableStringifyJson, 11);
		expect(droppedSnap[0].texts).toBeNull();
		expect(droppedSnap[0].digest).toBe(keptSnap[0].digest);

		const droppedAnchor = createAnchor(msgs, null, transcriptDigest, stableStringifyJson, null, 11);
		expect(droppedAnchor.entries[0].texts).toBeNull();
		expect(droppedAnchor.prefixDigest).toBe(transcriptDigest(msgs));
		expect(prefixMatchesAnchor(droppedAnchor, [...msgs, { role: "user", content: "next" }], digestDeps)).toBe(true);

		const seen = [];
		const sentinel = makeSentinelMessage({ registerSentinel: (t) => seen.push(t) });
		expect(sentinel.role).toBe("user");
		expect(seen).toHaveLength(1);
		expect(seen[0]).toMatch(/^\[agy-fix-prefix:[0-9a-f-]+\]$/);
		expect(sentinel.content[0].text).toBe(seen[0]);
	});
});

// ---------------------------------------------------------------------------
// 4. omp-hooks.mjs — ALS isolation, compaction thresholds, ExtensionRunner, provider hooks & exact restore()
// ---------------------------------------------------------------------------
describe("Wave 4 agy-fix: omp-hooks.mjs", () => {
	test("isolates XML auto dialect per-model via ALS, resets in SessionTools, tracks ExtensionRunner delta, merges thresholds, and restores cleanly", async () => {
		class FakeAgent {
			constructor(model) {
				this.state = { model };
			}
			async prompt(fn) {
				return await fn();
			}
			continue(fn) {
				return fn();
			}
			buildSideRequestContext(fn) {
				return fn();
			}
			prunesToolDescriptions(model) {
				return cfgToolsFormat.get("default") + ":" + (model?.api ?? this.state?.model?.api ?? "none");
			}
			normalizedTools() {
				return cfgToolsFormat.get("default");
			}
		}

		class FakeSessionTools {
			refreshBaseSystemPrompt(fn) {
				return fn();
			}
		}

		class FakeExtensionRunner {
			async emitBeforeAgentStart(_prompt, _images, systemPrompt) {
				return { systemPrompt: ["plugin-header", ...(Array.isArray(systemPrompt) ? systemPrompt : [systemPrompt])] };
			}
		}

		let rawFormat = "auto";
		const cfgToolsFormat = {
			get() {
				return rawFormat;
			},
		};
		const thresholdMap = { "openai/gpt-5": 120_000 };
		const cfgCompactionModelThresholds = {
			get() {
				return thresholdMap;
			},
			setEntry(_scope, key, value) {
				if (value === undefined) delete thresholdMap[key];
				else thresholdMap[key] = value;
			},
		};

		const originalHookStream = () => "original-stream";
		let currentHooks = { stream: originalHookStream, extraFlag: "keep-me" };
		const setProviderHooks = (_id, hooks) => {
			currentHooks = hooks;
		};
		const getProviderHooks = () => currentHooks;

		const snapshotsBefore = {
			agentPrompt: Object.getOwnPropertyDescriptor(FakeAgent.prototype, "prompt"),
			sessionRefresh: Object.getOwnPropertyDescriptor(FakeSessionTools.prototype, "refreshBaseSystemPrompt"),
			runnerEmit: Object.getOwnPropertyDescriptor(FakeExtensionRunner.prototype, "emitBeforeAgentStart"),
			cfgFormatGet: Object.getOwnPropertyDescriptor(cfgToolsFormat, "get"),
			cfgThreshGet: Object.getOwnPropertyDescriptor(cfgCompactionModelThresholds, "get"),
			cfgThreshSet: Object.getOwnPropertyDescriptor(cfgCompactionModelThresholds, "setEntry"),
			hooks: currentHooks,
		};

		const limitTracker = createAgyCompactionLimitTracker();
		const systemPromptRegistry = createSystemPromptRegistry();
		const xmlBridgeMeta = new WeakMap();

		const installed = installOmpHooks({
			Agent: FakeAgent,
			SessionTools: FakeSessionTools,
			ExtensionRunner: FakeExtensionRunner,
			cfgToolsFormat,
			cfgCompactionModelThresholds,
			setProviderHooks,
			getProviderHooks,
			streamAntigravityCli: originalHookStream,
			renderInbandToolPrompt: () => "XML_TOOLS",
			encodeInbandToolHistory: (msgs) => msgs,
			wrapInbandToolStream: (s) => s,
			env: {},
			limitTracker,
			systemPromptRegistry,
			xmlBridgeMeta,
		});

		expect(installed.xmlProviderBridgeInstalled).toBe(true);
		expect(currentHooks.extraFlag).toBe("keep-me");
		expect(currentHooks.stream).not.toBe(originalHookStream);

		const agyAgent = new FakeAgent(AGY_MODEL);
		const otherAgent = new FakeAgent(OTHER_MODEL);
		const sessionTools = new FakeSessionTools();

		// Concurrent async prompts for agy vs non-agy must remain completely isolated,
		// and SessionTools.refreshBaseSystemPrompt inside agy prompt must see "auto" (not "xml").
		const [agyResult, otherResult] = await Promise.all([
			agyAgent.prompt(async () => {
				const before = cfgToolsFormat.get("default");
				await Bun.sleep(5);
				const insideRefresh = sessionTools.refreshBaseSystemPrompt(() => cfgToolsFormat.get("default"));
				const after = cfgToolsFormat.get("default");
				return { before, insideRefresh, after };
			}),
			otherAgent.prompt(async () => {
				const before = cfgToolsFormat.get("default");
				await Bun.sleep(2);
				const after = cfgToolsFormat.get("default");
				return { before, after };
			}),
		]);

		expect(agyResult).toEqual({ before: "xml", insideRefresh: "auto", after: "xml" });
		expect(otherResult).toEqual({ before: "auto", after: "auto" });

		// Explicit non-"auto" format must NOT be overridden even for agy models.
		rawFormat = "json";
		expect(agyAgent.normalizedTools()).toBe("json");
		rawFormat = "auto";
		expect(agyAgent.prunesToolDescriptions(OTHER_MODEL)).toBe("auto:openai-responses");
		expect(agyAgent.prunesToolDescriptions(AGY_MODEL)).toBe("xml:antigravity-acp");

		// ExtensionRunner hook records exact plugin delta into systemPromptRegistry.
		const runner = new FakeExtensionRunner();
		await runner.emitBeforeAgentStart("p", [], ["base-omp-prompt"], "start");
		expect(systemPromptRegistry.resolve("plugin-header\n\nbase-omp-prompt")).toBe("plugin-header");

		// Compaction threshold merging (512K - 40K safety margin = 472K) + temporary suppression on setEntry(..., undefined).
		expect(cfgCompactionModelThresholds.get("default")["antigravity-cli/gemini-4-neon"]).toBe(472_000);
		expect(cfgCompactionModelThresholds.get("default")["openai/gpt-5"]).toBe(120_000);
		cfgCompactionModelThresholds.setEntry("default", "antigravity-cli/gemini-4-neon", undefined);
		expect(cfgCompactionModelThresholds.get("default")["antigravity-cli/gemini-4-neon"]).toBeUndefined();
		await Promise.resolve();
		expect(cfgCompactionModelThresholds.get("default")["antigravity-cli/gemini-4-neon"]).toBe(472_000);

		// restore() must revert every patched prototype, descriptor, and hook idempotently with zero residue.
		installed.restore();
		installed.restore();

		expect(Object.getOwnPropertyDescriptor(FakeAgent.prototype, "prompt")).toEqual(snapshotsBefore.agentPrompt);
		expect(Object.getOwnPropertyDescriptor(FakeSessionTools.prototype, "refreshBaseSystemPrompt")).toEqual(
			snapshotsBefore.sessionRefresh,
		);
		expect(Object.getOwnPropertyDescriptor(FakeExtensionRunner.prototype, "emitBeforeAgentStart")).toEqual(
			snapshotsBefore.runnerEmit,
		);
		expect(Object.getOwnPropertyDescriptor(cfgToolsFormat, "get")).toEqual(snapshotsBefore.cfgFormatGet);
		expect(Object.getOwnPropertyDescriptor(cfgCompactionModelThresholds, "get")).toEqual(snapshotsBefore.cfgThreshGet);
		expect(Object.getOwnPropertyDescriptor(cfgCompactionModelThresholds, "setEntry")).toEqual(
			snapshotsBefore.cfgThreshSet,
		);
		expect(currentHooks).toBe(snapshotsBefore.hooks);
		expect(agyAgent.normalizedTools()).toBe("auto");

		// Disabled XML env flag + absent provider hooks skips XML override cleanly.
		const disabled = installOmpHooks({
			Agent: FakeAgent,
			cfgToolsFormat,
			env: { AGY_FIX_XML_DIALECT: "off" },
			limitTracker,
			systemPromptRegistry,
			xmlBridgeMeta,
		});
		expect(disabled.xmlProviderBridgeInstalled).toBe(false);
		expect(agyAgent.normalizedTools()).toBe("auto");
		disabled.restore();
	});
});

// ---------------------------------------------------------------------------
// 5. Backwards-compatible public export surface
// ---------------------------------------------------------------------------
describe("Wave 4 agy-fix: backwards-compatible public exports", () => {
	test("transport.mjs and patch.mjs preserve all existing public exports", () => {
		for (const name of [
			"ForkFallbackError",
			"RestoreFallbackError",
			"ChunkIngestError",
			"resolveRealAgyBinary",
			"sendIngestChunk",
			"createTransportController",
			"wrapAcpConnection",
			"createEnhancedStartTransport",
		]) {
			expect(typeof transportModule[name], `transport.mjs missing ${name}`).toBe("function");
		}

		for (const name of ["isXmlDialectDefaultEnabled", "hasNativeCheckpoint", "installAgyFixPatch"]) {
			expect(typeof patchModule[name], `patch.mjs missing ${name}`).toBe("function");
		}
	});
});

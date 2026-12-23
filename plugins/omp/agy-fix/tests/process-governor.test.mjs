import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { computeProcessBudget, createProcessGovernor } from "../src/process-governor.mjs";
import { pruneStaleAgyDisk } from "../src/disk-gc.mjs";
import { installAgyFixPatch } from "../src/patch.mjs";
import { createTipRegistry } from "../src/tip-registry.mjs";
import { createTransportController, sendIngestChunk } from "../src/transport.mjs";

const [{ AgyHost }, { StepWriter }, { planTurn, transcriptDigest }, { conversationStorePath, readConversationCheckpoint }, { AssistantMessageEventStream }, { stableStringifyJson }, { matchesShakenText }] =
	await Promise.all([
		import("@oh-my-pi/pi-ai/providers/antigravity-cli/host").catch(
			() => import("/opt/zproxy/omp/vendor/omp/packages/ai/src/providers/antigravity-cli/host.ts"),
		),
		import("@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer").catch(
			() => import("/opt/zproxy/omp/vendor/omp/packages/ai/src/providers/antigravity-cli/step-writer.ts"),
		),
		import("@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile").catch(
			() => import("/opt/zproxy/omp/vendor/omp/packages/ai/src/providers/antigravity-cli/reconcile.ts"),
		),
		import("@oh-my-pi/pi-ai/providers/antigravity-cli/conversation-store").catch(
			() => import("/opt/zproxy/omp/vendor/omp/packages/ai/src/providers/antigravity-cli/conversation-store.ts"),
		),
		import("@oh-my-pi/pi-ai/utils/event-stream").catch(
			() => import("/opt/zproxy/omp/vendor/omp/packages/ai/src/utils/event-stream.ts"),
		),
		import("@oh-my-pi/pi-utils").catch(() => import("/opt/zproxy/omp/vendor/omp/packages/utils/src/index.ts")),
		import("@oh-my-pi/pi-utils/shake-text").catch(
			() => import("/opt/zproxy/omp/vendor/omp/packages/utils/src/shake-text.ts"),
		),
	]);

const TEST_MODEL = {
	id: "gemini-4-neon",
	name: "gemini-4-neon",
	api: "antigravity-acp",
	provider: "antigravity-cli",
	baseUrl: "",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 65_536,
};

function createTrackedFakeHarness({ onPromptTurn = null, exitDelayMs = 0 } = {}) {
	let seq = 1;
	let currentLive = 0;
	let peakLive = 0;
	let currentPrompts = 0;
	let peakPrompts = 0;
	const events = [];
	const calls = {
		transportStarts: 0,
		transportCloses: 0,
		forkSession: [],
		newSession: [],
	};
	const sessions = new Map();

	const startTransportFactory = (controller) => async (options) => {
		const transportSeq = seq++;
		calls.transportStarts += 1;
		currentLive += 1;
		peakLive = Math.max(peakLive, currentLive);
		events.push({ type: "spawn", id: transportSeq, live: currentLive, at: Date.now() });

		const abortController = new AbortController();
		let closed = false;
		const exited = Promise.withResolvers();

		const rawConn = {
			signal: abortController.signal,
			async initialize() {
				return {
					protocolVersion: 1,
					agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {}, load: {}, close: {} } },
				};
			},
			async newSession(params) {
				calls.newSession.push(params);
				const id = `00000000-0000-4000-8000-${String(seq++).padStart(12, "0")}`;
				sessions.set(id, { transportSeq });
				return {
					sessionId: id,
					configOptions: [
						{ id: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon" }] },
						{ id: "thought_level", type: "select", currentValue: "high", options: [{ value: "high" }] },
					],
				};
			},
			async loadSession(params) {
				return {
					configOptions: [
						{ id: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon" }] },
						{ id: "thought_level", type: "select", currentValue: "high", options: [{ value: "high" }] },
					],
				};
			},
			async unstable_forkSession(params) {
				calls.forkSession.push(params);
				const id = `11111111-1111-4000-8000-${String(seq++).padStart(12, "0")}`;
				sessions.set(id, { forkedFrom: params.sessionId, transportSeq });
				return {
					sessionId: id,
					configOptions: [
						{ id: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon" }] },
						{ id: "thought_level", type: "select", currentValue: "high", options: [{ value: "high" }] },
					],
				};
			},
			async closeSession() {
				return {};
			},
			async setSessionConfigOption() {
				return {};
			},
			async cancel() {},
			prompt(params) {
				currentPrompts += 1;
				peakPrompts = Math.max(peakPrompts, currentPrompts);
				const emitUpdate = (update) => {
					if (controller.noteIngestUpdate(update)) return;
					if (controller.noteTurnUpdate(update)) return;
					options.onUpdate({ sessionId: params.sessionId, update });
				};
				return (async () => {
					try {
						if (typeof onPromptTurn === "function") {
							return await onPromptTurn({
								transportSeq,
								sessionId: params.sessionId,
								params,
								emitUpdate,
								onCall: options.onCall,
							});
						}
						await new Promise((r) => setTimeout(r, 15));
						emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `OK_${transportSeq}` } });
						return { stopReason: "end_turn" };
					} finally {
						currentPrompts = Math.max(0, currentPrompts - 1);
					}
				})();
			},
		};

		const { wrapAcpConnection } = await import("../src/transport.mjs");
		const connection = wrapAcpConnection(rawConn, controller, { initialDelayMs: 2, retryMs: 5, drainMs: 0 });

		return {
			connection,
			exited: exited.promise,
			close() {
				if (closed) return;
				closed = true;
				calls.transportCloses += 1;
				events.push({ type: "close", id: transportSeq, at: Date.now() });
				connection.onTransportClosed();
				abortController.abort();
				const finishExit = () => {
					currentLive = Math.max(0, currentLive - 1);
					events.push({ type: "exited", id: transportSeq, live: currentLive, at: Date.now() });
					exited.resolve(0);
				};
				if (exitDelayMs > 0) {
					setTimeout(finishExit, exitDelayMs);
				} else {
					finishExit();
				}
			},
		};
	};

	return {
		calls,
		events,
		get currentLive() {
			return currentLive;
		},
		get peakLive() {
			return peakLive;
		},
		get peakPrompts() {
			return peakPrompts;
		},
		startTransportFactory,
	};
}

describe("agy-fix memory & process governor", () => {
	let patchHandle = null;
	let tmpDir = null;

	beforeEach(() => {
		const existing = AgyHost.prototype[Symbol.for("agy-fix.patch-installed.v1")];
		existing?.uninstall?.();
		delete globalThis[Symbol.for("agy-fix.extension-activated.v1")];
	});

	afterEach(() => {
		patchHandle?.uninstall();
		patchHandle = null;
		if (tmpDir) {
			fs.rmSync(tmpDir, { recursive: true, force: true });
			tmpDir = null;
		}
	});

	test("computeProcessBudget scales cleanly from 1 GiB VPS to 32 GiB workstations and honors env overrides", () => {
		const mib = 1024 * 1024;
		// 2 GiB VPS (~1950 MiB usable, matching ai.kw92.cyou): 768 MiB base + 7 * 160 MiB increment
		const vps2g = computeProcessBudget({ totalMemBytes: 1950 * mib, env: {} });
		expect(vps2g.maxActive).toBe(7);
		expect(vps2g.maxLive).toBe(7);
		expect(vps2g.idleStopMs).toBe(30_000);
		expect(vps2g.parkedStopMs).toBe(60_000);
		expect(vps2g.maxTipTextBytes).toBe(4 * mib);
		expect(vps2g.maxHostTextBytes).toBe(512 * 1024);
		expect(vps2g.maxDiskBytes).toBe(512 * mib);
		expect(vps2g.minFreeBytes).toBe(1024 * mib);
		expect(vps2g.agyGoMemLimit).toBe("140MiB");
		expect(vps2g.agyGoGc).toBe("50");

		// 1 GiB host clamps to floor 2
		const vps1g = computeProcessBudget({ totalMemBytes: 1024 * mib, env: {} });
		expect(vps1g.maxActive).toBe(2);
		expect(vps1g.maxLive).toBe(2);
		expect(vps1g.agyGoMemLimit).toBe("140MiB");

		// 32 GiB workstation clamps to 32 active / 48 live and leaves Go GC untouched
		const big = computeProcessBudget({ totalMemBytes: 32768 * mib, env: {} });
		expect(big.maxActive).toBe(32);
		expect(big.maxLive).toBe(48);
		expect(big.idleStopMs).toBe(120_000);
		expect(big.parkedStopMs).toBe(180_000);
		expect(big.maxTipTextBytes).toBe(16 * mib);
		expect(big.maxHostTextBytes).toBe(4 * mib);
		expect(big.maxDiskBytes).toBe(1024 * mib);
		expect(big.minFreeBytes).toBe(2048 * mib);
		expect(big.agyGoMemLimit).toBeNull();
		expect(big.agyGoGc).toBeNull();

		// Explicit env overrides (including maxLive clamped >= maxActive and invalid fallback)
		const overridden = computeProcessBudget({
			totalMemBytes: 1950 * mib,
			env: {
				AGY_MAX_ACTIVE: "5",
				AGY_MAX_LIVE: "2",
				AGY_IDLE_STOP_MS: "15000",
				AGY_PARKED_STOP_MS: "invalid",
				AGY_MAX_DISK_BYTES: "268435456",
				AGY_MIN_FREE_BYTES: "0",
				AGY_GOMEMLIMIT: "200MiB",
				AGY_GOGC: "75",
			},
		});
		expect(overridden.maxActive).toBe(5);
		expect(overridden.maxLive).toBe(5);
		expect(overridden.idleStopMs).toBe(15_000);
		expect(overridden.parkedStopMs).toBe(60_000);
		expect(overridden.maxDiskBytes).toBe(268_435_456);
		expect(overridden.minFreeBytes).toBe(0);
		expect(overridden.agyGoMemLimit).toBe("200MiB");
		expect(overridden.agyGoGc).toBe("75");
	});

	test("caps peak live agy subprocesses and concurrent steps under a 10-request burst storm", async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-gov-burst-"));
		const harness = createTrackedFakeHarness({ exitDelayMs: 10 });

		patchHandle = installAgyFixPatch(
			{
				AgyHost,
				StepWriter,
				planTurn,
				transcriptDigest,
				conversationStorePath,
				agyGeminiDir: () => tmpDir,
				resolveGeminiDir: () => tmpDir,
				readConversationCheckpoint: () => {
					throw new Error("no exec");
				},
				matchesShakenText,
				stableStringifyJson,
			},
			{
				startTransportFactory: harness.startTransportFactory,
				maxActive: 2,
				maxLive: 2,
				idleStopMs: 5_000,
				parkedStopMs: 5_000,
				evictWaitMs: 500,
			},
		);

		const hosts = Array.from({ length: 10 }, () => new AgyHost(tmpDir));
		const writers = hosts.map(() => new StepWriter(TEST_MODEL, new AssistantMessageEventStream()));

		await Promise.all(
			hosts.map((host, i) =>
				host.step(
					TEST_MODEL,
					{
						systemPrompt: ["SYS"],
						messages: [{ role: "user", content: [{ type: "text", text: `burst-${i}` }], timestamp: i + 1 }],
						tools: [],
					},
					{},
					writers[i],
				),
			),
		);

		// All 10 succeeded without any 503/error, while NEVER exceeding 2 live processes!
		for (const w of writers) {
			expect(w.output.stopReason).toBe("stop");
		}
		expect(harness.peakLive).toBeLessThanOrEqual(2);
		expect(harness.peakPrompts).toBeLessThanOrEqual(2);
		expect(harness.currentLive).toBeLessThanOrEqual(2);
		expect(patchHandle.governor.stats().activeSteps).toBe(0);
		expect(patchHandle.governor.stats().queuedSteps).toBe(0);

		await Promise.all(hosts.map((h) => h.dispose()));
		expect(harness.currentLive).toBe(0);
	});

	test("evicts idle end_turn hosts before parked toolUse hosts, and recovers evicted parked host via Tier 1B session/fork", async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-gov-evict-"));
		let parkedCallId = null;

		const harness = createTrackedFakeHarness({
			onPromptTurn: async ({ sessionId, params, emitUpdate, onCall }) => {
				const text = params.prompt.map((b) => b.text ?? "").join("");
				if (text.includes("PARK_ME")) {
					emitUpdate({ sessionUpdate: "tool_call", title: "mcp_ide-tools_bash" });
					void onCall("bash", { command: "pwd" }, sessionId).catch(() => undefined);
					return new Promise(() => {});
				}
				emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `REPLY:${text.slice(0, 12)}` } });
				return { stopReason: "end_turn" };
			},
		});

		patchHandle = installAgyFixPatch(
			{
				AgyHost,
				StepWriter,
				planTurn,
				transcriptDigest,
				conversationStorePath,
				agyGeminiDir: () => tmpDir,
				resolveGeminiDir: () => tmpDir,
				readConversationCheckpoint: () => {
					throw new Error("no exec");
				},
				matchesShakenText,
				stableStringifyJson,
			},
			{
				startTransportFactory: harness.startTransportFactory,
				maxActive: 2,
				maxLive: 2,
				idleStopMs: 60_000,
				parkedStopMs: 60_000,
				evictWaitMs: 500,
			},
		);

		const tools = [{ name: "bash", description: "run", parameters: { type: "object", properties: { command: { type: "string" } } } }];
		const hostA = new AgyHost(tmpDir);
		const hostB = new AgyHost(tmpDir);
		const hostC = new AgyHost(tmpDir);
		const hostD = new AgyHost(tmpDir);

		// 1. Host A finishes end_turn (idle). Live = 1.
		const wA = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await hostA.step(
			TEST_MODEL,
			{ systemPrompt: ["SYS"], messages: [{ role: "user", content: [{ type: "text", text: "IDLE_A" }], timestamp: 1 }], tools },
			{},
			wA,
		);
		expect(wA.output.stopReason).toBe("stop");
		expect(harness.currentLive).toBe(1);

		// 2. Host B parks on toolUse. Live = 2 (at maxLive).
		const uB1 = { role: "user", content: [{ type: "text", text: "PARK_ME" }], timestamp: 2 };
		const wB1 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await hostB.step(TEST_MODEL, { systemPrompt: ["SYS"], messages: [uB1], tools }, {}, wB1);
		expect(wB1.output.stopReason).toBe("toolUse");
		expect(hostB.hasPendingTurn).toBe(true);
		parkedCallId = wB1.output.content.find((c) => c.type === "toolCall").id;
		expect(harness.currentLive).toBe(2);

		// 3. Host C arrives -> MUST evict Host A (idle) first, leaving parked Host B untouched!
		const wC = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await hostC.step(
			TEST_MODEL,
			{ systemPrompt: ["SYS"], messages: [{ role: "user", content: [{ type: "text", text: "WORK_C" }], timestamp: 3 }], tools },
			{},
			wC,
		);
		expect(harness.peakLive).toBe(2);
		expect(hostB.hasPendingTurn).toBe(true);
		expect(hostA.replayedDigests()).toBeUndefined();

		// 4. Host D arrives while Host C is idle -> evicts Host C (idle), STILL keeping Host B!
		const wD = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await hostD.step(
			TEST_MODEL,
			{ systemPrompt: ["SYS"], messages: [{ role: "user", content: [{ type: "text", text: "WORK_D" }], timestamp: 4 }], tools },
			{},
			wD,
		);
		expect(hostB.hasPendingTurn).toBe(true);

		// 5. Now force 2 simultaneous non-B hosts (hostC + hostD) so parked Host B MUST be evicted!
		const gate = Promise.withResolvers();
		const hostE = new AgyHost(tmpDir);
		const wE = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		const wD2 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await Promise.all([
			hostE.step(
				TEST_MODEL,
				{ systemPrompt: ["SYS"], messages: [{ role: "user", content: [{ type: "text", text: "WORK_E" }], timestamp: 5 }], tools },
				{},
				wE,
			),
			hostD.step(
				TEST_MODEL,
				{ systemPrompt: ["SYS"], messages: [{ role: "user", content: [{ type: "text", text: "WORK_D2" }], timestamp: 6 }], tools },
				{},
				wD2,
			),
		]);
		gate.resolve();
		expect(harness.peakLive).toBeLessThanOrEqual(2);
		expect(hostB.hasPendingTurn).toBe(false);

		// 6. Evicted parked Host B receives Turn 2 (toolResult) -> recovers seamlessly via Tier 1B session/fork!
		const trB = {
			role: "toolResult",
			toolCallId: parkedCallId,
			toolName: "bash",
			isError: false,
			content: [{ type: "text", text: "/srv/app" }],
			timestamp: 7,
		};
		const wB2 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		await hostB.step(TEST_MODEL, { systemPrompt: ["SYS"], messages: [uB1, wB1.output, trB], tools }, {}, wB2);
		expect(wB2.output.stopReason).toBe("stop");
		expect(harness.calls.forkSession).toHaveLength(1);
		expect(harness.calls.forkSession[0].sessionId).toBe(wB1.output.providerPayload.conversationId);

		await Promise.all([hostA.dispose(), hostB.dispose(), hostC.dispose(), hostD.dispose(), hostE.dispose()]);
	});

	test("aborted queued caller exits immediately without ever spawning an agy subprocess", async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-gov-abort-"));
		const holdFirst = Promise.withResolvers();
		let started = 0;

		const harness = createTrackedFakeHarness({
			onPromptTurn: async ({ emitUpdate }) => {
				started += 1;
				if (started === 1) await holdFirst.promise;
				emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `DONE_${started}` } });
				return { stopReason: "end_turn" };
			},
		});

		patchHandle = installAgyFixPatch(
			{
				AgyHost,
				StepWriter,
				planTurn,
				transcriptDigest,
				conversationStorePath,
				agyGeminiDir: () => tmpDir,
				resolveGeminiDir: () => tmpDir,
				readConversationCheckpoint: () => {
					throw new Error("no exec");
				},
				matchesShakenText,
				stableStringifyJson,
			},
			{
				startTransportFactory: harness.startTransportFactory,
				maxActive: 1,
				maxLive: 1,
				idleStopMs: 60_000,
				parkedStopMs: 60_000,
			},
		);

		const h1 = new AgyHost(tmpDir);
		const h2 = new AgyHost(tmpDir);
		const h3 = new AgyHost(tmpDir);
		const abort2 = new AbortController();

		const w1 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		const w2 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());
		const w3 = new StepWriter(TEST_MODEL, new AssistantMessageEventStream());

		const p1 = h1.step(
			TEST_MODEL,
			{ systemPrompt: ["SYS"], messages: [{ role: "user", content: [{ type: "text", text: "1" }], timestamp: 1 }], tools: [] },
			{},
			w1,
		);
		await new Promise((r) => setTimeout(r, 15));

		const p2 = h2.step(
			TEST_MODEL,
			{ systemPrompt: ["SYS"], messages: [{ role: "user", content: [{ type: "text", text: "2" }], timestamp: 2 }], tools: [] },
			{ signal: abort2.signal },
			w2,
		);
		const p3 = h3.step(
			TEST_MODEL,
			{ systemPrompt: ["SYS"], messages: [{ role: "user", content: [{ type: "text", text: "3" }], timestamp: 3 }], tools: [] },
			{},
			w3,
		);

		expect(patchHandle.governor.stats().queuedSteps).toBe(2);
		abort2.abort(new Error("client disconnected"));
		await expect(p2).rejects.toThrow(/client disconnected|aborted/i);
		expect(patchHandle.governor.stats().queuedSteps).toBe(1);

		holdFirst.resolve();
		await Promise.all([p1, p3]);
		expect(w1.output.stopReason).toBe("stop");
		expect(w3.output.stopReason).toBe("stop");
		// Only 2 transports ever started (h1 and h3) — aborted h2 never spawned!
		expect(harness.calls.transportStarts).toBe(2);
		expect(harness.peakLive).toBe(1);

		await Promise.all([h1.dispose(), h2.dispose(), h3.dispose()]);
	});

	test("reclaims both idle end_turn and abandoned parked toolUse subprocesses via governor timers", async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-gov-timers-"));
		const harness = createTrackedFakeHarness({
			onPromptTurn: async ({ sessionId, params, emitUpdate, onCall }) => {
				const text = params.prompt.map((b) => b.text ?? "").join("");
				if (text.includes("ABANDON_PARK")) {
					emitUpdate({ sessionUpdate: "tool_call", title: "mcp_ide-tools_bash" });
					void onCall("bash", { command: "true" }, sessionId).catch(() => undefined);
					return new Promise(() => {});
				}
				emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK" } });
				return { stopReason: "end_turn" };
			},
		});

		patchHandle = installAgyFixPatch(
			{
				AgyHost,
				StepWriter,
				planTurn,
				transcriptDigest,
				conversationStorePath,
				agyGeminiDir: () => tmpDir,
				resolveGeminiDir: () => tmpDir,
				readConversationCheckpoint: () => {
					throw new Error("no exec");
				},
				matchesShakenText,
				stableStringifyJson,
			},
			{
				startTransportFactory: harness.startTransportFactory,
				maxActive: 4,
				maxLive: 4,
				idleStopMs: 40,
				parkedStopMs: 90,
			},
		);

		const tools = [{ name: "bash", description: "run", parameters: { type: "object", properties: { command: { type: "string" } } } }];
		const hIdle = new AgyHost(tmpDir);
		const hParked = new AgyHost(tmpDir);

		await hIdle.step(
			TEST_MODEL,
			{ systemPrompt: ["SYS"], messages: [{ role: "user", content: [{ type: "text", text: "quick" }], timestamp: 1 }], tools },
			{},
			new StepWriter(TEST_MODEL, new AssistantMessageEventStream()),
		);
		await hParked.step(
			TEST_MODEL,
			{ systemPrompt: ["SYS"], messages: [{ role: "user", content: [{ type: "text", text: "ABANDON_PARK" }], timestamp: 2 }], tools },
			{},
			new StepWriter(TEST_MODEL, new AssistantMessageEventStream()),
		);
		expect(harness.currentLive).toBe(2);

		// After ~60ms, idle end_turn process is closed while parked process is still warm.
		await new Promise((r) => setTimeout(r, 65));
		expect(harness.currentLive).toBe(1);
		expect(hParked.hasPendingTurn).toBe(true);

		// After ~120ms total, abandoned parked process is ALSO closed (no permanent leak!).
		await new Promise((r) => setTimeout(r, 70));
		expect(harness.currentLive).toBe(0);
		expect(hParked.hasPendingTurn).toBe(false);

		await Promise.all([hIdle.dispose(), hParked.dispose()]);
	});

	test("waits for evicted child exit before spawning replacement transport", async () => {
		const gov = createProcessGovernor({ maxActive: 1, maxLive: 1, evictWaitMs: 500 });
		const order = [];
		const exited1 = Promise.withResolvers();
		const owner1 = { isParked: () => false, evict: () => {} };
		const owner2 = { isParked: () => false, evict: () => {} };

		const start1 = gov.wrapStartTransport(owner1, async () => {
			order.push("spawn-1");
			return {
				connection: {},
				exited: exited1.promise,
				close() {
					order.push("close-1");
					setTimeout(() => {
						order.push("exit-1");
						exited1.resolve(0);
					}, 30);
				},
			};
		});
		const start2 = gov.wrapStartTransport(owner2, async () => {
			order.push("spawn-2");
			return { connection: {}, exited: new Promise(() => {}), close() {} };
		});

		const rel1 = await gov.acquireStep();
		gov.markStepStart(owner1);
		await start1({});
		gov.markStepEnd(owner1);
		rel1();

		const rel2 = await gov.acquireStep();
		gov.markStepStart(owner2);
		await start2({});
		gov.markStepEnd(owner2);
		rel2();

		expect(order).toEqual(["spawn-1", "close-1", "exit-1", "spawn-2"]);
		gov.dispose();
	});

	test("surfaces ACCOUNT_DISABLED 403 instead of ChunkIngestError when ban notice arrives during prefix ingestion", async () => {
		const controller = createTransportController();
		const conn = {
			async prompt() {
				controller.noteIngestUpdate({
					sessionUpdate: "agent_message_chunk",
					content: {
						type: "text",
						text: "⚠ This service has been disabled in this account for violation of Terms of Service.",
					},
				});
				return { stopReason: "end_turn" };
			},
			async cancel() {},
		};
		class FakeHttpError extends Error {
			constructor(msg, status, extra) {
				super(msg);
				this.status = status;
				Object.assign(this, extra);
			}
		}

		let caught = null;
		try {
			await sendIngestChunk(conn, "s1", [{ type: "text", text: "chunk" }], controller, {
				initialDelayMs: 50,
				retryMs: 50,
				ProviderHttpError: FakeHttpError,
			});
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(FakeHttpError);
		expect(caught.status).toBe(403);
		expect(caught.code).toBe("ACCOUNT_DISABLED");
	});

	test("tipRegistry sheds old raw texts under maxTextBytes while preserving stateless SHA-256 lookup", () => {
		const reg = createTipRegistry({ maxTips: 16, maxTextBytes: 1_000 });
		const digest = (msgs) => JSON.stringify(msgs.map((m) => m.content));

		const prompts = [];
		for (let i = 0; i < 6; i += 1) {
			const u = { role: "user", content: [{ type: "text", text: `turn-${i}-` + "a".repeat(350) }] };
			const a = { role: "assistant", content: [{ type: "text", text: `reply-${i}` }] };
			prompts.push([u, a]);
			const d = transcriptDigest([u, a]);
			reg.record({
				conversationId: `conv-${i}`,
				digest: d,
				noThinkingDigest: d,
				geminiDir: "/g/acct",
				systemHash: "scope-1",
				messages: [u, a],
				transcriptDigest: digest,
			});
		}

		expect(reg.size()).toBe(6);
		expect(reg.retainedTextBytes()).toBeLessThanOrEqual(1_000);

		// Even oldest tip (whose raw text was shed!) MUST still match stateless SHA-256 lookup!
		const followUp = { role: "user", content: [{ type: "text", text: "next" }] };
		const hitOldest = reg.findRestorableTip([...prompts[0], followUp], {
			geminiDir: "/g/acct",
			systemHash: "scope-1",
			transcriptDigest,
			stableStringifyJson,
		});
		expect(hitOldest?.conversationId).toBe("conv-0");

		// A single oversized transcript (> maxTextBytes) stores zero raw texts yet still indexes digest.
		const hugeU = { role: "user", content: [{ type: "text", text: "H".repeat(2_000) }] };
		const hugeA = { role: "assistant", content: [{ type: "text", text: "ok" }] };
		const hugeD = transcriptDigest([hugeU, hugeA]);
		reg.record({
			conversationId: "conv-huge",
			digest: hugeD,
			noThinkingDigest: hugeD,
			geminiDir: "/g/acct",
			systemHash: "scope-1",
			messages: [hugeU, hugeA],
			transcriptDigest: digest,
		});
		expect(reg.retainedTextBytes()).toBeLessThanOrEqual(1_000);
		expect(
			reg.findRestorableTip([hugeU, hugeA, followUp], {
				geminiDir: "/g/acct",
				systemHash: "scope-1",
				transcriptDigest,
				stableStringifyJson,
			})?.conversationId,
		).toBe("conv-huge");
	});

	test("pruneStaleAgyDisk removes expired conversations and superseded binaries while keeping protected and fresh files", async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-disk-gc-"));
		const geminiRoot = path.join(tmpDir, "gemini");
		const acctApp = path.join(geminiRoot, "acct1", "antigravity-cli");
		const convDir = path.join(acctApp, "conversations");
		const brainDir = path.join(acctApp, "brain");
		const annDir = path.join(acctApp, "annotations");
		const binRoot = path.join(tmpDir, "bin");

		fs.mkdirSync(convDir, { recursive: true });
		fs.mkdirSync(brainDir, { recursive: true });
		fs.mkdirSync(annDir, { recursive: true });
		fs.mkdirSync(path.join(binRoot, "1.5.25"), { recursive: true });
		fs.mkdirSync(path.join(binRoot, "1.5.30"), { recursive: true });

		const oldId = "11111111-1111-4111-8111-111111111111";
		const protectedId = "22222222-2222-4222-8222-222222222222";
		const freshWalId = "33333333-3333-4333-8333-333333333333";
		const orphanId = "44444444-4444-4444-8444-444444444444";

		const nowMs = Date.now();
		const oldSec = (nowMs - 48 * 3600_000) / 1000;
		const freshSec = (nowMs - 60_000) / 1000;

		// Token file must NEVER be touched
		const tokenFile = path.join(acctApp, "antigravity-oauth-token");
		fs.writeFileSync(tokenFile, "{}");
		fs.utimesSync(tokenFile, oldSec, oldSec);

		// Expired conversation + brain + annotation
		for (const f of [`${oldId}.db`, `${oldId}.db-wal`, `${oldId}.db-shm`, `${oldId}.db.checkpoints`]) {
			const p = path.join(convDir, f);
			fs.writeFileSync(p, "old");
			fs.utimesSync(p, oldSec, oldSec);
		}
		fs.mkdirSync(path.join(brainDir, oldId), { recursive: true });
		fs.utimesSync(path.join(brainDir, oldId), oldSec, oldSec);
		fs.writeFileSync(path.join(annDir, `${oldId}.pbtxt`), "old");
		fs.utimesSync(path.join(annDir, `${oldId}.pbtxt`), oldSec, oldSec);

		// Protected old conversation
		fs.writeFileSync(path.join(convDir, `${protectedId}.db`), "prot");
		fs.utimesSync(path.join(convDir, `${protectedId}.db`), oldSec, oldSec);

		// Old .db with fresh -wal (still active!)
		fs.writeFileSync(path.join(convDir, `${freshWalId}.db`), "db");
		fs.utimesSync(path.join(convDir, `${freshWalId}.db`), oldSec, oldSec);
		fs.writeFileSync(path.join(convDir, `${freshWalId}.db-wal`), "wal");
		fs.utimesSync(path.join(convDir, `${freshWalId}.db-wal`), freshSec, freshSec);

		// Old orphan brain dir
		fs.mkdirSync(path.join(brainDir, orphanId), { recursive: true });
		fs.utimesSync(path.join(brainDir, orphanId), oldSec, oldSec);

		// Binaries: 1.5.25 (old superseded) vs 1.5.30 (active in install.json)
		const agyExe = process.platform === "win32" ? "agy.exe" : "agy";
		fs.writeFileSync(path.join(binRoot, "install.json"), JSON.stringify({ version: "1.5.30", checkedAt: nowMs }));
		fs.writeFileSync(path.join(binRoot, "1.5.25", agyExe), "oldbin");
		fs.utimesSync(path.join(binRoot, "1.5.25"), oldSec, oldSec);
		fs.writeFileSync(path.join(binRoot, "1.5.30", agyExe), "curbin");

		const res = await pruneStaleAgyDisk({
			geminiRoot,
			conversationMaxAgeMs: 24 * 3600_000,
			isConversationProtected: (id) => id === protectedId,
			now: () => nowMs,
		});

		expect(res).toEqual({ conversationsRemoved: 1, orphansRemoved: 1, binariesRemoved: 1 });
		expect(fs.existsSync(path.join(convDir, `${oldId}.db`))).toBe(false);
		expect(fs.existsSync(path.join(brainDir, oldId))).toBe(false);
		expect(fs.existsSync(path.join(annDir, `${oldId}.pbtxt`))).toBe(false);
		expect(fs.existsSync(path.join(convDir, `${protectedId}.db`))).toBe(true);
		expect(fs.existsSync(path.join(convDir, `${freshWalId}.db`))).toBe(true);
		expect(fs.existsSync(path.join(brainDir, orphanId))).toBe(false);
		expect(fs.existsSync(tokenFile)).toBe(true);
		expect(fs.existsSync(path.join(binRoot, "1.5.25"))).toBe(false);
		expect(fs.existsSync(path.join(binRoot, "1.5.30", agyExe))).toBe(true);
	});

	test("pruneStaleAgyDisk enforces maxDiskBytes and minFreeBytes via LRU while sparing active conversations and syncing tipRegistry", async () => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-disk-budget-"));
		const geminiRoot = path.join(tmpDir, "gemini");
		const acctApp = path.join(geminiRoot, "acct1", "antigravity-cli");
		const convDir = path.join(acctApp, "conversations");
		const brainDir = path.join(acctApp, "brain");
		const logDir = path.join(acctApp, "log");
		const crashesDir = path.join(acctApp, "crashes");

		fs.mkdirSync(convDir, { recursive: true });
		fs.mkdirSync(brainDir, { recursive: true });
		fs.mkdirSync(logDir, { recursive: true });
		fs.mkdirSync(crashesDir, { recursive: true });

		const nowMs = Date.now();
		const sec = (ageMs) => (nowMs - ageMs) / 1000;

		const idActiveOld = "11111111-1111-4111-8111-111111111111";
		const idUnprotOld = "22222222-2222-4222-8222-222222222222";
		const idProtOld = "33333333-3333-4333-8333-333333333333";
		const idProtNew = "44444444-4444-4444-8444-444444444444";

		const tipReg = createTipRegistry();
		const msg = (text) => ({ role: "user", content: [{ type: "text", text }], timestamp: 1 });
		const asst = (text) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: 2 });
		for (const [idx, id] of [idProtOld, idProtNew].entries()) {
			const u = msg(`prompt-${idx}`);
			const a = asst(`reply-${idx}`);
			const d = transcriptDigest([u, a]);
			tipReg.record({
				conversationId: id,
				digest: d,
				noThinkingDigest: d,
				geminiDir: path.join(geminiRoot, "acct1"),
				systemHash: "s1",
				messages: [u, a],
				transcriptDigest,
			});
			tipReg.recordCheckpoint({
				conversationId: id,
				digest: d,
				checkpoint: { steps: 2, generations: 1, executions: 1 },
				geminiDir: path.join(geminiRoot, "acct1"),
				systemHash: "s1",
			});
		}

		// Create 4 fresh conversations (all < 1h old, so TTL=24h would keep all 4), each 1000 bytes (.db + brain).
		for (const [id, ageMs] of [
			[idActiveOld, 300_000],
			[idUnprotOld, 240_000],
			[idProtOld, 180_000],
			[idProtNew, 60_000],
		]) {
			const dbPath = path.join(convDir, `${id}.db`);
			fs.writeFileSync(dbPath, "D".repeat(600));
			fs.utimesSync(dbPath, sec(ageMs), sec(ageMs));
			const bDir = path.join(brainDir, id);
			fs.mkdirSync(bDir, { recursive: true });
			fs.writeFileSync(path.join(bDir, "transcript.jsonl"), "B".repeat(400));
			fs.utimesSync(bDir, sec(ageMs), sec(ageMs));
		}

		// Create stale vs fresh junk (.tmp, acp-server log, crash dump).
		const staleTmp = path.join(acctApp, "antigravity-oauth-token.123.tmp");
		const freshTmp = path.join(convDir, "fresh.tmp");
		const staleLog = path.join(logDir, "acp-server-old.log");
		const staleCrash = path.join(crashesDir, "dump.dmp");
		fs.writeFileSync(staleTmp, "T".repeat(100));
		fs.utimesSync(staleTmp, sec(600_000), sec(600_000));
		fs.writeFileSync(freshTmp, "F".repeat(50));
		fs.utimesSync(freshTmp, sec(30_000), sec(30_000));
		fs.writeFileSync(staleLog, "L".repeat(500));
		fs.utimesSync(staleLog, sec(600_000), sec(600_000));
		fs.writeFileSync(staleCrash, "C".repeat(500));
		fs.utimesSync(staleCrash, sec(600_000), sec(600_000));

		// Cap at 2100 bytes: 4 conversations = 4000 bytes (+50 freshTmp) -> must evict
		// idUnprotOld (unprotected) and idProtOld (oldest protected inactive) to reach <= 2100 bytes,
		// while sparing idActiveOld (active) and idProtNew (newest)!
		const evicted = [];
		const res = await pruneStaleAgyDisk({
			geminiRoot,
			conversationMaxAgeMs: 24 * 3600_000,
			maxDiskBytes: 2100,
			minFreeBytes: 1000,
			statfs: async () => ({ bavail: 10, bsize: 1024 }), // 10 KiB free > 1000
			isConversationActive: (id) => id === idActiveOld,
			isConversationProtected: (id) => tipReg.has(id) || tipReg.hasCheckpointFor(id),
			onEvictConversation: (id) => {
				evicted.push(id);
				tipReg.evictConversation(id);
			},
			now: () => nowMs,
		});

		expect(res.conversationsRemoved).toBe(2);
		expect(evicted).toEqual([idUnprotOld, idProtOld]);
		expect(fs.existsSync(path.join(convDir, `${idActiveOld}.db`))).toBe(true);
		expect(fs.existsSync(path.join(convDir, `${idUnprotOld}.db`))).toBe(false);
		expect(fs.existsSync(path.join(convDir, `${idProtOld}.db`))).toBe(false);
		expect(fs.existsSync(path.join(convDir, `${idProtNew}.db`))).toBe(true);
		// Synced tipRegistry: evicted idProtOld tip & checkpoint are gone; idProtNew survives.
		expect(tipReg.has(idProtOld)).toBe(false);
		expect(tipReg.hasCheckpointFor(idProtOld)).toBe(false);
		expect(tipReg.has(idProtNew)).toBe(true);
		expect(tipReg.hasCheckpointFor(idProtNew)).toBe(true);
		// Stale junk removed; fresh .tmp spared.
		expect(fs.existsSync(staleTmp)).toBe(false);
		expect(fs.existsSync(staleLog)).toBe(false);
		expect(fs.existsSync(staleCrash)).toBe(false);
		expect(fs.existsSync(freshTmp)).toBe(true);

		// Now simulate critically low filesystem free space (free=500, minFreeBytes=2000 -> reclaim >= 1500):
		// Only idProtNew is non-active -> evicts idProtNew even though total bytes <= maxDiskBytes!
		const resFree = await pruneStaleAgyDisk({
			geminiRoot,
			conversationMaxAgeMs: 24 * 3600_000,
			maxDiskBytes: 10_000,
			minFreeBytes: 2000,
			statfs: async () => ({ bavail: 1, bsize: 500 }),
			isConversationActive: (id) => id === idActiveOld,
			isConversationProtected: (id) => tipReg.has(id) || tipReg.hasCheckpointFor(id),
			onEvictConversation: (id) => tipReg.evictConversation(id),
			now: () => nowMs,
		});
		expect(resFree.conversationsRemoved).toBe(1);
		expect(fs.existsSync(path.join(convDir, `${idProtNew}.db`))).toBe(false);
		expect(fs.existsSync(path.join(convDir, `${idActiveOld}.db`))).toBe(true);
	});

	test("createEnhancedStartTransport passes --disable-telemetry and --log-file /dev/null unless opted out", async () => {
		const { createEnhancedStartTransport } = await import("../src/transport.mjs");
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-transport-args-"));
		const spawned = [];
		const origSpawn = Bun.spawn;
		Bun.spawn = (args, opts) => {
			spawned.push({ args, opts });
			throw new Error("stop after capturing args");
		};
		try {
			const makeApi = () => ({
				resolveAgyBinary: async () => "/usr/local/bin/agy",
				agyCredentialEnv: () => ({}),
				McpBridge: class {
					port = 12345;
					close() {}
				},
				ClientSideConnection: class {},
				ndJsonStream: () => ({}),
			});
			const startDefault = createEnhancedStartTransport(makeApi(), createTransportController(), {});
			await expect(
				startDefault({ geminiDir: tmpDir, cwd: tmpDir, tools: [], onCall: async () => ({}), onUpdate: () => {} }),
			).rejects.toThrow("stop after capturing args");
			expect(spawned[0].args).toContain("--disable-telemetry");
			if (process.platform !== "win32") {
				const idx = spawned[0].args.indexOf("--log-file");
				expect(idx).toBeGreaterThan(-1);
				expect(spawned[0].args[idx + 1]).toBe("/dev/null");
			}

			const startOptOut = createEnhancedStartTransport(makeApi(), createTransportController(), {
				AGY_ENABLE_TELEMETRY: "1",
				AGY_KEEP_FILE_LOGS: "1",
			});
			await expect(
				startOptOut({ geminiDir: tmpDir, cwd: tmpDir, tools: [], onCall: async () => ({}), onUpdate: () => {} }),
			).rejects.toThrow("stop after capturing args");
			expect(spawned[1].args).not.toContain("--disable-telemetry");
			expect(spawned[1].args).not.toContain("--log-file");
		} finally {
			Bun.spawn = origSpawn;
		}
	});
});

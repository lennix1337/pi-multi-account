import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { mock, type TestContext } from "node:test";
import { ModelRuntime, VERSION as PI_HOST_VERSION } from "@earendil-works/pi-coding-agent";
import { piAutoPersistsSelectedModel, piHasContextWithSystem } from "../pi-contract.ts";
import { childFacingAuthEntryForSlot } from "../slot-proxy-auth.ts";
import { publishedRouteFor } from "../slot-proxy.ts";
import { XAI_SUBSCRIPTION_USAGE_URL, ZAI_CODING_CN_USAGE_URL } from "../usage.ts";

function usesModernAgentContext(version: string): boolean {
	const [major = 0, minor = 0] = version.replace(/^v/, "").split(".").map(Number);
	return major > 0 || (major === 0 && minor >= 86);
}

const AGENT_DIR = mkdtempSync(join(tmpdir(), "pmacct-test-"));
process.env.PI_CODING_AGENT_DIR = AGENT_DIR;
delete process.env.AGY_BIN;
const SLOT_PROXY_PORT_POOL = await Promise.all(
	Array.from({ length: 1024 }, async () => {
		const server = createServer();
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", resolve);
		});
		server.unref();
		return server;
	}),
);
function takeSlotProxyPort(): number {
	const server = SLOT_PROXY_PORT_POOL.pop();
	assert.ok(server, "the reserved slot-proxy port pool is exhausted; raise its size");
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	server.close();
	return address.port;
}
function currentSlotProxyPort(): number {
	return Number(process.env.PI_MULTI_ACCOUNT_SLOT_PROXY_PORT);
}
const CURSOR_ROOT = join(AGENT_DIR, "cursor-provider");
process.env.PI_CURSOR_PROVIDER_ROOT = CURSOR_ROOT;

const CURSOR_PROVIDER_STUB = `export const FALLBACK_MODELS = [
	{ id: "cursor-grok-4.6", name: "Grok 4.6", reasoning: true, input: ["text"] },
	{ id: "composer-2.5", name: "Composer 2.5", reasoning: true, input: ["text"] },
];
export async function ensureCursorProxy() {
	return 41999;
}
export function registerCursorProvider(pi, id, _port, models) {
	pi.registerProvider(id, { name: \`Cursor (\${id})\`, models });
}
`;

const CURSOR_REFRESH_LOG = join(AGENT_DIR, "cursor-refresh-calls.json");
const CURSOR_AUTH_STUB = `import { appendFileSync } from "node:fs";
export async function refreshCursorToken(token) {
	appendFileSync(${JSON.stringify(CURSOR_REFRESH_LOG)}, JSON.stringify(token) + "\\n");
	return { access: "rotated-access:" + token, refresh: "rotated-refresh:" + token, expires: 4102444800000 };
}
`;

function cursorRefreshCalls(): string[] {
	if (!existsSync(CURSOR_REFRESH_LOG)) return [];
	return readFileSync(CURSOR_REFRESH_LOG, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as string);
}

function installCursorProvider() {
	mkdirSync(CURSOR_ROOT, { recursive: true });
	writeFileSync(join(CURSOR_ROOT, "cursor-shared.ts"), CURSOR_PROVIDER_STUB);
	writeFileSync(join(CURSOR_ROOT, "auth.ts"), CURSOR_AUTH_STUB);
	rmSync(CURSOR_REFRESH_LOG, { force: true });
}

function uninstallCursorProvider() {
	rmSync(CURSOR_ROOT, { recursive: true, force: true });
}


const {
	default: piMultiAccount,
	explicitCliSelections,
	canPersistRefreshedCredentials,
	mergeRefreshedCredentials,
	modelIdentityKey,
	isTemporaryApiThrottle,
	modelQualityBand,
	removeCredentialFromAuthStorage,
	persistRefreshedCredentials,
	sameModelIdentity,
} = (await import("../index.ts")) as {
	default: (pi: any) => void;
	explicitCliSelections: (
		argv?: readonly string[],
	) => { model: boolean; thinking: boolean };
	canPersistRefreshedCredentials: (
		authStorage: any,
		authWritable?: () => boolean,
	) => boolean;
	mergeRefreshedCredentials: (credentials: any, refreshed: any) => any;
	isTemporaryApiThrottle: (errorText: string) => boolean;
	modelIdentityKey: (modelId: string) => string;
	modelQualityBand: (modelId: string, provider?: string) => "apex" | "frontier" | "balanced" | "fast" | undefined;
	removeCredentialFromAuthStorage: (authStorage: any, provider: string) => Promise<boolean>;
	persistRefreshedCredentials: (
		authStorage: any,
		provider: string,
		credential: Record<string, unknown>,
		io?: {
			read?: () => Record<string, any>;
			write?: (data: Record<string, any>) => void;
		},
	) => Promise<boolean>;
	sameModelIdentity: (a: string | undefined, b: string | undefined) => boolean;
};

test("explicit CLI selection detection follows Pi option parsing", () => {
	assert.deepEqual(
		explicitCliSelections([
			"node",
			"pi",
			"--model",
			"openai/gpt-5.5",
			"--thinking",
			"high",
		]),
		{ model: true, thinking: true },
	);
	for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
		assert.equal(
			explicitCliSelections(["node", "pi", "--thinking", level]).thinking,
			true,
		);
	}
	assert.deepEqual(
		explicitCliSelections([
			"node",
			"pi",
			"--model",
			"openrouter/acme:model/v1.2+fast@2026-09-01:high",
		]),
		{ model: true, thinking: false },
		"a model suffix cannot be classified until the session catalog is available",
	);
	assert.deepEqual(
		explicitCliSelections(["node", "pi", "--thinking", "invalid"]),
		{ model: false, thinking: false },
	);
	assert.deepEqual(
		explicitCliSelections([
			"node",
			"pi",
			"--model",
			"openrouter/acme:model/v1.2+fast@2026-09-01:turbo",
		]),
		{ model: true, thinking: false },
	);
	assert.deepEqual(
		explicitCliSelections(["node", "pi", "--", "--model", "openai/gpt-5.5:high"]),
		{ model: false, thinking: false },
	);
	assert.deepEqual(
		explicitCliSelections(["node", "pi", "--models", "openai/*:high"]),
		{ model: false, thinking: false },
	);
});

test("model identity folds Cursor effort suffixes and the cursor- prefix", () => {
	assert.equal(modelIdentityKey("cursor-grok-4.6-high"), "grok-4.6");
	assert.equal(modelIdentityKey("cursor-grok-4.6"), "grok-4.6");
	assert.equal(modelIdentityKey("grok-4.6"), "grok-4.6");
	assert.equal(modelIdentityKey("cursor-grok-4.6-high-fast"), "grok-4.6");
	assert.ok(sameModelIdentity("cursor-grok-4.6-high", "cursor-grok-4.6"));
	assert.ok(sameModelIdentity("cursor-grok-4.6-high", "grok-4.6"));
	assert.ok(!sameModelIdentity("cursor-grok-4.6", "claude-4-sonnet"));
	assert.ok(!sameModelIdentity("gpt-5.4", "gpt-5.4-mini"));
	assert.ok(!sameModelIdentity("k3", "k3-256k"));
});

test("cross-provider quality bands quarantine Astra/Fable above ordinary frontier", () => {
	assert.equal(modelQualityBand("gpt-6-astra", "openai-codex-account-2"), "apex");
	assert.equal(modelQualityBand("claude-fable-5-1", "anthropic-account-2"), "apex");
	assert.equal(modelQualityBand("anthropic/claude-fable-5.1", "openrouter"), "apex");
	assert.equal(
		modelQualityBand("claude-fable-5-1-high", "cursor"),
		undefined,
		"metadata-divergent Cursor aliases are not calibrated as native Fable peers",
	);
	assert.equal(modelQualityBand("gpt-5.6-sol"), "frontier");
	assert.equal(modelQualityBand("claude-opus-5"), "frontier");
	assert.equal(modelQualityBand("composer-2.5"), "frontier");
	assert.equal(modelQualityBand("qwen3.8-max"), "frontier");
	assert.equal(modelQualityBand("glm-5.2:cloud"), "frontier");
	assert.equal(modelQualityBand("gpt-5.6-terra"), "balanced");
	assert.equal(modelQualityBand("claude-sonnet-4-6"), "balanced");
	assert.equal(modelQualityBand("gpt-5.6-luna"), "fast");
	assert.equal(modelQualityBand("claude-haiku-4-5"), "fast");
});

const AUTH = join(AGENT_DIR, "auth.json");
const PROXY_OAUTH_SIDECAR = join(AGENT_DIR, "pi-multi-account-proxy-oauth.json");
const CONFIG = join(AGENT_DIR, "provider-failover.json");
const STATE = join(AGENT_DIR, "provider-failover-state.json");
const SETTINGS = join(AGENT_DIR, "settings.json");
const MODELS = join(AGENT_DIR, "models.json");
const DEBUG_LOG = join(AGENT_DIR, "provider-failover-debug.log");

function readDebugLog(): Array<Record<string, any>> {
	try {
		return readFileSync(DEBUG_LOG, "utf8")
			.split("\n")
			.filter((l) => l.trim())
			.map((l) => JSON.parse(l));
	} catch {
		return [];
	}
}

type Credential = {
	type?: string;
	access?: string;
	refresh?: string;
	expires?: number;
	key?: string;
	accountId?: string;
};
type Account = Record<string, Credential>;

function codexAccessToken(
	workspaceId: string,
	accountUserId: string,
	tokenVersion = "1",
): string {
	const payload = Buffer.from(
		JSON.stringify({
			"https://api.openai.com/auth": {
				chatgpt_account_id: workspaceId,
				chatgpt_account_user_id: accountUserId,
			},
		}),
	).toString("base64url");
	return `eyJhbGciOiJub25lIn0.${payload}.${tokenVersion}`;
}

function legacyCodexAccessToken(
	workspaceId: string,
	userId: string,
	tokenVersion = "1",
): string {
	const payload = Buffer.from(
		JSON.stringify({
			"https://api.openai.com/auth": {
				chatgpt_account_id: workspaceId,
				chatgpt_user_id: userId,
			},
		}),
	).toString("base64url");
	return `eyJhbGciOiJub25lIn0.${payload}.${tokenVersion}`;
}

function xaiAccessToken(userId: string, tokenVersion = "1"): string {
	const payload = Buffer.from(
		JSON.stringify({ sub: userId, principal_id: userId }),
	).toString("base64url");
	return `eyJhbGciOiJub25lIn0.${payload}.${tokenVersion}`;
}

const TWO_ACCOUNTS: Account = {
	anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
	"openai-codex-account-2": {
		type: "oauth",
		access: "c-tok-2",
		refresh: "c-ref-2",
		accountId: "codex-2",
	},
};
const ONE_ACCOUNT: Account = {
	anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
};

let messageTimestamp = 1;

const liveFixtures = new Set<() => Promise<unknown>>();
const fixtureInfo = new WeakMap<() => Promise<unknown>, { id: number; line: number | null; active: () => boolean }>();
let nextFixtureId = 0;
function activeFixtures() {
	return [...liveFixtures].flatMap((shutdown) => {
		const info = fixtureInfo.get(shutdown);
		return info?.active() ? [{ id: info.id, line: info.line }] : [];
	});
}

function setup(opts: {
	accounts?: Account;
	current?: { provider: string; id: string };
	sessionId?: string;
	branch?: Record<string, unknown>[];
	config?: Record<string, unknown>;
	idle?: boolean;
	aborted?: boolean;
	seedCooldownsMsFromNow?: Record<string, number>;
	seedState?: Record<string, unknown>;
	setModelFailures?: string[];
	// external: Pi 1.1 rejects proxy api_key auth if a later registration omits apiKey.
	checkProxyAuth?: boolean;
	setModelBlocks?: () => Promise<void>;
	forceRefreshResults?: Record<
		string,
		| { status: "refreshed" }
		| { status: "terminal"; error: string }
		| { status: "transient"; error: string }
	>;
	compactionAuth?: {
		ok: boolean;
		error?: string;
		apiKey?: string;
		headers?: Record<string, string>;
	};
	compactFn?: (...args: any[]) => Promise<any>;
	// external: Pi 0.84.3 and later can report cancellation without calling compact callbacks.
	compactSilent?: boolean;
	contextUsage?: {
		tokens: number | null;
		contextWindow: number;
		percent: number | null;
	};
	continueThrows?: string;
	continueBlocks?: () => Promise<void>;
	omitContinueAgent?: boolean;
	omitSendUserMessage?: boolean;
	sendUserMessageRejects?: number;
	sendUserMessageBlocks?: () => Promise<void>;
	hostCodexModels?: string[];
	hostModelsByProvider?: Record<string, string[]>;
	unknownProviders?: string[];
	thinkingLevel?: string;
	modelSetThinkingLevel?: string;
	modelThinkingLevelSelectDelivery?: "before" | "after";
	thinkingLevelSelectDelivery?: "sync" | "delayed";
	thinkingCaps?: Record<string, string>;
	settings?: { defaultProvider: string; defaultModel: string };
	subagentChild?: boolean;
	piWebHost?: boolean;
	independentRoots?: boolean;
	cliArgs?: string[];
	hostAuthStorage?: "pi-0.84";
	preserveConfig?: boolean;
	reuseSlotProxyPort?: boolean;
	slotProxyPort?: number;
}) {
	if (opts.slotProxyPort !== undefined) {
		process.env.PI_MULTI_ACCOUNT_SLOT_PROXY_PORT = String(opts.slotProxyPort);
	} else if (!opts.reuseSlotProxyPort) {
		process.env.PI_MULTI_ACCOUNT_SLOT_PROXY_PORT = String(takeSlotProxyPort());
	}
	const accounts = opts.accounts ?? TWO_ACCOUNTS;
	writeFileSync(AUTH, JSON.stringify(accounts));
	if (!opts.preserveConfig) writeFileSync(
		CONFIG,
		JSON.stringify({
			enabled: true,
			autoContinue: true,
			autoDiscover: true,
			autoDiscoverModels: false,
			showUsage: false,
			fallbacks: [],
			...(opts.config ?? {}),
		}),
	);

	if (opts.seedState) {
		writeFileSync(STATE, JSON.stringify(opts.seedState));
	} else if (opts.seedCooldownsMsFromNow) {
		const now = Date.now();
		const exhaustedUntilByProvider: Record<string, number> = {};
		for (const [provider, ms] of Object.entries(opts.seedCooldownsMsFromNow)) {
			exhaustedUntilByProvider[provider] = now + ms;
		}
		writeFileSync(
			STATE,
			JSON.stringify({
				stateVersion: 4,
				exhaustedUntilByProvider,
				lastProbeAtByProvider: {},
				invalidatedByProvider: {},
				lastSwitches: [],
			}),
		);
	} else {
		rmSync(STATE, { force: true });
	}
	if (opts.settings) {
		writeFileSync(SETTINGS, JSON.stringify(opts.settings));
	} else {
		rmSync(SETTINGS, { force: true });
	}

	const known = new Set<string>(
		Object.keys(accounts).filter((id) => !opts.unknownProviders?.includes(id)),
	);
	const registeredModels = new Map<string, any[]>();
	const providerConfigs = new Map<string, any>();
	const mkModel = (provider: string, id: string) => ({ provider, id });
	const rec = {
		sent: [] as Array<{ prompt: string; options?: Record<string, unknown> }>,
		continueCalls: [] as Array<{ options?: Record<string, unknown> }>,
		setModels: [] as string[],
		notifies: [] as string[],
		statuses: [] as Array<{ key: string; value: string | undefined }>,
		compacts: [] as Array<Record<string, unknown>>,
		customMessages: [] as Array<{ message: any; options?: any }>,
		compactionAuthFor: [] as string[],
		thinkingLevels: [] as string[],
		registrations: [] as Array<{
			provider: string;
			models: number | undefined;
			baseUrl: string | undefined;
		}>,
		catalogSnapshots: [] as any[],
		usageSnapshots: [] as any[],
		recoveryEvents: [] as any[],
		completionRouters: [] as Array<{
			select: (request: any) => any;
			onAttempt?: (attempt: any) => any;
		}>,
		aborts: 0,
		authReloads: 0,
	};
	// external: Pi clamps its mutable session thinking level to the selected model.
	const THINKING_ORDER = [
		"off",
		"minimal",
		"low",
		"medium",
		"high",
		"xhigh",
		"max",
	];
	let sessionThinkingLevel = opts.thinkingLevel ?? "high";
	const clampThinking = (level: string) => {
		const cap = opts.thinkingCaps?.[ctx.model?.provider ?? ""];
		if (!cap) return level;
		return THINKING_ORDER.indexOf(level) > THINKING_ORDER.indexOf(cap)
			? cap
			: level;
	};
	let idle = opts.idle ?? true;
	// external: Pi runs all registered handlers and threads context results through them.
	const events: Record<string, Array<(event: any, ctx?: any) => any>> = {};
	const busEvents = new Map<string, Array<(payload: any) => void>>();
	const commands: Record<string, (args: string, ctx: any) => any> = {};
	const completions: Record<string, (prefix: string) => any> = {};
	const pendingThinkingLevelSelects: Array<{
		delivery: Promise<void>;
		release?: () => void;
	}> = [];

	const ctx: any = {
		sessionManager: { getSessionId: () => opts.sessionId ?? "test-session" },
		model: opts.current
			? mkModel(opts.current.provider, opts.current.id)
			: undefined,
		isIdle: () => idle,
		// external: Pi ctx.compact resolves through callbacks rather than its return value.
		compact: (options?: { onComplete?: (r: unknown) => void; onError?: (e: Error) => void }) => {
			rec.compacts.push(options ?? {});
			if (opts.compactSilent) return;
			queueMicrotask(() => options?.onComplete?.({ summary: "test summary" }));
		},
		signal: { aborted: opts.aborted ?? false },
		hasPendingMessages: () => false,
		abort: () => {
			rec.aborts++;
			ctx.signal.aborted = true;
		},
		ui: {
			notify: (message: string) => rec.notifies.push(message),
			setStatus: (key: string, value: string | undefined) =>
				rec.statuses.push({ key, value }),
		},
		modelRegistry: {
			find: (provider: string, id: string) => {
				const models = registeredModels.get(provider);
				if (models) return models.find((model) => model.id === id);
				return known.has(provider) ? mkModel(provider, id) : undefined;
			},
			getProvider: () => ({ streamSimple: async function* () {} }),
			getAll: () =>
				[...known].flatMap((provider) => {
					const hostModels = opts.hostModelsByProvider?.[provider];
					if (hostModels) return hostModels.map((id) => mkModel(provider, id));
					if (opts.hostCodexModels && provider === "openai-codex") {
						return opts.hostCodexModels.map((id) => mkModel(provider, id));
					}
					return (
						registeredModels.get(provider) ?? [
							mkModel(provider, "claude-opus-4-8"),
						]
					);
				}),
			authStorage:
				opts.hostAuthStorage === "pi-0.84"
					? {
							reload: () => {
								rec.authReloads++;
							},
							read: async (provider: string) =>
								JSON.parse(readFileSync(AUTH, "utf8"))[provider],
							list: async () =>
								Object.entries(
									JSON.parse(readFileSync(AUTH, "utf8")) as Record<string, any>,
								).map(([providerId, credential]) => ({
									providerId,
									type: credential.type,
								})),
							modify: async (
								provider: string,
								fn: (current: any) => any | Promise<any>,
							) => {
								const data = JSON.parse(readFileSync(AUTH, "utf8"));
								const next = await fn(data[provider]);
								if (next === undefined) return data[provider];
								writeFileSync(
									AUTH,
									JSON.stringify({ ...data, [provider]: next }, null, 2),
								);
								return next;
							},
							delete: async (provider: string) => {
								const data = JSON.parse(readFileSync(AUTH, "utf8"));
								delete data[provider];
								writeFileSync(AUTH, JSON.stringify(data, null, 2));
							},
							hasAuth: (provider: string) => {
								const entry = JSON.parse(readFileSync(AUTH, "utf8"))[provider];
								return !!(entry?.key || entry?.access);
							},
						}
					: {
							reload: () => {
								rec.authReloads++;
							},
								forceRefreshProvider: async (provider: string) =>
									opts.forceRefreshResults?.[provider] ?? {
										status: "terminal",
										error: "refresh_token_invalidated: session has ended",
									},
								delete: async (provider: string) => {
									const data = JSON.parse(readFileSync(AUTH, "utf8"));
									delete data[provider];
									writeFileSync(AUTH, JSON.stringify(data, null, 2));
								},
								hasAuth: (provider: string) => {
								const entry = JSON.parse(readFileSync(AUTH, "utf8"))[provider];
								return !!(entry?.key || entry?.access);
							},
						},
			getProviderAuthStatus: (provider: string) => ({
				configured: known.has(provider),
			}),
			getApiKeyAndHeaders: async (model: { provider: string; id: string }) => {
				rec.compactionAuthFor.push(`${model.provider}/${model.id}`);
				return (
					opts.compactionAuth ?? { ok: false as const, error: "no key in test" }
				);
			},
		},
		getContextUsage: () => opts.contextUsage,
	};

	const dispatchThinkingLevelSelect = (
		payload: { level: string; previousLevel: string },
		delayed = opts.thinkingLevelSelectDelivery === "delayed",
	) => {
		let release: (() => void) | undefined;
		const gate = delayed
			? new Promise<void>((resolve) => {
					release = resolve;
				})
			: undefined;
		const delivery = (async () => {
			if (gate) await gate;
			for (const handler of events.thinking_level_select ?? [])
				await handler(payload, ctx);
		})();
		pendingThinkingLevelSelects.push({ delivery, release });
		return delivery;
	};

	let sendUserMessageRejects = opts.sendUserMessageRejects ?? 0;
	const providerDefinitions = new Map<string, any>();
	const pi: any = {
		events: {
			on: (name: string, handler: (payload: any) => void) => {
				const handlers = busEvents.get(name) ?? [];
				handlers.push(handler);
				busEvents.set(name, handlers);
			},
			emit: (name: string, payload: any) => {
				if (name === "pi:model-catalog:snapshot:v1") rec.catalogSnapshots.push(payload);
				if (name === "pi:usage:snapshot:v1") rec.usageSnapshots.push(payload);
				if (name === "optchat:recovery") rec.recoveryEvents.push(payload);
				for (const handler of busEvents.get(name) ?? []) handler(payload);
			},
		},
		registerProvider: (
			name: string | { id: string },
			providerConfig?: { models?: any[]; baseUrl?: string },
		) => {
			if (typeof name !== "string") {
				const native = name as any;
				providerDefinitions.set(native.id, native);
				providerConfig = {
					...native,
					models: native.id === "anthropic" ? undefined : (native.getAllModels?.() ?? native.getModels()),
					oauth: native.auth.oauth && {
						...native.auth.oauth,
						refreshToken: native.auth.oauth.refresh,
						getApiKey: (credential: any) => credential.access,
					},
				} as any;
				name = native.id as string;
			}
			known.add(name);
			providerConfigs.set(name, providerConfig);
			rec.registrations.push({
				provider: name,
				models: providerConfig?.models?.length,
				baseUrl: providerConfig?.baseUrl,
			});
			if (providerConfig?.models) {
				registeredModels.set(
					name,
					providerConfig.models.map((model) => ({ provider: name, ...model })),
				);
			}
		},
		registerCommand: (
			name: string,
			options: {
				handler: (args: string, ctx: any) => any;
				getArgumentCompletions?: (prefix: string) => any;
			},
		) => {
			commands[name] = options.handler;
			if (options.getArgumentCompletions) completions[name] = options.getArgumentCompletions;
		},
		registerCompletionRouter: (router: {
			select: (request: any) => any;
			onAttempt?: (attempt: any) => any;
		}) => {
			rec.completionRouters.push(router);
		},
		on: (event: string, handler: any) => {
			(events[event] ??= []).push(handler);
		},
		setModel: async (model: any) => {
			const previousModel = ctx.model;
			const target = `${model.provider}/${model.id}`;
			rec.setModels.push(target);
			if (opts.setModelFailures?.includes(target)) return false;
			const config = providerConfigs.get(model.provider);
			if (opts.checkProxyAuth && config?.baseUrl?.startsWith("http://127.0.0.1:") && !config.apiKey) return false;
			if (opts.setModelBlocks) await opts.setModelBlocks();
			ctx.model = mkModel(model.provider, model.id);
			opts.branch?.push({ type: "model_change", provider: model.provider, modelId: model.id });
			// external: Pi clamps thinking level before model_select.
			const previousThinkingLevel = sessionThinkingLevel;
			sessionThinkingLevel = opts.modelSetThinkingLevel ?? clampThinking(sessionThinkingLevel);
			if (sessionThinkingLevel !== previousThinkingLevel) {
				const payload = {
					level: sessionThinkingLevel,
					previousLevel: previousThinkingLevel,
				};
				if (opts.modelThinkingLevelSelectDelivery === "after") {
					dispatchThinkingLevelSelect(payload, true);
				} else {
					for (const handler of events.thinking_level_select ?? [])
						await handler(payload, ctx);
				}
			}
			for (const handler of events.model_select ?? [])
				await handler({ model: ctx.model, previousModel, source: "set" }, ctx);
			return true;
		},
		sendUserMessage: async (prompt: string, options?: Record<string, unknown>) => {
			rec.sent.push({ prompt, options });
			if (sendUserMessageRejects > 0) {
				sendUserMessageRejects--;
				throw new Error("Agent is already processing");
			}
			if (opts.sendUserMessageBlocks) await opts.sendUserMessageBlocks();
		},
		sendMessage: (message: Record<string, unknown>, options?: Record<string, unknown>) => {
			rec.customMessages.push({ message, options });
			return Promise.resolve();
		},
		continueAgent: async (options?: Record<string, unknown>) => {
			rec.continueCalls.push({ options });
			if (opts.continueThrows) throw new Error(opts.continueThrows);
			if (opts.continueBlocks) await opts.continueBlocks();
		},
		appendEntry: (customType: string, data: unknown) => opts.branch?.push({ type: "custom", customType, data }),
		getThinkingLevel: () => sessionThinkingLevel,
		setThinkingLevel: (level: string) => {
			rec.thinkingLevels.push(level);
			const previousLevel = sessionThinkingLevel;
			sessionThinkingLevel = clampThinking(level);
			if (
				opts.thinkingLevelSelectDelivery &&
				sessionThinkingLevel !== previousLevel
			) {
				dispatchThinkingLevelSelect({
					level: sessionThinkingLevel,
					previousLevel,
				});
			}
		},
	};

	if (opts.omitContinueAgent) delete pi.continueAgent;
	if (opts.omitSendUserMessage) delete pi.sendUserMessage;
	(pi as any).__testCompactFn = opts.compactFn;

	const previousSubagentChild = process.env.PI_SUBAGENT_CHILD;
	const previousPiWebHost = process.env.PI_WEB_SESSION;
	const previousIndependentRoots = process.env.PI_MULTI_ACCOUNT_INDEPENDENT_ROOTS;
	const previousArgv = process.argv;
	if (opts.subagentChild) process.env.PI_SUBAGENT_CHILD = "1";
	else delete process.env.PI_SUBAGENT_CHILD;
	if (opts.piWebHost) process.env.PI_WEB_SESSION = "1";
	else delete process.env.PI_WEB_SESSION;
	if (opts.independentRoots) process.env.PI_MULTI_ACCOUNT_INDEPENDENT_ROOTS = "1";
	else delete process.env.PI_MULTI_ACCOUNT_INDEPENDENT_ROOTS;
	process.argv = ["node", "pi", ...(opts.cliArgs ?? [])];
	try {
		piMultiAccount(pi);
	} finally {
		process.argv = previousArgv;
		if (previousSubagentChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
		else process.env.PI_SUBAGENT_CHILD = previousSubagentChild;
		if (previousPiWebHost === undefined) delete process.env.PI_WEB_SESSION;
		else process.env.PI_WEB_SESSION = previousPiWebHost;
		if (previousIndependentRoots === undefined) delete process.env.PI_MULTI_ACCOUNT_INDEPENDENT_ROOTS;
		else process.env.PI_MULTI_ACCOUNT_INDEPENDENT_ROOTS = previousIndependentRoots;
	}

	let active = true;
	const fire = async (event: string, payload: any = {}) => {
		if (event === "session_start") active = true;
		const handlers = events[event];
		if (!handlers || handlers.length === 0) return undefined;
		if (event === "context") {
			// external: Pi calls context handlers before context_with_system handlers.
			let messages = payload?.messages;
			let changed = false;
			for (const handler of [...handlers, ...(events.context_with_system ?? [])]) {
				const out = await handler({ ...payload, messages }, ctx);
				if (out?.messages) {
					messages = out.messages;
					changed = true;
				}
			}
			return changed ? { messages } : undefined;
		}
		if (event === "message_end") {
			let message = payload?.message;
			let changed = false;
			for (const handler of handlers) {
				const out = await handler({ ...payload, message }, ctx);
				if (out?.message) {
					message = out.message;
					changed = true;
				}
			}
			return changed ? { message } : undefined;
		}
		let result: any;
		for (const handler of handlers) {
			const out = await handler(payload, ctx);
			if (out !== undefined) {
				result = out;
				if (out?.cancel) return out;
			}
		}
		if (event === "session_shutdown") active = false;
		return result;
	};
	const setIdle = (value: boolean) => {
		idle = value;
	};
	const setCurrent = (provider: string, id: string) => {
		ctx.model = mkModel(provider, id);
	};
	const setModel = (provider: string, id: string) =>
		pi.setModel(mkModel(provider, id));
	const readState = () => {
		try {
			return JSON.parse(readFileSync(STATE, "utf8"));
		} catch {
			return {};
		}
	};
	const beforeReq = (payload: unknown) => {
		let result: any;
		for (const handler of events.before_provider_request ?? []) {
			const out = handler({ payload }, ctx);
			if (out !== undefined) result = out;
		}
		return result;
	};
	const command = async (args: string) =>
		commands["multi-account"]?.(args, ctx);
	const complete = (prefix: string) => completions["multi-account"]?.(prefix);
	const input = async (text: string, images?: any[]) =>
		fire("input", { type: "input", text, images, source: "interactive" });

	const thinkingLevel = () => sessionThinkingLevel;
	const userSetsThinking = (level: string) => {
		sessionThinkingLevel = clampThinking(level);
	};
	const settleThinkingLevelSelects = async () => {
		while (pendingThinkingLevelSelects.length > 0) {
			const pending = pendingThinkingLevelSelects.splice(0);
			for (const item of pending) item.release?.();
			await Promise.all(pending.map((item) => item.delivery));
		}
	};

	const shutdown = () => fire("session_shutdown", {});
	const fixtureId = ++nextFixtureId;
	const caller = new Error().stack?.split("\n").slice(2)
		.map((line) => line.match(/failover\.test\.ts:(\d+):\d+/)?.[1])
		.find(Boolean);
	liveFixtures.add(shutdown);
	fixtureInfo.set(shutdown, { id: fixtureId, line: caller ? Number(caller) : null, active: () => active });
	return {
		fixtureId,
		ctx,
		rec,
		fire,
		setIdle,
		setCurrent,
		setModel,
		readState,
		beforeReq,
		command,
		complete,
		input,
		thinkingLevel,
		userSetsThinking,
		settleThinkingLevelSelects,
		providerConfigs,
		providerDefinitions,
		completionRouter: () => rec.completionRouters.at(-1),
		emitBus: (name: string, payload: any) => pi.events.emit(name, payload),
		onBus: (name: string, handler: (payload: any) => void) => pi.events.on(name, handler),
		hasHandler: (event: string) => (events[event]?.length ?? 0) > 0,
		prependHandler: (event: string, handler: any) => (events[event] ??= []).unshift(handler),
	};
}

test("account picker filters only its UI and uses the model's native thinking default", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" }, modelSetThinkingLevel: "low", thinkingLevel: "high" });
	t.ctx.hasUI = true;
	t.ctx.modelRegistry.getAvailable = () => t.ctx.modelRegistry.getAll();
	const before = t.ctx.modelRegistry.getAvailable().map((m: any) => `${m.provider}/${m.id}`);
	const provider = t.ctx.model.provider;
	let offered: string[] = [];
	t.ctx.ui.select = async (_title: string, choices: string[]) => { offered = choices; return choices[0]; };
	await t.command("pick");
	assert.deepEqual(offered, [...new Set<string>(before.filter((r: string) => r.startsWith(`${provider}/`)).map((r: string) => r.slice(provider.length + 1)))].sort());
	assert.equal(t.ctx.model.provider, provider);
	assert.equal(t.thinkingLevel(), "low");
	assert.deepEqual(t.ctx.modelRegistry.getAvailable().map((m: any) => `${m.provider}/${m.id}`), before);
});
test("Pi virtual models remain host-owned and never enter account failover", async () => {
	const t = setup({
		current: { provider: "virtual-router", id: "balanced" },
		config: { fallbacks: ["anthropic", "openai-codex-account-2"] },
	});
	t.ctx.model.api = "pi-virtual";
	await t.fire("session_start", {});
	await t.fire("before_agent_start", {});
	await finishError(t, "virtual-router", "balanced", "429 rate limit");
	assert.deepEqual(t.rec.setModels, [], "a virtual selection must remain owned by Pi");

	const originalFind = t.ctx.modelRegistry.find;
	t.ctx.modelRegistry.find = (provider: string, id: string) =>
		provider === "virtual-router"
			? { provider, id, api: "pi-virtual" }
			: originalFind(provider, id);
	await t.command("switch virtual-router/balanced");
	assert.deepEqual(t.rec.setModels, [], "virtual models are not account fallback targets");
	await t.fire("session_shutdown", {});
});


test("cancelled or stale account picker never changes the model", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" }, thinkingLevel: "high" });
	t.ctx.hasUI = true;
	t.ctx.modelRegistry.getAvailable = () => t.ctx.modelRegistry.getAll();
	const original = t.ctx.model;
	t.ctx.ui.select = async () => undefined;
	await t.command("pick");
	assert.equal(t.ctx.model, original);
	t.ctx.ui.select = async (_title: string, choices: string[]) => { t.setIdle(false); return choices[0]; };
	await t.command("pick");
	assert.equal(t.ctx.model, original);
});

test("save-default persists the actual model and effort without changing other preferences", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" }, thinkingLevel: "low" });
	t.ctx.cwd = AGENT_DIR;
	writeFileSync(SETTINGS, JSON.stringify({ defaultThinkingLevel: "max", theme: "dark", modelThinkingLevels: { "other/model": "high" } }));
	await t.command("save-default");
	const saved = JSON.parse(readFileSync(SETTINGS, "utf8"));
	assert.equal(saved.defaultProvider, t.ctx.model.provider);
	assert.equal(saved.defaultModel, t.ctx.model.id);
	assert.equal(saved.modelThinkingLevels[`${t.ctx.model.provider}/${t.ctx.model.id}`], "low");
	assert.equal(saved.modelThinkingLevels["other/model"], "high");
	assert.equal(saved.defaultThinkingLevel, "max");
	assert.equal(saved.theme, "dark");
	const { SettingsManager } = await import("@earendil-works/pi-coding-agent");
	const fresh = SettingsManager.create(AGENT_DIR, AGENT_DIR);
	assert.equal(fresh.getModelThinkingLevel(fresh.getDefaultProvider()!, fresh.getDefaultModel()!), "low");
});

test("account controls cannot change a child-owned route or defaults", async () => {
	const t = setup({ subagentChild: true });
	t.ctx.hasUI = true;
	t.ctx.ui.select = async () => { assert.fail("a child must not open the picker"); };
	writeFileSync(SETTINGS, "{}");
	await t.command("pick");
	await t.command("save-default");
	assert.deepEqual(t.rec.setModels, []);
	assert.equal(readFileSync(SETTINGS, "utf8"), "{}");
});

test("save-default rechecks session ownership after loading the host settings API", async () => {
	const t = setup({ thinkingLevel: "high" });
	writeFileSync(SETTINGS, "{}");
	const saving = t.command("save-default");
	t.setIdle(false);
	await saving;
	assert.equal(readFileSync(SETTINGS, "utf8"), "{}");
});

test("account picker ignores a selection after another account takes ownership", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" } });
	t.ctx.hasUI = true;
	t.ctx.modelRegistry.getAvailable = () => t.ctx.modelRegistry.getAll();
	t.ctx.ui.select = async (_title: string, choices: string[]) => {
		t.ctx.model = { provider: "openai-codex-account-2", id: "gpt-5.5" };
		return choices[0];
	};
	await t.command("pick");
	assert.deepEqual(t.rec.setModels, []);
});

test("save-default refuses a busy session", async () => {
	const t = setup({ idle: false });
	writeFileSync(SETTINGS, "{}");
	await t.command("save-default");
	assert.equal(readFileSync(SETTINGS, "utf8"), "{}");
});

test("pin controls persist one family preference without selecting or filtering models", async () => {
	const t = setup({ config: { preferredModels: { "openai-codex": ["gpt-5.5", "gpt-5.4"] }, pinnedModels: { anthropic: "claude-opus-4-8" }, unrelated: "kept" } });
	const registry = t.ctx.modelRegistry.getAll().map((model: any) => `${model.provider}/${model.id}`);
	const raw = JSON.parse(readFileSync(CONFIG, "utf8")); raw.concurrentRoot = "kept"; raw.pinnedModels.cursor = "cursor-grok-4.6";
	writeFileSync(CONFIG, JSON.stringify(raw));
	await t.command("pin openai-codex-account-2/gpt-5.4");
	assert.deepEqual(JSON.parse(readFileSync(CONFIG, "utf8")).pinnedModels, { anthropic: "claude-opus-4-8", cursor: "cursor-grok-4.6", "openai-codex": "gpt-5.4" });
	assert.equal(JSON.parse(readFileSync(CONFIG, "utf8")).concurrentRoot, "kept");
	assert.equal(JSON.parse(readFileSync(CONFIG, "utf8")).unrelated, "kept");
	assert.deepEqual(t.rec.setModels, []);
	assert.deepEqual(t.ctx.modelRegistry.getAll().map((model: any) => `${model.provider}/${model.id}`), registry);
	assert.ok(t.rec.notifies.some(text => /across sibling accounts/.test(text)));
	await t.command("unpin openai-codex-account-2");
	assert.equal(JSON.parse(readFileSync(CONFIG, "utf8")).pinnedModels["openai-codex"], undefined);
	assert.deepEqual(JSON.parse(readFileSync(CONFIG, "utf8")).preferredModels["openai-codex"], ["gpt-5.5", "gpt-5.4"]);
	await t.command("unpin openai-codex");
	assert.deepEqual(t.rec.setModels, []);
});

test("pin controls reject busy, child, closed and stale sessions without persisting", async () => {
	for (const opts of [{ idle: false }, { subagentChild: true }]) {
		const t = setup(opts);
		const before = readFileSync(CONFIG, "utf8");
		await t.command("pin openai-codex-account-2/gpt-5.4");
		await t.command("unpin openai-codex");
		await t.command("pins");
		assert.equal(readFileSync(CONFIG, "utf8"), before);
		assert.deepEqual(t.rec.setModels, []);
	}
	const closed = setup({}); await closed.fire("session_shutdown");
	const closedBefore = readFileSync(CONFIG, "utf8");
	await closed.command("pin openai-codex-account-2/gpt-5.4");
	assert.equal(readFileSync(CONFIG, "utf8"), closedBefore);
	const stale = setup({});
	const find = stale.ctx.modelRegistry.find;
	stale.ctx.modelRegistry.find = (provider: string, id: string) => { stale.setIdle(false); return find(provider, id); };
	const staleBefore = readFileSync(CONFIG, "utf8");
	await stale.command("pin openai-codex-account-2/gpt-5.4");
	assert.equal(readFileSync(CONFIG, "utf8"), staleBefore);
	assert.ok(stale.rec.notifies.some(text => /not saved/.test(text)));
});

test("pin controls reject malformed input and host-owned operation models", async () => {
	const t = setup({});
	const before = readFileSync(CONFIG, "utf8");
	for (const command of ["pin", "pin openai-codex", "pin /model", "pin openai-codex/", "pin openai-codex/gpt-5.4 extra", "unpin", "unpin openai-codex/gpt-5.4", "pins extra", "pins list extra"]) {
		await t.command(command); assert.equal(readFileSync(CONFIG, "utf8"), before, command);
	}
	for (const definition of [{ api: "pi-virtual" }, { api: "openai-images", type: "image" }, { api: "fixture-classifier", type: "classifier" }]) {
		t.ctx.modelRegistry.find = (provider: string, id: string) => ({ provider, id, ...definition });
		await t.command("pin virtual-router/model");
		assert.equal(readFileSync(CONFIG, "utf8"), before);
	}
	assert.deepEqual(t.rec.setModels, []);
});

test("pins listing is read-only and missing future models remain persisted", async () => {
	const t = setup({});
	await t.command("pin future-provider/future-model");
	assert.equal(JSON.parse(readFileSync(CONFIG, "utf8")).pinnedModels["future-provider"], "future-model");
	assert.ok(t.rec.notifies.some(text => /currently absent/.test(text)));
	const before = readFileSync(CONFIG, "utf8");
	const registrations = t.rec.registrations.length;
	t.ctx.modelRegistry.authStorage.forceRefreshProvider = async () => { assert.fail("listing must not refresh"); };
	t.setIdle(false);
	await t.command("pins"); await t.command("pins list");
	assert.equal(readFileSync(CONFIG, "utf8"), before);
	assert.equal(t.rec.registrations.length, registrations);
	assert.deepEqual(t.rec.setModels, []);
	assert.deepEqual(t.rec.sent, []);
	assert.ok(t.rec.notifies.at(-1)?.includes("missing from catalog"));
});

test("pin persistence and the existing priority command share one cross-process config lock", async () => {
	const t = setup({ config: { providerPriority: ["cursor"], unrelated: "kept" } });
	const ready = join(AGENT_DIR, "pin-writer-ready"), release = join(AGENT_DIR, "pin-writer-release");
	rmSync(ready, { force: true }); rmSync(release, { force: true });
	const module = import.meta.resolve("../model-pins.ts");
	const code = `import { persistModelPin } from ${JSON.stringify(module)}; import { existsSync, writeFileSync } from 'node:fs';
		let checks=0;const sleeper=new Int32Array(new SharedArrayBuffer(4));persistModelPin(${JSON.stringify(CONFIG)},'anthropic','claude-opus-4-8',()=>{
		 if(++checks===2){writeFileSync(${JSON.stringify(ready)},'ready');const end=Date.now()+5000;while(!existsSync(${JSON.stringify(release)})){if(Date.now()>end)throw Error('release timeout');Atomics.wait(sleeper,0,0,5);}}return true;});`;
	const writer = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "pipe"] });
	let stderr = ""; writer.stderr.on("data", chunk => { stderr += chunk; });
	const finished = new Promise<number | null>(resolve => writer.once("close", resolve));
	let unlocker: ReturnType<typeof spawn> | undefined;
	try {
		const end = Date.now() + 5000;
		while (!existsSync(ready)) { if (Date.now() > end) assert.fail("pin writer did not acquire its lock: " + stderr); await wait(5); }
		unlocker = spawn(process.execPath, ["-e", `process.stdout.write('ready');setTimeout(()=>require('node:fs').writeFileSync(${JSON.stringify(release)},'release'),50)`], { stdio: ["ignore", "pipe", "pipe"] });
		await new Promise<void>((resolve, reject) => { unlocker!.stdout!.once("data", () => resolve()); unlocker!.once("error", reject); });
		await t.command("priority anthropic openai-codex");
		assert.equal(await finished, 0, stderr);
		const disk = JSON.parse(readFileSync(CONFIG, "utf8"));
		assert.equal(disk.pinnedModels.anthropic, "claude-opus-4-8");
		assert.deepEqual(disk.providerPriority, ["anthropic", "openai-codex"]);
		assert.equal(disk.unrelated, "kept");
	} finally { writeFileSync(release, "release"); writer.kill("SIGTERM"); unlocker?.kill("SIGTERM"); rmSync(ready, { force: true }); rmSync(release, { force: true }); }
});

test("a failed pin write preserves the previous runtime preference", async () => {
	const t = setup({ config: { pinnedModels: { "openai-codex": "gpt-5.4" } } });
	writeFileSync(CONFIG, "{invalid");
	await t.command("pin openai-codex-account-2/gpt-5.5");
	assert.equal(readFileSync(CONFIG, "utf8"), "{invalid");
	assert.ok(t.rec.notifies.at(-1)?.includes("not saved"));
	await t.command("pins");
	assert.ok(t.rec.notifies.at(-1)?.includes("gpt-5.4"));
	assert.deepEqual(t.rec.setModels, []);
});

let fakeTick: ((ms: number) => Promise<void>) | undefined;

function wait(ms: number): Promise<unknown> {
	return fakeTick ? fakeTick(ms) : new Promise((resolve) => setTimeout(resolve, ms));
}

async function shutDownLiveFixtures() {
	for (const shutdown of liveFixtures) await shutdown().catch(() => undefined);
	liveFixtures.clear();
}

function fakeClockTest(name: string, body: () => Promise<void>) {
	test(name, async () => {
		await shutDownLiveFixtures();
		await onFakeClock(() => body());
	});
}

function assistantError(provider: string, model: string, errorMessage: string) {
	return {
		role: "assistant",
		content: [],
		provider,
		model,
		stopReason: "error",
		errorMessage,
		timestamp: messageTimestamp++,
	};
}

async function finishError(
	t: ReturnType<typeof setup>,
	provider: string,
	model: string,
	errorMessage: string,
) {
	const message = assistantError(provider, model, errorMessage);
	await t.fire("message_end", { message });
	t.setIdle(true);
	await t.fire("agent_end", { messages: [message] });
	return message;
}

function completionRequest(
	operationId: string,
	attempt: number,
	sessionModel: { provider: string; id: string },
	attempts: any[] = [],
) {
	return {
		operationId,
		purpose: "memory/review",
		attempt,
		maxAttempts: 4,
		deadlineAt: Date.now() + 10_000,
		sessionModel,
		preferredModels: [],
		attempts,
		previous: attempts.at(-1),
	};
}

function completionAttempt(
	operationId: string,
	attempt: number,
	model: { provider: string; id: string },
	options: {
		status?: number;
		stopReason?: string;
		errorMessage?: string;
		dispatched?: boolean;
	} = {},
) {
	return {
		operationId,
		purpose: "memory/review",
		attempt,
		model,
		dispatched: options.dispatched ?? true,
		stopReason: options.stopReason ?? "error",
		errorMessage: options.errorMessage,
		response: options.status === undefined ? undefined : { status: options.status },
	};
}

test("background completion quota fallback shares health without changing the foreground model", async () => {
	const current = { provider: "anthropic", id: "claude-opus-4-8" };
	const t = setup({ current, config: { childProxy: false } });
	await t.fire("session_start");
	const router = t.completionRouter();
	assert.ok(router, "host completion router must be registered");

	const firstDecision = await router.select(completionRequest("quota-op", 1, current));
	assert.deepEqual(firstDecision, { action: "route", model: current });
	const refused = completionAttempt("quota-op", 1, current, {
		status: 429,
		errorMessage: "429 quota exhausted",
	});
	await router.onAttempt?.(refused);
	const secondDecision = await router.select(completionRequest("quota-op", 2, current, [refused]));

	assert.equal(secondDecision.action, "route");
	assert.notEqual(secondDecision.model.provider, current.provider);
	assert.deepEqual(t.ctx.model, current, "background routing must not mutate ctx.model");
	assert.deepEqual(t.rec.setModels, [], "background routing must never call pi.setModel");
	assert.ok(
		(t.readState().exhaustedUntilByProvider?.anthropic ?? 0) > Date.now(),
		"the provider refusal must update shared cooldown state",
	);
});

test("later background completion follows a foreground switch after a local fallback", async () => {
	const current = { provider: "anthropic", id: "claude-opus-4-8" };
	const switched = { provider: "openai-codex-account-2", id: "claude-opus-4-8" };
	const t = setup({ current, config: { childProxy: false } });
	await t.fire("session_start");
	const router = t.completionRouter();
	assert.ok(router);

	const refused = completionAttempt("quota-op", 1, current, {
		status: 429,
		errorMessage: "429 quota exhausted",
	});
	await router.onAttempt?.(refused);
	const fallback = await router.select(completionRequest("quota-op", 2, current, [refused]));
	assert.equal(fallback.action, "route");
	assert.notEqual(fallback.model.provider, current.provider);
	assert.deepEqual(t.ctx.model, current);
	assert.deepEqual(t.rec.setModels, []);

	await t.setModel(switched.provider, switched.id);
	assert.deepEqual(t.ctx.model, switched);

	const later = await router.select(completionRequest("later-op", 1, switched));
	assert.equal(later.action, "route");
	assert.equal(later.model.provider, switched.provider);
	assert.notEqual(later.model.provider, current.provider);
	assert.deepEqual(t.ctx.model, switched, "the later background route must not mutate the switched foreground model");
	assert.deepEqual(t.rec.setModels, [`${switched.provider}/${switched.id}`]);
});

test("fresh OS process repeats background 429 then later foreground switch", async (t) => {
	if (process.env.PI_COMPLETION_FRESH_CHILD === "1") {
		t.skip("this case is the parent spawner, not the child suite");
		return;
	}
	const child = spawn(
		process.execPath,
		[
			"--test",
			"--test-reporter",
			"spec",
			"--test-name-pattern",
			"later background completion follows a foreground switch after a local fallback",
			fileURLToPath(import.meta.url),
		],
		{
			cwd: join(dirname(fileURLToPath(import.meta.url)), ".."),
			env: Object.fromEntries(
				Object.entries({ ...process.env, PI_COMPLETION_FRESH_CHILD: "1" }).filter(
					([key]) => key !== "NODE_TEST_CONTEXT",
				),
			),
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => {
		stdout += String(chunk);
	});
	child.stderr.on("data", (chunk) => {
		stderr += String(chunk);
	});
	const code = await new Promise<number | null>((resolve, reject) => {
		child.on("error", reject);
		child.on("close", resolve);
	});
	const output = `${stdout}\n${stderr}`;
	assert.equal(code, 0, `fresh-process fixture failed:\n${output}`);
	assert.match(output, /later background completion follows a foreground switch after a local fallback/);
	assert.match(output, /# pass 1|# tests 1|pass 1/);
});

test("background transient retry is same-route once, then falls back instead of looping", async () => {
	const current = { provider: "anthropic", id: "claude-opus-4-8" };
	const t = setup({ current, config: { childProxy: false, transientCooldownMs: 2_000 } });
	await t.fire("session_start");
	const router = t.completionRouter();
	assert.ok(router);

	const first = completionAttempt("transient-op", 1, current, {
		status: 500,
		errorMessage: "500 internal server error",
	});
	await router.onAttempt?.(first);
	const retry = await router.select(completionRequest("transient-op", 2, current, [first]));
	assert.deepEqual(retry, { action: "route", model: current, delayMs: 1_000 });

	const second = completionAttempt("transient-op", 2, current, {
		status: 500,
		errorMessage: "500 internal server error",
	});
	await router.onAttempt?.(second);
	const fallback = await router.select(completionRequest("transient-op", 3, current, [first, second]));
	assert.equal(fallback.action, "route");
	assert.notEqual(fallback.model.provider, current.provider);
	assert.deepEqual(t.ctx.model, current);
	assert.deepEqual(t.rec.setModels, []);
});

test("a background cooldown is visible to a concurrent operation", async () => {
	const current = { provider: "anthropic", id: "claude-opus-4-8" };
	const t = setup({ current, config: { childProxy: false } });
	await t.fire("session_start");
	const router = t.completionRouter();
	assert.ok(router);
	const refused = completionAttempt("first-op", 1, current, {
		status: 429,
		errorMessage: "429 quota exhausted",
	});
	await router.onAttempt?.(refused);

	const otherOperation = await router.select(completionRequest("second-op", 1, current));
	assert.equal(otherOperation.action, "route");
	assert.notEqual(otherOperation.model.provider, current.provider);
	assert.deepEqual(t.ctx.model, current);
});

test("non-provider background failures stop without poisoning route health", async () => {
	const current = { provider: "anthropic", id: "claude-opus-4-8" };
	const t = setup({ current, config: { childProxy: false } });
	await t.fire("session_start");
	const router = t.completionRouter();
	assert.ok(router);
	const malformedConsumerOutcome = completionAttempt("consumer-op", 1, current, {
		errorMessage: "memory schema parse_error: malformed operations",
	});
	await router.onAttempt?.(malformedConsumerOutcome);
	const decision = await router.select(completionRequest("consumer-op", 2, current, [malformedConsumerOutcome]));

	assert.deepEqual(decision, {
		action: "stop",
		reason: "Completion failure is not provider-route evidence (unhandled)",
	});
	assert.equal(t.readState().exhaustedUntilByProvider?.anthropic, undefined);
	assert.deepEqual(t.ctx.model, current);
});

function claudeAndCodexSetup(input: {
	current: { provider: string; id: string };
	hostCodexModels: string[];
	anthropicModels: string[];
	config?: Record<string, unknown>;
	seedCooldownsMsFromNow?: Record<string, number>;
	subagentChild?: boolean;
}) {
	return setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex-account-2": { type: "oauth", access: "c", refresh: "cr", accountId: "codex-2" },
		},
		current: input.current,
		hostCodexModels: input.hostCodexModels,
		hostModelsByProvider: { anthropic: input.anthropicModels },
		config: { providerPriority: ["anthropic", "openai-codex"], ...input.config },
		...(input.seedCooldownsMsFromNow ? { seedCooldownsMsFromNow: input.seedCooldownsMsFromNow } : {}),
		...(input.subagentChild ? { subagentChild: true } : {}),
	});
}

function subagentRouteSetup(seedCooldownsMsFromNow: Record<string, number> = {}, opts: { subagentChild?: boolean } = {}) {
	return claudeAndCodexSetup({
		current: { provider: "anthropic", id: "claude-opus-5-5" },
		hostCodexModels: ["gpt-6.1-sol", "gpt-6.1-terra"],
		anthropicModels: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"],
		config: { childProxy: false },
		seedCooldownsMsFromNow,
		...opts,
	});
}

function subagentRouteRequest(provider: string, id: string): any {
	return { version: 1, purpose: "subagent", model: { provider, id } };
}

test("a subagent model on a spent account is routed to the same tier on a ready account", async () => {
	const t = subagentRouteSetup({ "openai-codex-account-2": 3_600_000 });
	await t.fire("session_start");
	const request = subagentRouteRequest("openai-codex-account-2", "gpt-6.1-terra");
	t.emitBus("pi:model-route:request:v1", request);

	assert.equal(request.result?.action, "route", JSON.stringify(request.result));
	assert.deepEqual(request.result.model, { provider: "anthropic", id: "claude-sonnet-5-5" });
	assert.match(request.result.reason, /openai-codex-account-2/);
	assert.deepEqual(t.ctx.model, { provider: "anthropic", id: "claude-opus-5-5" }, "routing a child never moves the session");
	assert.deepEqual(t.rec.setModels, []);
	await t.fire("session_shutdown");
});

test("a routed subagent stays on the parent's account and keeps the asked tier, not the saved default", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "api_key", key: "fixture-key" },
			"anthropic-account-2": { type: "oauth", access: "a2", refresh: "ar2" },
			"openai-codex-account-2": { type: "oauth", access: "c", refresh: "cr", accountId: "codex-2" },
		},
		current: { provider: "anthropic-account-2", id: "claude-opus-5-5" },
		settings: { defaultProvider: "anthropic-account-2", defaultModel: "claude-opus-5-5" },
		hostCodexModels: ["gpt-6.1-sol", "gpt-6.1-terra"],
		hostModelsByProvider: {
			anthropic: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"],
			"anthropic-account-2": ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"],
		},
		config: { providerPriority: ["anthropic", "openai-codex"], childProxy: false },
		seedCooldownsMsFromNow: { "openai-codex-account-2": 360_000 },
	});
	await t.fire("session_start");
	const request = subagentRouteRequest("openai-codex-account-2", "gpt-6.1-terra");
	t.emitBus("pi:model-route:request:v1", request);

	assert.equal(request.result?.action, "route", JSON.stringify(request.result));
	assert.deepEqual(request.result.model, { provider: "anthropic-account-2", id: "claude-sonnet-5-5" });
	await t.fire("session_shutdown");
});

test("a subagent model on a ready account is kept", async () => {
	const t = subagentRouteSetup();
	await t.fire("session_start");
	const request = subagentRouteRequest("openai-codex-account-2", "gpt-6.1-terra");
	t.emitBus("pi:model-route:request:v1", request);
	assert.deepEqual(request.result, { action: "keep" });
	await t.fire("session_shutdown");
});

test("a subagent model with no ready same-tier account is kept, with the reason", async () => {
	const t = subagentRouteSetup({ "openai-codex-account-2": 3_600_000, anthropic: 3_600_000 });
	await t.fire("session_start");
	const request = subagentRouteRequest("openai-codex-account-2", "gpt-6.1-terra");
	t.emitBus("pi:model-route:request:v1", request);
	assert.equal(request.result?.action, "keep");
	assert.match(request.result.reason, /no ready/);
	await t.fire("session_shutdown");
});

test("a passive subagent child never answers model-route requests", async () => {
	const t = subagentRouteSetup({ "openai-codex-account-2": 3_600_000 }, { subagentChild: true });
	await t.fire("session_start");
	const request = subagentRouteRequest("openai-codex-account-2", "gpt-6.1-terra");
	t.emitBus("pi:model-route:request:v1", request);
	assert.equal(request.result, undefined, "the parent root owns routing");
	await t.fire("session_shutdown");
});

test("Cursor background payloads use the host side-channel session identity", async () => {
	const current = { provider: "cursor", id: "composer-2.5" };
	const t = setup({
		accounts: {
			cursor: {
				type: "oauth",
				access: "cursor-access",
				refresh: "cursor-refresh",
				expires: Date.now() + 60_000,
			},
		},
		current,
		config: { childProxy: false },
	});
	const sideChannelSessionId = "foreground-session:completion:operation-1";

	const shaped = await t.fire("before_provider_request", {
		payload: { model: current.id },
		request: {
			operationId: "operation-1",
			kind: "background",
			purpose: "hermes-memory/auto-review",
			attempt: 1,
			sessionId: sideChannelSessionId,
			model: current,
		},
	});

	assert.equal(shaped.pi_session_id, sideChannelSessionId);
	assert.notEqual(shaped.pi_session_id, t.ctx.sessionManager?.getSessionId?.());
	assert.deepEqual(t.ctx.model, current);
	assert.deepEqual(t.rec.setModels, []);
});


test("startup and next can activate a ready Codex slot after catalog sync without rediscover", async () => {
	const t = setup({
		accounts: { ...TWO_ACCOUNTS, "openai-codex": { type: "oauth", access: "base-token", refresh: "base-refresh" } },
		current: { provider: "openai-codex", id: "gpt-5.5" },
		config: { autoDiscoverModels: true },
		hostCodexModels: ["gpt-5.5"],
		seedCooldownsMsFromNow: { "openai-codex": 60 * 60_000, anthropic: 60 * 60_000 },
		checkProxyAuth: true,
	});
	await t.fire("session_start");
	assert.equal(t.ctx.model.provider, "openai-codex-account-2");
	assert.ok(t.providerConfigs.get("openai-codex-account-2").apiKey);
	assert.ok(!t.rec.notifies.some(text => text.includes("could not be activated")));
	t.setCurrent("anthropic", "claude-opus-4-8");
	await t.command("next");
	assert.equal(t.ctx.model.provider, "openai-codex-account-2");
});

test("usage snapshots for the selected account omit credentials and identity even with the left footer hidden", async () => {
	const provider = "openai-codex-account-2";
	const now = Date.now();
	const primary = { usedPercent: 85, resetAt: now + 60_000 };
	const t = setup({
		current: { provider, id: "gpt-5.5" },
		config: { showUsage: false },
		seedState: {
			stateVersion: 5, exhaustedUntilByProvider: {}, exhaustedUntilByModel: {},
			lastProbeAtByProvider: {}, invalidatedByProvider: {}, lastSwitches: [],
			usageByProvider: { [provider]: { provider, family: "codex", fetchedAt: now,
				primary, account: "private@example.test", credentialHash: "private-hash" } },
		},
	});
	await t.fire("session_start");
	assert.deepEqual(t.rec.usageSnapshots.at(-1), { provider, family: "codex", fetchedAt: now, primary });
});

test("usage footer hides the quota windows when showUsageWindows is off", async () => {
	const provider = "openai-codex-account-2";
	const now = Date.now();
	const t = setup({
		current: { provider, id: "gpt-5.5" },
		config: { showUsage: true, showUsageWindows: false },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				[provider]: { provider, family: "codex", fetchedAt: now, primary: { usedPercent: 1, resetAt: now + 61_000 } },
			},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	const value = t.rec.statuses.at(-1)?.value ?? "";
	assert.match(value, /^Codex A2 \| (?:\+\d+ ready|no spare)$/);
});

test("usage footer countdown refreshes while the session is idle", async () => {
	const provider = "openai-codex-account-2";
	const now = Date.now();
	const t = setup({
		current: { provider, id: "gpt-5.5" },
		config: { showUsage: true, usageStatusRefreshMs: 20 },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				[provider]: {
					provider,
					family: "codex",
					fetchedAt: now,
					primary: { usedPercent: 1, resetAt: now + 61_000 },
				},
			},
			lastSwitches: [],
		},
	});

	await t.fire("session_start");
	const readCountdown = () => {
		const value = t.rec.statuses.at(-1)?.value ?? "";
		const match = /^Codex A2 \| 5h 99% left\/(\d+)m \| (?:\+\d+ ready|no spare)$/.exec(value);
		assert.ok(match, `unexpected footer value: ${JSON.stringify(value)}`);
		return Number(match[1]);
	};
	const first = readCountdown();
	const updatesAfterStart = t.rec.statuses.length;

	await wait(1_100);
	assert.ok(
		t.rec.statuses.length > updatesAfterStart,
		"the idle timer must keep repainting the footer",
	);
	assert.ok(
		readCountdown() <= first,
		`the countdown must never run backwards: ${first}m -> ${readCountdown()}m`,
	);
	await t.fire("session_shutdown");
});

test(
	"background usage refresh discovers an early Codex reset or plan upgrade on every benched account",
	{ concurrency: false },
	async () => {
		const now = Date.now();
		const accounts: Account = {
			"openai-codex-account-2": {
				type: "oauth",
				access: "codex-access-2",
				refresh: "codex-refresh-2",
				accountId: "codex-account-2",
			},
			"openai-codex-account-3": {
				type: "oauth",
				access: "codex-access-3",
				refresh: "codex-refresh-3",
				accountId: "codex-account-3",
			},
			alibaba: { type: "api_key", key: "qwen-key" },
		};
		const hash = (value: string) =>
			createHash("sha256").update(value).digest("hex").slice(0, 12);
		const staleBlocked = (provider: string, access: string) => ({
			provider,
			family: "codex",
			fetchedAt: now - 60_000,
			credentialHash: hash(access),
			plan: "free",
			primary: {
				usedPercent: 100,
				resetAt: now + 30 * 24 * 60 * 60 * 1000,
			},
		});
		const seenAccountIds: string[] = [];
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			const headers = new Headers(init?.headers);
			seenAccountIds.push(headers.get("ChatGPT-Account-Id") ?? "missing");
			return new Response(
				JSON.stringify({
					plan_type: "pro",
					rate_limit: {
						primary_window: {
							used_percent: 10,
							reset_at: Math.floor((now + 60 * 60 * 1000) / 1000),
						},
					},
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}) as typeof fetch;

		const t = setup({
			accounts,
			current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
			config: {
				showUsage: true,
				usageRefreshMs: 20,
				usageStatusRefreshMs: 60_000,
			},
			seedState: {
				stateVersion: 5,
				exhaustedUntilByProvider: {
					"openai-codex-account-2": now + 6 * 60 * 60 * 1000,
					"openai-codex-account-3": now + 6 * 60 * 60 * 1000,
				},
				exhaustedUntilByModel: {},
				lastProbeAtByProvider: {},
				invalidatedByProvider: {},
				usageByProvider: {
					"openai-codex-account-2": staleBlocked(
						"openai-codex-account-2",
						"codex-access-2",
					),
					"openai-codex-account-3": staleBlocked(
						"openai-codex-account-3",
						"codex-access-3",
					),
				},
				lastSwitches: [],
			},
		});

		try {
			await t.fire("session_start");
			assert.deepEqual(seenAccountIds.sort(), [
				"codex-account-2",
				"codex-account-3",
			]);
			const state = t.readState();
			assert.equal(
				state.usageByProvider["openai-codex-account-2"].primary.usedPercent,
				10,
			);
			assert.equal(
				state.usageByProvider["openai-codex-account-3"].plan,
				"pro",
			);
			assert.deepEqual(
				t.rec.setModels,
				[],
				"startup must refresh the upgraded current account before switching away from it",
			);
			assert.ok(
				!state.exhaustedUntilByProvider?.["openai-codex-account-2"] &&
					!state.exhaustedUntilByProvider?.["openai-codex-account-3"],
				"fresh headroom after a plan change must clear both stale cooldowns",
			);
		} finally {
			await t.fire("session_shutdown");
			globalThis.fetch = originalFetch;
		}
	},
);

test(
	"startup refreshes active xAI usage and survives a concurrent OAuth rotation",
	{ concurrency: false },
	async () => {
		const now = Date.now();
		const staleAccess = xaiAccessToken("xai-user-123", "stale");
		const winnerAccess = xaiAccessToken("xai-user-123", "race-winner");
		const freshAccess = xaiAccessToken("xai-user-123", "fresh");
		let billingRequests = 0;
		let refreshRequests = 0;
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			if (url === XAI_SUBSCRIPTION_USAGE_URL) {
				billingRequests++;
				const headers = new Headers(init?.headers);
				assert.equal(headers.get("x-userid"), "xai-user-123");
				if (billingRequests === 1) return new Response("{}", { status: 401 });
				assert.equal(headers.get("Authorization"), `Bearer ${freshAccess}`);
				return new Response(
					JSON.stringify({
						config: {
							creditUsagePercent: 25,
							currentPeriod: {
								start: new Date(now - 86_400_000).toISOString(),
								end: new Date(now + 6 * 86_400_000).toISOString(),
							},
						},
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url === "https://auth.x.ai/oauth2/token") {
				refreshRequests++;
				assert.equal(init?.method, "POST");
				const body = String(init?.body);
				assert.match(body, /grant_type=refresh_token/);
				if (refreshRequests === 1) {
					assert.match(body, /refresh_token=xai-refresh/);
					writeFileSync(
						AUTH,
						JSON.stringify({
							xai: {
								type: "oauth",
								access: winnerAccess,
								refresh: "winner-refresh",
							},
						}),
					);
					return new Response(
						JSON.stringify({ error: "invalid_grant" }),
						{ status: 400, headers: { "content-type": "application/json" } },
					);
				}
				assert.match(body, /refresh_token=winner-refresh/);
				return new Response(
					JSON.stringify({
						access_token: freshAccess,
						refresh_token: "rotated-xai-refresh",
						expires_in: 3_600,
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			throw new Error(`unexpected request: ${url}`);
		}) as typeof fetch;

		const t = setup({
			accounts: {
				xai: {
					type: "oauth",
					access: staleAccess,
					refresh: "xai-refresh",
				},
			},
			current: { provider: "xai", id: "grok-4.6" },
			config: { showUsage: true },
			hostAuthStorage: "pi-0.84",
		});

		try {
			await t.fire("session_start");
			assert.equal(billingRequests, 2, "the 401 must be retried with fresh OAuth");
			assert.equal(
				refreshRequests,
				2,
				"invalid_grant must retry with the refresh token another session stored",
			);
			const stored = JSON.parse(readFileSync(AUTH, "utf8")).xai;
			assert.equal(stored.access, freshAccess);
			assert.equal(stored.refresh, "rotated-xai-refresh");
			assert.ok(
				t.rec.statuses.some(
					({ value }) =>
						typeof value === "string" &&
						value.includes("xAI") &&
						value.includes("75% left"),
				),
				`startup must populate the xAI footer; statuses=${JSON.stringify(t.rec.statuses)}`,
			);
		} finally {
			await t.fire("session_shutdown");
			globalThis.fetch = originalFetch;
		}
	},
);

test(
	"xAI limits can be requested while the footer is disabled",
	{ concurrency: false },
	async () => {
		const now = Date.now();
		let billingRequests = 0;
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input: string | URL | Request) => {
			assert.equal(String(input), XAI_SUBSCRIPTION_USAGE_URL);
			billingRequests++;
			return new Response(
				JSON.stringify({
					config: {
						creditUsagePercent: 25,
						currentPeriod: {
							start: new Date(now - 86_400_000).toISOString(),
							end: new Date(now + 6 * 86_400_000).toISOString(),
						},
					},
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}) as typeof fetch;
		const t = setup({
			accounts: {
				xai: {
					type: "oauth",
					access: xaiAccessToken("xai-user-123"),
					refresh: "xai-refresh",
				},
			},
			current: { provider: "xai", id: "grok-4.6" },
			config: { showUsage: false },
		});

		try {
			await t.fire("session_start");
			await t.command("limits");
			assert.equal(billingRequests, 1);
			assert.ok(
				t.rec.notifies.some(
					(message) => message.includes("Limits for xAI") && message.includes("75% left"),
				),
				`limits must work independently of the footer; notifies=${t.rec.notifies.join(" | ")}`,
			);
		} finally {
			await t.fire("session_shutdown");
			globalThis.fetch = originalFetch;
		}
	},
);


test("HTTP retry responses never switch early; one final 429 switches exactly once", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		idle: false,
	});
	await t.fire("agent_start");
	for (let attempt = 0; attempt < 4; attempt++) {
		await t.fire("after_provider_response", {
			status: 429,
			headers: { "retry-after": "60" },
		});
	}
	assert.equal(
		t.rec.setModels.length,
		0,
		"must not mutate the active model while Pi is retrying HTTP",
	);

	await finishError(
		t,
		"anthropic",
		"claude-opus-4-8",
		'429 {"type":"rate_limit_error"}',
	);
	assert.deepEqual(t.rec.setModels, ["openai-codex-account-2/gpt-5.5"]);
	assert.equal(
		t.rec.continueCalls.length,
		1,
		"the interrupted task should resume once with existing context",
	);
	assert.equal(t.rec.sent.length, 0, "must not inject a fake user message");
});

test("cross-family failover picks the target provider's default model, not the source model id", async () => {
	const accounts: Account = {
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
		"openai-codex": {
			type: "oauth",
			access: "c",
			refresh: "cr",
			accountId: "codex-1",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	assert.deepEqual(t.rec.setModels, ["openai-codex/gpt-5.5"]);
});

const opus = { provider: "anthropic", id: "claude-opus-5-6" };
const astra = { provider: "openai-codex-account-2", id: "gpt-6.3-astra" };
const mainModelPolicy = {
	primary: { family: "anthropic", model: opus.id, thinking: "medium" },
	fallback: { family: "openai-codex", model: astra.id, thinking: "low" },
};

function mainSession(current: typeof opus, extra: Parameters<typeof setup>[0] = {}) {
	const t = setup({
		accounts: { ...TWO_ACCOUNTS, "openai-codex": { type: "oauth", access: "c", refresh: "cr", accountId: "codex-1" } },
		current,
		hostCodexModels: ["gpt-5.5", astra.id],
		hostModelsByProvider: { anthropic: [opus.id] },
		modelSetThinkingLevel: "high",
		...extra,
		config: { mainModelPolicy, childProxy: false, ...extra.config },
	});
	t.ctx.sessionManager.getBranch = () => extra.branch ?? [{ type: "model_change", provider: current.provider, modelId: current.id }];
	return t;
}

function primaryReading(usedPercent: number, age = 0, weekly = 20) {
	const resetAt = Date.now() + 3600000;
	return {
		stateVersion: 5,
		usageByProvider: { anthropic: {
			provider: "anthropic", family: "anthropic", fetchedAt: Date.now() - age,
			primary: { usedPercent, resetAt }, secondary: { usedPercent: weekly, resetAt },
		} },
	};
}

test("main model policy: startup on the fallback needs current quota in both windows and an idle main session", async () => {
	for (const [name, opts, expected] of [
		["fresh", { seedState: primaryReading(10) }, opus],
		["full", { seedState: primaryReading(100) }, astra],
		["weekly full", { seedState: primaryReading(10, 0, 100) }, astra],
		["stale", { seedState: primaryReading(10, 86400000) }, astra],
		["child", { seedState: primaryReading(10), subagentChild: true }, astra],
		["busy", { seedState: primaryReading(10), idle: false }, astra],
		["CLI", { seedState: primaryReading(10), cliArgs: ["--model", astra.id] }, astra],
		["other profile", { seedState: primaryReading(10), config: { mainModelPolicy: { ...mainModelPolicy, optchatProfile: "unrelated" } } }, astra],
		["family lock", { seedState: primaryReading(10), config: { stayInFamily: ["openai-codex"] } }, astra],
	] as [string, Parameters<typeof setup>[0], typeof opus][]) {
		const t = mainSession(astra, opts);
		await t.fire("session_start");
		assert.deepEqual(t.ctx.model, expected, name);
		if (name === "full") assert.equal(t.thinkingLevel(), "low");
		if (name === "fresh") assert.equal(t.thinkingLevel(), "medium");
		assert.equal(t.rec.continueCalls.length, 0);
		await t.fire("session_shutdown");
	}
});

test("main model policy: preflight skips a spent primary and the unavailable fallback account", async () => {
	const t = mainSession(opus, {
		seedState: { ...primaryReading(100), exhaustedUntilByProvider: { [astra.provider]: Date.now() + 3600000 } },
	});
	await t.fire("session_start");
	assert.deepEqual(t.ctx.model, { provider: "openai-codex", id: astra.id });
	assert.equal(t.thinkingLevel(), "low");
	assert.equal(t.rec.continueCalls.length, 0);
	await t.fire("session_shutdown");
});

test("main model policy: an unrelated source keeps ordinary warm-up and thinking on a paired destination", async () => {
	const t = warmupSetup({
		mainModelPolicy: { ...mainModelPolicy, primary: { ...mainModelPolicy.primary, model: "claude-opus-5-5" } },
		failoverWarmupModels: { anthropic: "claude-haiku-5-5" },
	});
	await t.fire("session_start");
	await finishError(t, astra.provider, "gpt-5.6-sol", "You have hit your ChatGPT usage limit (team plan).");
	assert.equal(t.ctx.model.id, "claude-haiku-5-5");
	await t.fire("message_end", { message: assistantReply("anthropic", "claude-haiku-5-5") });
	assert.equal(t.ctx.model.id, "claude-opus-5-5");
	assert.equal(t.thinkingLevel(), "high");
	await t.fire("session_shutdown");
});

test("main model policy: a fallback 429 cannot return to primary over queued work", async () => {
	const t = mainSession(astra, {
		seedState: { ...primaryReading(10), exhaustedUntilByProvider: { "openai-codex": Date.now() + 3600000 } },
	});
	t.ctx.hasPendingMessages = () => true;
	await t.fire("session_start");
	assert.deepEqual(t.ctx.model, astra);
	await t.fire("agent_start");
	await finishError(t, astra.provider, astra.id, "You have hit your ChatGPT usage limit (team plan).");
	assert.deepEqual(t.ctx.model, astra);
	assert.equal(t.rec.continueCalls.length, 0);
	await t.fire("session_shutdown");
});

test("main model policy: a final 429 resumes on the available exact fallback and returns only after idle recovery", async (context) => {
	await shutDownLiveFixtures();
	context.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
	let used = 50;
	context.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
		if (String(input).includes("/oauth/usage")) return Response.json({
			five_hour: { utilization: used, resets_at: new Date(Date.now() + 3600000).toISOString() },
		});
		return new Response("", { status: 503 });
	});
	const t = mainSession(opus, { config: { showUsage: true }, seedCooldownsMsFromNow: { "openai-codex": 3600000 } });
	await t.fire("session_start");
	assert.equal(t.thinkingLevel(), "medium");
	await t.fire("agent_start");
	used = 100;
	await finishError(t, opus.provider, opus.id, '429 {"type":"rate_limit_error"}');
	assert.deepEqual(t.rec.setModels, [`${astra.provider}/${astra.id}`]);
	assert.equal(t.thinkingLevel(), "low");
	assert.equal(t.rec.continueCalls.length, 1);
	await t.fire("agent_start");
	t.setIdle(false);
	used = 10;
	context.mock.timers.tick(660000);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(t.readState().usageByProvider.anthropic.primary.usedPercent, 10);
	assert.deepEqual(t.ctx.model, astra);
	t.setIdle(true);
	await t.fire("agent_end", { messages: [] });
	await t.fire("agent_settled");
	assert.deepEqual(t.ctx.model, opus);
	assert.equal(t.thinkingLevel(), "medium");
	assert.equal(t.rec.continueCalls.length, 1);
	assert.equal(t.rec.aborts, 0);
	await t.fire("session_shutdown");
});

test("main model policy: reopening a branch distinguishes a manual fallback from automatic failover", async () => {
	for (const origin of ["manual", "switch", "automatic"]) {
		const branch: Record<string, unknown>[] = [{ type: "model_change", provider: opus.provider, modelId: opus.id }];
		const first = mainSession(opus, { branch, seedCooldownsMsFromNow: { "openai-codex": 3600000 } });
		await first.fire("session_start");
		if (origin === "manual") await first.setModel(astra.provider, astra.id);
		else if (origin === "switch") await first.command(`switch ${astra.provider}/${astra.id}`);
		else await finishError(first, opus.provider, opus.id, '429 {"type":"rate_limit_error"}');
		assert.deepEqual(first.ctx.model, astra, origin);
		await first.fire("session_shutdown");
		const reopened = mainSession(astra, { branch, seedState: primaryReading(10), thinkingLevel: "high" });
		await reopened.fire("session_start", { reason: "startup" });
		await reopened.fire("agent_settled");
		assert.deepEqual(reopened.ctx.model, origin === "automatic" ? opus : astra, origin);
		assert.equal(reopened.thinkingLevel(), origin === "automatic" ? "medium" : "high", origin);
		await reopened.fire("session_shutdown");
	}
});

test("main model policy: start on fallback, respect a temporary wake and leave a manual selection alone", async context => {
	const original = process.env;
	const optchatProfile = "example";
	process.env = { ...original, OPTCHAT_PROFILE: optchatProfile, OPTCHAT_HOME: AGENT_DIR };
	context.after(() => { process.env = original; });
	const dir = join(AGENT_DIR, "profiles", optchatProfile);
	mkdirSync(dir, { recursive: true });
	const wakeRestoreFile = join(dir, "wake-restore.json");
	const sonnet = { provider: "anthropic", id: "claude-sonnet-5" };
	for (const manual of [false, true]) {
		const branch: Record<string, unknown>[] = [{ type: "model_change", provider: astra.provider, modelId: astra.id }];
		const opts = { branch, config: { mainModelPolicy: { ...mainModelPolicy, optchatProfile } }, seedState: primaryReading(10) };
		let t = mainSession(astra, opts);
		async function select(model: typeof astra, level: string, profile = optchatProfile) {
			const target = { profile, provider: model.provider, model: model.id };
			t.emitBus("optchat:wake-model", { ...target, active: true });
			await t.setModel(model.provider, model.id);
			t.userSetsThinking(level);
			await t.fire("thinking_level_select", { level, previousLevel: "high" });
			t.emitBus("optchat:wake-model", { ...target, active: false });
		}
		writeFileSync(wakeRestoreFile, "");
		try {
			await t.fire("session_start");
			await t.fire("agent_settled");
			assert.deepEqual(t.ctx.model, astra);
			await select(sonnet, "medium");
			if (manual) await t.setModel(astra.provider, astra.id);
			else await select(astra, "low");
		} finally {
			rmSync(wakeRestoreFile, { force: true });
		}
		await t.fire("agent_settled");
		assert.deepEqual(t.ctx.model, manual ? astra : opus);
		assert.equal(t.thinkingLevel(), manual ? "high" : "medium");
		if (manual) {
			writeFileSync(wakeRestoreFile, "");
			try {
				await select(sonnet, "medium");
				await t.fire("session_shutdown");
				t = mainSession(sonnet, opts);
				await t.fire("session_start");
				await select(astra, "high");
			} finally {
				rmSync(wakeRestoreFile, { force: true });
			}
			await t.fire("agent_settled");
			assert.deepEqual(t.ctx.model, astra, "reload during a wake preserves the manual main model");
		} else {
			await select(astra, "high", "different");
			await t.fire("agent_settled");
			await t.fire("before_agent_start");
			assert.deepEqual(t.ctx.model, astra);
			assert.equal(t.thinkingLevel(), "high");
		}
		await t.fire("session_shutdown");
	}
});

test("stayInFamily keeps a limited Claude session on Claude accounts and never hands it to Codex", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex": { type: "oauth", access: "c", refresh: "cr", accountId: "codex-1" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { stayInFamily: ["anthropic"] },
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	assert.deepEqual(t.rec.setModels, [], "the session waits for its own family instead of switching");
});

test("Anthropic third-party extra-usage 400 is a limit, not a request bug", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await finishError(
		t,
		"anthropic",
		"claude-opus-4-8",
		'400 {"type":"error","error":{"type":"invalid_request_error","message":"Third-party apps now draw from your extra usage, not your plan limits"}}',
	);
	assert.deepEqual(t.rec.setModels, ["openai-codex-account-2/gpt-5.5"]);
});

test("Cursor resource_exhausted (gRPC quota) is a limit, so failover moves off the spent account", async () => {
	const t = setup({
		current: { provider: "cursor", id: "cursor-grok-4.6" },
	});
	await finishError(
		t,
		"cursor",
		"cursor-grok-4.6",
		"Connect error resource_exhausted: Error",
	);
	assert.ok(
		t.rec.setModels.length > 0 && t.rec.setModels[0] !== "cursor/cursor-grok-4.6",
		`resource_exhausted must trigger failover, got ${JSON.stringify(t.rec.setModels)}`,
	);
});

test("failover resumes with existing context instead of injecting a user message", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		idle: false,
	});
	await t.fire("before_agent_start", {
		prompt: "Refactor the auth module and add tests",
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.equal(
		t.rec.continueCalls.length,
		1,
		"must resume on the new provider",
	);
	assert.equal(
		t.rec.sent.length,
		0,
		"must not inject a continuation user message",
	);
});

test("the failed assistant provider is authoritative even if ctx.model changed", async () => {
	const accounts: Account = {
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
		"openai-codex-account-2": {
			type: "oauth",
			access: "b",
			refresh: "br",
			accountId: "b",
		},
		"openai-codex-account-3": {
			type: "oauth",
			access: "c",
			refresh: "cr",
			accountId: "c",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	t.setCurrent("openai-codex-account-2", "gpt-5.5");
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	const state = t.readState();
	assert.ok(
		state.exhaustedUntilByProvider?.anthropic,
		"the provider named by the assistant error is cooled down",
	);
	assert.ok(
		!state.exhaustedUntilByProvider?.["openai-codex-account-2"],
		"the current ctx provider is not falsely blamed",
	);
});

test("a manual model selection does not disable failover for a real limit", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("model_select", {
		model: { provider: "anthropic", id: "claude-opus-4-8" },
		previousModel: undefined,
		source: "set",
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.equal(
		t.rec.setModels.length,
		1,
		"a real 429 must still rotate after a manual selection",
	);
});

test("the same final assistant error is handled only once", async () => {
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { autoContinue: false },
	});
	const message = assistantError(
		"anthropic",
		"claude-opus-4-8",
		"401 authentication_error",
	);
	await t.fire("message_end", { message });
	await t.fire("message_end", { message });
	assert.ok(
		!t.readState().invalidatedByProvider?.anthropic,
		"one event delivered twice must still count as one 401",
	);
});


test("picks a fresh account and skips one that is still on cooldown", async () => {
	const accounts: Account = {
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
		"openai-codex-account-2": {
			type: "oauth",
			access: "b",
			refresh: "br",
			accountId: "b",
		},
		"openai-codex-account-3": {
			type: "oauth",
			access: "c",
			refresh: "cr",
			accountId: "c",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedCooldownsMsFromNow: { "openai-codex-account-2": 60 * 60 * 1000 },
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.deepEqual(t.rec.setModels, ["openai-codex-account-3/gpt-5.5"]);
});

test("no-fallback warning reports invalidated accounts separately from cooldowns", async () => {
	const deadAccess = "dead-2";
	const deadTokenHash = createHash("sha256")
		.update(deadAccess)
		.digest("hex")
		.slice(0, 12);
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex-account-2": {
				type: "oauth",
				access: deadAccess,
				refresh: "dead-r",
				accountId: "dead-account",
			},
			"openai-codex-account-3": {
				type: "oauth",
				access: "cooldown-3",
				refresh: "cooldown-r",
				accountId: "cooldown-account",
			},
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: {
			autoContinue: false,
			autoDiscover: false,
			fallbacks: [
				"anthropic",
				"openai-codex-account-2",
				"openai-codex-account-3",
			],
		},
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {
				"openai-codex-account-2": Date.now() + 365 * 24 * 60 * 60 * 1000,
				"openai-codex-account-3": Date.now() + 60 * 60 * 1000,
			},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {
				"openai-codex-account-2": {
					tokenHash: deadTokenHash,
					at: Date.now(),
					reason: "OAuth refresh failed permanently: OpenAI",
				},
			},
			lastSwitches: [],
		},
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	const warning = t.rec.notifies.find((message) =>
		message.includes("no immediately available fallback"),
	);
	assert.ok(warning);
	assert.ok(warning.includes("openai-codex-account-3"));
	assert.ok(
		warning.includes("Invalidated (need re-login): openai-codex-account-2"),
	);
	assert.ok(!warning.includes("Cooldowns: openai-codex-account-2"));
});

test("same Codex workspace membership in two slots is one rotation account and shares cooldown", async () => {
	const accounts: Account = {
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
		"openai-codex": {
			type: "oauth",
			access: codexAccessToken("shared-workspace", "membership-a", "base"),
			refresh: "base-r",
			accountId: "shared-workspace",
		},
		"openai-codex-account-2": {
			type: "oauth",
			access: codexAccessToken("other-workspace", "membership-b", "other"),
			refresh: "other-r",
			accountId: "other-workspace",
		},
		"openai-codex-account-3": {
			type: "oauth",
			access: codexAccessToken("shared-workspace", "membership-a", "refreshed"),
			refresh: "duplicate-r",
			accountId: "shared-workspace",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "openai-codex", id: "gpt-5.5" },
		config: {
			fallbacks: [
				"openai-codex",
				"openai-codex-account-3",
				"openai-codex-account-2",
				"anthropic",
			],
			autoContinue: false,
		},
	});
	await finishError(t, "openai-codex", "gpt-5.5", "429 usage_limit_reached");
	assert.equal(
		t.rec.setModels[0],
		"openai-codex-account-2/gpt-5.5",
		"duplicate slot must be skipped",
	);
	const state = t.readState();
	assert.ok(state.exhaustedUntilByProvider?.["openai-codex"]);
	assert.ok(
		state.exhaustedUntilByProvider?.["openai-codex-account-3"],
		"all slots for the real account share cooldown",
	);
});

test("different users in the same Codex workspace remain distinct rotation accounts", async () => {
	const workspace = "shared-team-workspace";
	const t = setup({
		accounts: {
			"openai-codex": {
				type: "oauth",
				access: codexAccessToken(workspace, "membership-alice"),
				refresh: "alice-r",
				accountId: workspace,
			},
			"openai-codex-account-2": {
				type: "oauth",
				access: codexAccessToken(workspace, "membership-bob"),
				refresh: "bob-r",
				accountId: workspace,
			},
		},
		current: { provider: "openai-codex", id: "gpt-5.5" },
		config: {
			fallbacks: ["openai-codex", "openai-codex-account-2"],
			autoContinue: false,
		},
	});

	await finishError(t, "openai-codex", "gpt-5.5", "429 usage_limit_reached");
	assert.equal(
		t.rec.setModels[0],
		"openai-codex-account-2/gpt-5.5",
		"a second user in the same workspace must remain available as a fallback",
	);
	assert.ok(t.readState().exhaustedUntilByProvider?.["openai-codex"]);
	assert.ok(
		!t.readState().exhaustedUntilByProvider?.["openai-codex-account-2"],
		"one workspace member's cooldown must not fan out to another member",
	);
});

test("documented Codex user + workspace claims distinguish legacy workspace memberships", async () => {
	const workspace = "shared-team-workspace";
	const t = setup({
		accounts: {
			"openai-codex": {
				type: "oauth",
				access: legacyCodexAccessToken(workspace, "user-alice"),
				refresh: "alice-r",
				accountId: workspace,
			},
			"openai-codex-account-2": {
				type: "oauth",
				access: legacyCodexAccessToken(workspace, "user-bob"),
				refresh: "bob-r",
				accountId: workspace,
			},
		},
		current: { provider: "openai-codex", id: "gpt-5.5" },
		config: {
			fallbacks: ["openai-codex", "openai-codex-account-2"],
			autoContinue: false,
		},
	});

	await finishError(t, "openai-codex", "gpt-5.5", "429 usage_limit_reached");
	assert.equal(t.rec.setModels[0], "openai-codex-account-2/gpt-5.5");
});

test("session start reports deterministic duplicate account slots", async () => {
	const accounts: Account = {
		"openai-codex": {
			type: "oauth",
			access: codexAccessToken("shared-workspace", "membership-a", "base"),
			refresh: "base-r",
			accountId: "shared-workspace",
		},
		"openai-codex-account-2": {
			type: "oauth",
			access: codexAccessToken("shared-workspace", "membership-a", "refreshed"),
			refresh: "duplicate-r",
			accountId: "shared-workspace",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "openai-codex", id: "gpt-5.5" },
	});
	await t.fire("session_start", { reason: "startup" });
	assert.ok(
		t.rec.notifies.some((message) =>
			message.includes("openai-codex-account-2 duplicates openai-codex"),
		),
		"the user should be told which redundant slot to replace",
	);
});

test("an activation failure is retried after auth reload, cooled briefly, and skipped", async () => {
	const accounts: Account = {
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
		"openai-codex-account-2": {
			type: "oauth",
			access: "b",
			refresh: "br",
			accountId: "b",
		},
		"openai-codex-account-3": {
			type: "oauth",
			access: "c",
			refresh: "cr",
			accountId: "c",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		setModelFailures: ["openai-codex-account-2/gpt-5.5"],
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.deepEqual(t.rec.setModels, [
		"openai-codex-account-2/gpt-5.5",
		"openai-codex-account-2/gpt-5.5",
		"openai-codex-account-3/gpt-5.5",
	]);
	assert.ok(t.readState().exhaustedUntilByProvider?.["openai-codex-account-2"]);
	assert.ok(!t.readState().invalidatedByProvider?.["openai-codex-account-2"]);
});

test("v3 one-year poisoned invalidations are removed during migration", () => {
	const now = Date.now();
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedState: {
			stateVersion: 3,
			exhaustedUntilByProvider: {
				anthropic: now + 60_000,
				"openai-codex-account-2": now + 365 * 24 * 60 * 60 * 1000,
			},
			invalidatedByProvider: {
				"openai-codex-account-2": {
					tokenHash: "old",
					at: now,
					reason: "401 terminated",
				},
			},
		},
	});
	const state = t.readState();
	assert.equal(state.stateVersion, 5);
	assert.ok(
		state.exhaustedUntilByProvider?.anthropic,
		"plausible quota cooldown is retained",
	);
	assert.ok(
		!state.exhaustedUntilByProvider?.["openai-codex-account-2"],
		"one-year poison is removed",
	);
	assert.deepEqual(state.invalidatedByProvider, {});
});

test("re-login clears a persisted invalidation when the slot credential changes", () => {
	const provider = "openai-codex-account-2";
	const oldTokenHash = createHash("sha256")
		.update("old-access")
		.digest("hex")
		.slice(0, 12);
	const t = setup({
		accounts: {
			[provider]: {
				type: "oauth",
				access: "new-access",
				refresh: "new-refresh",
				accountId: "codex-2",
			},
		},
		current: { provider, id: "gpt-5.5" },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {
				[provider]: Date.now() + 365 * 24 * 60 * 60 * 1000,
			},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {
				[provider]: {
					tokenHash: oldTokenHash,
					at: Date.now(),
					reason: "refresh token invalidated",
				},
			},
			lastSwitches: [],
		},
	});
	const state = t.readState();
	assert.ok(!state.invalidatedByProvider?.[provider]);
	assert.ok(!state.exhaustedUntilByProvider?.[provider]);
});


test("one final 401 is counted once, does not invalidate OAuth, and fails over", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	for (let attempt = 0; attempt < 3; attempt++) {
		await t.fire("after_provider_response", { status: 401, headers: {} });
	}
	await finishError(
		t,
		"anthropic",
		"claude-opus-4-8",
		"401 authentication_error",
	);
	const state = t.readState();
	assert.ok(
		!state.invalidatedByProvider?.anthropic,
		"one request must not become three auth failures",
	);
	assert.equal(
		t.rec.setModels.length,
		1,
		"the current task should continue on another account",
	);
});

test("an explicitly invalidated OAuth token is removed immediately and failover continues", async () => {
	const accounts: Account = {
		"openai-codex-account-2": {
			type: "oauth",
			access: "dead-2",
			refresh: "refresh-2",
			accountId: "codex-2",
		},
		"openai-codex-account-4": {
			type: "oauth",
			access: "live-4",
			refresh: "refresh-4",
			accountId: "codex-4",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		config: {
			autoContinue: false,
			autoDiscover: false,
			fallbacks: [
				"openai-codex-account-2",
				"openai-codex-account-4",
				"anthropic",
			],
		},
	});
	await finishError(
		t,
		"openai-codex-account-2",
		"gpt-5.5",
		"Your authentication token has been invalidated. Please try signing in again.",
	);
	assert.ok(t.readState().invalidatedByProvider?.["openai-codex-account-2"]);
	assert.deepEqual(t.rec.setModels, ["openai-codex-account-4/gpt-5.5"]);
	assert.ok(
		t.rec.notifies.some(
			(message) =>
				message.includes("Run /login") &&
				message.includes("openai-codex-account-2"),
		),
	);
});

test("an early-invalidated access token is force-refreshed and retried on the same account", async () => {
	const accounts: Account = {
		"openai-codex-account-2": {
			type: "oauth",
			access: "stale-2",
			refresh: "working-refresh-2",
			accountId: "codex-2",
		},
		"openai-codex-account-4": {
			type: "oauth",
			access: "live-4",
			refresh: "refresh-4",
			accountId: "codex-4",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		forceRefreshResults: { "openai-codex-account-2": { status: "refreshed" } },
	});
	await finishError(
		t,
		"openai-codex-account-2",
		"gpt-5.5",
		"Your authentication token has been invalidated. Please try signing in again.",
	);
	assert.deepEqual(
		t.rec.setModels,
		[],
		"a successful refresh must stay on the same account",
	);
	assert.equal(
		t.rec.continueCalls.length,
		1,
		"the interrupted task should retry once with the refreshed token",
	);
	assert.equal(t.rec.sent.length, 0);
	assert.ok(!t.readState().invalidatedByProvider?.["openai-codex-account-2"]);
	assert.ok(
		t.rec.notifies.some((message) =>
			message.includes("refreshed successfully"),
		),
	);
});

test("a temporary forced-refresh failure cools the slot without permanently invalidating it", async () => {
	const accounts: Account = {
		"openai-codex-account-2": {
			type: "oauth",
			access: "stale-2",
			refresh: "working-refresh-2",
			accountId: "codex-2",
		},
		"openai-codex-account-4": {
			type: "oauth",
			access: "live-4",
			refresh: "refresh-4",
			accountId: "codex-4",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		config: { autoContinue: false },
		forceRefreshResults: {
			"openai-codex-account-2": {
				status: "transient",
				error: "network timeout",
			},
		},
	});
	await finishError(
		t,
		"openai-codex-account-2",
		"gpt-5.5",
		"Your authentication token has been invalidated. Please try signing in again.",
	);
	assert.ok(!t.readState().invalidatedByProvider?.["openai-codex-account-2"]);
	assert.ok(t.readState().exhaustedUntilByProvider?.["openai-codex-account-2"]);
	assert.deepEqual(t.rec.setModels, ["openai-codex-account-4/gpt-5.5"]);
});

test("usage footer survives an OAuth token rotation instead of blanking", async () => {
	const now = Date.now();
	const t = setup({
		accounts: {
			"openai-codex-account-2": {
				type: "oauth",
				access: "rotated-live-token",
				refresh: "r",
				accountId: "c2",
			},
		},
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		config: { showUsage: true },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			lastSwitches: [],
			usageByProvider: {
				"openai-codex-account-2": {
					provider: "openai-codex-account-2",
					family: "codex",
					fetchedAt: now,
					credentialHash: "stale-hash-from-old-token",
					primary: { usedPercent: 98, resetAt: now + 3_600_000 },
					secondary: { usedPercent: 32, resetAt: now + 7 * 86_400_000 },
					plan: "plus",
				},
			},
		},
	});
	await t.fire("agent_start");
	const footer = t.rec.statuses
		.filter((s) => s.key === "multi-account-quota")
		.map((s) => s.value);
	assert.ok(
		footer.some(
			(v) => typeof v === "string" && v.includes("Codex") && v.includes("left"),
		),
		`footer must still show usage after a token rotation; got ${JSON.stringify(footer)}`,
	);
});

test("Qwen shows live availability / rate-limit status (it has no quota API)", async () => {
	// external: Alibaba does not publish a usage or quota endpoint.
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			alibaba: { type: "api_key", key: "sk-qwen" },
		},
		current: { provider: "alibaba", id: "qwen3.7-max" },
	});
	await t.fire("session_start");
	await t.command("status");
	assert.ok(
		t.rec.notifies.some((m) => m.includes("Qwen/Alibaba | available")),
		`available before any limit; notifies=${t.rec.notifies.join(" | ")}`,
	);

	await finishError(t, "alibaba", "qwen3.7-max", "usage limit reached");
	t.setCurrent("alibaba", "qwen3.7-max");
	t.rec.notifies.length = 0;
	await t.command("status");
	assert.ok(
		t.rec.notifies.some((m) => /Qwen\/Alibaba \| rate-limited/.test(m)),
		`rate-limited after a 429; notifies=${t.rec.notifies.join(" | ")}`,
	);
});

test("Qwen requests rewrite the OpenAI-only 'developer' role to 'system'", async () => {
	// external: Qwen rejects the OpenAI developer role.
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			alibaba: { type: "api_key", key: "sk-qwen" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "c",
				refresh: "cr",
				accountId: "codex-2",
			},
		},
		current: { provider: "alibaba", id: "qwen3.7-max" },
	});
	await t.fire("session_start");

	const qwenPayload = {
		messages: [
			{ role: "developer", content: "You are helpful." },
			{ role: "user", content: "hi" },
		],
	};
	t.beforeReq(qwenPayload);
	assert.equal(
		qwenPayload.messages[0].role,
		"system",
		"Qwen must never receive the `developer` role",
	);

	// external: Codex supports the developer role.
	t.setCurrent("openai-codex-account-2", "gpt-5.5");
	const codexPayload = {
		messages: [
			{ role: "developer", content: "You are helpful." },
			{ role: "user", content: "hi" },
		],
	};
	t.beforeReq(codexPayload);
	assert.equal(
		codexPayload.messages[0].role,
		"developer",
		"non-Qwen providers keep the developer role",
	);
});

test("manual switch revives a stuck invalidation and selects the account", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			alibaba: { type: "api_key", key: "fresh-qwen-key" },
		},
		current: { provider: "alibaba", id: "qwen3.7-max" },
	});
	await t.fire("session_start");
	await finishError(t, "alibaba", "qwen3.7-max", "invalid api key");
	assert.ok(
		t.readState().invalidatedByProvider?.alibaba,
		"precondition: alibaba is stuck-invalidated with its current key",
	);
	t.rec.setModels.length = 0;
	t.setCurrent("anthropic", "claude-opus-4-8");
	await t.command("switch alibaba");
	assert.ok(
		!t.readState().invalidatedByProvider?.alibaba,
		"explicit switch must clear the stuck invalidation",
	);
	assert.ok(
		t.rec.setModels.some((m) => m.startsWith("alibaba/")),
		`explicit switch must actually select alibaba; setModels=${t.rec.setModels.join(",")}`,
	);
});

test("a continuation that hits quota on its fallback continues onto the next account", async () => {
	const accounts: Account = {
		"openai-codex-account-2": {
			type: "oauth",
			access: "codex-2",
			refresh: "codex-2-refresh",
			accountId: "codex-2",
		},
		"openai-codex-account-4": {
			type: "oauth",
			access: "codex-4",
			refresh: "codex-4-refresh",
			accountId: "codex-4",
		},
		anthropic: { type: "oauth", access: "anthropic-live", refresh: "anthropic-refresh" },
	};
	const t = setup({
		accounts,
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		config: { autoDiscover: false },
		omitContinueAgent: true,
	});
	await finishError(t, "openai-codex-account-2", "gpt-5.5", "429 rate limit");
	assert.equal(t.ctx.model.provider, "openai-codex-account-4");
	assert.equal(t.rec.sent.length, 1, "the first failover must continue the task");

	await t.fire("before_agent_start", {});
	await t.fire("agent_start", {});
	await finishError(t, "openai-codex-account-4", "gpt-5.5", "429 rate limit");

	assert.equal(t.ctx.model.provider, "anthropic");
	assert.equal(
		t.rec.sent.length,
		2,
		"stale continuation state must not suppress the next failover continuation",
	);
});

test("a second account failure in the same agent chain is not hidden by the previous switch", async () => {
	const accounts: Account = {
		"openai-codex-account-2": {
			type: "oauth",
			access: "dead-2",
			refresh: "refresh-2",
			accountId: "codex-2",
		},
		"openai-codex-account-4": {
			type: "oauth",
			access: "dead-4",
			refresh: "refresh-4",
			accountId: "codex-4",
		},
		anthropic: { type: "oauth", access: "live-a", refresh: "refresh-a" },
	};
	const t = setup({
		accounts,
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		config: {
			autoContinue: false,
			autoDiscover: false,
			fallbacks: [
				"openai-codex-account-2",
				"openai-codex-account-4",
				"anthropic",
			],
		},
	});
	const error =
		"Your authentication token has been invalidated. Please try signing in again.";
	await t.fire("message_end", {
		message: assistantError("openai-codex-account-2", "gpt-5.5", error),
	});
	await t.fire("message_end", {
		message: assistantError("openai-codex-account-4", "gpt-5.5", error),
	});
	assert.deepEqual(t.rec.setModels, [
		"openai-codex-account-4/gpt-5.5",
		"anthropic/claude-opus-5",
	]);
	assert.ok(t.readState().invalidatedByProvider?.["openai-codex-account-2"]);
	assert.ok(t.readState().invalidatedByProvider?.["openai-codex-account-4"]);
});

test("rotated (refreshed) tokens 401ing past the threshold invalidate a refreshable account", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { autoContinue: false },
	});
	for (let attempt = 0; attempt < 7; attempt++) {
		writeFileSync(
			AUTH,
			JSON.stringify({
				anthropic: {
					type: "oauth",
					access: `a-tok-${attempt}`,
					refresh: "a-ref-1",
				},
			}),
		);
		t.setCurrent("anthropic", "claude-opus-4-8");
		await t.input("go");
		await t.fire("agent_start");
		await finishError(
			t,
			"anthropic",
			"claude-opus-4-8",
			"401 authentication_error",
		);
	}
	assert.ok(
		!t.readState().invalidatedByProvider?.anthropic,
		"seven rotated-token 401s must NOT invalidate (threshold is 8)",
	);
	writeFileSync(
		AUTH,
		JSON.stringify({
			anthropic: {
				type: "oauth",
				access: `a-tok-7`,
				refresh: "a-ref-1",
			},
		}),
	);
	t.setCurrent("anthropic", "claude-opus-4-8");
	await t.input("go");
	await t.fire("agent_start");
	await finishError(
		t,
		"anthropic",
		"claude-opus-4-8",
		"401 authentication_error",
	);
	assert.ok(t.readState().invalidatedByProvider?.anthropic);
});

test("repeated 401s on the SAME unrefreshed token never permanently invalidate", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { autoContinue: false },
	});
	for (let attempt = 0; attempt < 5; attempt++) {
		t.setCurrent("anthropic", "claude-opus-4-8");
		await t.fire("agent_start");
		await finishError(
			t,
			"anthropic",
			"claude-opus-4-8",
			"401 authentication_error",
		);
	}
	assert.ok(
		!t.readState().invalidatedByProvider?.anthropic,
		"a static unrefreshed token must not be mistaken for a revoked account",
	);
});

test("a successful response resets the 401 streak", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { autoContinue: false },
	});
	await finishError(
		t,
		"anthropic",
		"claude-opus-4-8",
		"401 authentication_error",
	);
	t.setCurrent("anthropic", "claude-opus-4-8");
	await t.fire("after_provider_response", { status: 200, headers: {} });
	for (let attempt = 0; attempt < 2; attempt++) {
		t.setCurrent("anthropic", "claude-opus-4-8");
		await t.fire("agent_start");
		await finishError(
			t,
			"anthropic",
			"claude-opus-4-8",
			"401 authentication_error",
		);
	}
	assert.ok(!t.readState().invalidatedByProvider?.anthropic);
});

test("a non-limit error does not trigger failover", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await finishError(
		t,
		"anthropic",
		"claude-opus-4-8",
		"context window exceeded",
	);
	assert.equal(t.rec.setModels.length, 0);
	assert.equal(t.rec.sent.length, 0);
});

test("the per-task auto-continue cap survives the extension's own follow-up", async () => {
	const accounts: Account = {
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
		"openai-codex-account-2": {
			type: "oauth",
			access: "b",
			refresh: "br",
			accountId: "b",
		},
		"openai-codex-account-3": {
			type: "oauth",
			access: "c",
			refresh: "cr",
			accountId: "c",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { maxAutoContinuesPerPrompt: 1 },
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.equal(t.rec.continueCalls.length, 1);
	assert.equal(t.rec.sent.length, 0);

	await finishError(
		t,
		"openai-codex-account-2",
		"claude-opus-4-8",
		"429 rate limit",
	);
	assert.equal(
		t.rec.continueCalls.length,
		1,
		"the second failure must stop instead of creating another resume",
	);
	assert.equal(
		t.rec.setModels.length,
		1,
		"the cap must prevent another automatic account switch",
	);
});

test("dead authorization with no fallback does not leave fake pending work", async () => {
	const t = setup({
		accounts: { anthropic: { type: "api_key", key: "dead-key" } },
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "401 invalid api key");
	assert.ok(t.readState().invalidatedByProvider?.anthropic);
	assert.ok(!t.readState().pendingFrom);
});

test("manual switch can override cooldowns without arming an automatic continuation", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedCooldownsMsFromNow: { "openai-codex-account-2": 60 * 60 * 1000 },
	});
	await t.command("switch openai-codex-account-2");
	assert.deepEqual(t.rec.setModels, ["openai-codex-account-2/gpt-5.5"]);
	await t.fire("agent_end", { messages: [] });
	assert.equal(
		t.rec.sent.length,
		0,
		"manual account selection must not enqueue extension work",
	);
});

test("manual next cancels the old automatic resume chain before it rotates", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedCooldownsMsFromNow: {
			anthropic: 60 * 60 * 1000,
			"openai-codex-account-2": 60 * 60 * 1000,
		},
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 usage limit");
	assert.ok(t.readState().pendingFrom, "precondition: the failed turn armed a wake");

	await t.command("next");
	assert.equal(
		t.readState().pendingFrom,
		undefined,
		"the user's new route owns the session; the old wake must not survive",
	);
	await t.fire("session_shutdown");
});

test("a fresh user message is never swallowed into a private cooldown queue", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedCooldownsMsFromNow: {
			anthropic: 60 * 60 * 1000,
			"openai-codex-account-2": 60 * 60 * 1000,
		},
	});

	const result = await t.input("keep this visible in the transcript");
	assert.deepEqual(
		result,
		{ action: "continue" },
		"Pi must receive the original input so the user's text remains visible and recoverable",
	);
	assert.equal(t.rec.sent.length, 0, "the extension must not clone the prompt into its own queue");
	assert.ok(
		t.rec.notifies.some((message) => /no account is ready|keeps? your message/i.test(message)),
		"the user must be told why the current request may fail over",
	);
});

test("input while every account cools passes through and leaves no wake timer behind", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedCooldownsMsFromNow: {
			anthropic: 60 * 60 * 1000,
			"openai-codex-account-2": 60 * 60 * 1000,
		},
	});
	const realSetTimeout = globalThis.setTimeout;
	const realClearTimeout = globalThis.clearTimeout;
	const live = new Set<unknown>();
	globalThis.setTimeout = ((fn: any, ms?: number, ...args: any[]) => {
		const handle: unknown = realSetTimeout(
			(...callArgs: any[]) => {
				live.delete(handle);
				return fn(...callArgs);
			},
			ms,
			...args,
		);
		live.add(handle);
		return handle;
	}) as typeof setTimeout;
	globalThis.clearTimeout = ((handle: any) => {
		live.delete(handle);
		return realClearTimeout(handle);
	}) as typeof clearTimeout;
	let result: any;
	const stray: unknown[] = [];
	try {
		result = await t.input("keep going while cooling");
		stray.push(...live);
	} finally {
		globalThis.setTimeout = realSetTimeout;
		globalThis.clearTimeout = realClearTimeout;
		for (const handle of live) realClearTimeout(handle as any);
	}
	assert.equal(result?.action, "continue", "the message goes on to Pi untouched");
	assert.equal(t.rec.sent.length, 0, "the extension keeps no copy of the message");
	assert.equal(stray.length, 0, "the input handler arms no wake timer for the message");
	await t.fire("session_shutdown");
});

test("slash commands bypass the cooldown input queue", async () => {
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedCooldownsMsFromNow: { anthropic: 60 * 60 * 1000 },
	});
	const result = await t.input("/login");
	assert.deepEqual(result, { action: "continue" });
	assert.ok(
		!t.rec.notifies.some((message) => message.includes("held in memory")),
	);
	assert.equal(t.rec.sent.length, 0);
});

test("a user prompt arriving during an automatic turn is queued as a follow-up instead of racing the active run", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		idle: false,
	});
	const result = await t.input("new owner intent");
	assert.deepEqual(result, { action: "handled" });
	assert.deepEqual(t.rec.sent, [
		{ prompt: "new owner intent", options: { deliverAs: "followUp" } },
	]);
});


test("Esc abort stops the chain and clears pending resume", async () => {
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	const message = assistantError(
		"anthropic",
		"claude-opus-4-8",
		"429 rate limit",
	);
	await t.fire("message_end", { message });
	assert.ok(t.readState().pendingFrom && t.readState().pendingReason);
	await t.fire("agent_end", {
		messages: [{ role: "assistant", stopReason: "aborted" }],
	});
	assert.equal(t.rec.sent.length, 0);
	assert.ok(!t.readState().pendingFrom);
	await new Promise((resolve) => setTimeout(resolve, 1100));
	assert.equal(
		t.rec.sent.length,
		0,
		"cancelled timer must not resurrect the task",
	);
});

test("all-limited work resumes in the same live session after cooldown", async () => {
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { cooldownMs: 1000, probeCooldownMs: 1000 },
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.equal(t.rec.sent.length, 0, "nothing is available immediately");
	assert.ok(t.readState().pendingFrom && t.readState().pendingReason);
	await new Promise((resolve) => setTimeout(resolve, 1200));
	assert.equal(
		t.rec.continueCalls.length,
		1,
		"the task resumes once the account cooldown expires",
	);
	assert.ok(!t.readState().pendingFrom);
});

fakeClockTest("quota recovery is independent from immediate auto-continue", async () => {
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: {
			autoContinue: false,
			resumeAfterAllAccountsRecover: true,
			cooldownMs: 1000,
			probeCooldownMs: 1000,
		},
		omitContinueAgent: true,
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.ok(t.readState().pendingFrom, "the separate quota-recovery option must arm the wait");
	await wait(1200);
	assert.equal(t.rec.sent.length, 1, "the recovered task must resume without ordinary autoContinue");
	assert.equal(t.readState().pendingFrom, undefined);
});

fakeClockTest("quota recovery can be disabled without disabling immediate auto-continue", async () => {
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: {
			autoContinue: true,
			resumeAfterAllAccountsRecover: false,
			cooldownMs: 1000,
		},
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.equal(t.readState().pendingFrom, undefined, "the explicit all-limited opt-out must not park work");
	await wait(1100);
	assert.equal(t.rec.continueCalls.length, 0);
});

test("reloading config cancels an owned quota wake when the option is turned off", async () => {
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: {
			resumeAfterAllAccountsRecover: true,
			cooldownMs: 60_000,
		},
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.ok(t.readState().pendingFrom);
	const raw = JSON.parse(readFileSync(CONFIG, "utf8"));
	writeFileSync(CONFIG, JSON.stringify({ ...raw, resumeAfterAllAccountsRecover: false }));
	await t.command("reload");
	assert.equal(t.readState().pendingFrom, undefined);
	await t.fire("session_shutdown");
});

test("all-limited recovery polls provider availability even when the footer is hidden", async () => {
	const originalFetch = globalThis.fetch;
	let probes = 0;
	globalThis.fetch = (async () => {
		probes++;
		return new Response(JSON.stringify({
			plan_type: "plus",
			rate_limit: {
				allowed: true,
				limit_reached: false,
				primary_window: {
					used_percent: 20,
					limit_window_seconds: 18_000,
					reset_at: Math.floor(Date.now() / 1000) + 3600,
				},
			},
		}), { status: 200 });
	}) as typeof fetch;
	const t = setup({
		accounts: {
			"openai-codex": {
				type: "oauth",
				access: "quota-recovery-secret",
				refresh: "quota-recovery-refresh",
				accountId: "quota-recovery-workspace",
			},
		},
		current: { provider: "openai-codex", id: "gpt-5.5" },
		config: {
			showUsage: false,
			resumeAfterAllAccountsRecover: true,
			cooldownMs: 60_000,
			pendingPollMs: 25,
		},
	});
	try {
		await finishError(t, "openai-codex", "gpt-5.5", "429 rate limit");
		assert.ok(t.readState().pendingFrom, "a long estimated cooldown must leave a live wake");
		await wait(1200);
		assert.ok(probes > 0, "quota recovery must probe independently of footer visibility");
		assert.equal(t.rec.continueCalls.length, 1, "fresh allowed=true must wake the task promptly");
	} finally {
		globalThis.fetch = originalFetch;
		await t.fire("session_shutdown");
	}
});

test("session shutdown cancels pending work permanently", async () => {
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { cooldownMs: 1000 },
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	await t.fire("session_shutdown", { reason: "quit" });
	await new Promise((resolve) => setTimeout(resolve, 1100));
	assert.equal(t.rec.sent.length, 0);
	assert.ok(!t.readState().pendingFrom);
});

test("a cooled account stays skipped after its OAuth access token refreshes", async () => {
	const accounts: Account = {
		anthropic: { type: "oauth", access: "a-tok", refresh: "a-ref" },
		"openai-codex-account-2": {
			type: "oauth",
			access: codexAccessToken("workspace-2", "membership-2", "old"),
			refresh: "c-ref",
			accountId: "workspace-2",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedCooldownsMsFromNow: { "openai-codex-account-2": 60 * 60 * 1000 },
	});
	await t.fire("session_start");
	t.rec.setModels.length = 0;
	writeFileSync(
		AUTH,
		JSON.stringify({
			...accounts,
			"openai-codex-account-2": {
				type: "oauth",
				access: codexAccessToken("workspace-2", "membership-2", "new"),
				refresh: "c-ref",
				accountId: "workspace-2",
			},
		}),
	);
	await t.command("rediscover");
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.deepEqual(
		t.rec.setModels,
		[],
		"a routine token refresh must not wipe a still-active rate-limit cooldown",
	);
	assert.ok(
		t.readState().pendingFrom && t.readState().pendingReason,
		"both accounts cooling → pending resume armed",
	);
});

test("re-login as another user in the same Codex workspace clears the old user's cooldown", async () => {
	const provider = "openai-codex-account-2";
	const workspace = "shared-team-workspace";
	const accounts: Account = {
		anthropic: { type: "oauth", access: "a-tok", refresh: "a-ref" },
		[provider]: {
			type: "oauth",
			access: codexAccessToken(workspace, "membership-alice"),
			refresh: "alice-r",
			accountId: workspace,
		},
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedCooldownsMsFromNow: { [provider]: 60 * 60 * 1000 },
		config: { autoContinue: false },
	});
	await t.fire("session_start");

	writeFileSync(
		AUTH,
		JSON.stringify({
			...accounts,
			[provider]: {
				type: "oauth",
				access: codexAccessToken(workspace, "membership-bob"),
				refresh: "bob-r",
				accountId: workspace,
			},
		}),
	);
	await t.command("rediscover");

	assert.ok(
		!t.readState().exhaustedUntilByProvider?.[provider],
		"a different workspace membership must not inherit the previous user's cooldown",
	);
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.equal(t.rec.setModels[0], `${provider}/gpt-5.5`);
});

test("manual next cycles through the available accounts and skips cooling ones", async () => {
	const accounts: Account = {
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
		"anthropic-account-2": { type: "oauth", access: "a2", refresh: "a2r" },
		"openai-codex-account-2": {
			type: "oauth",
			access: "b",
			refresh: "br",
			accountId: "b",
		},
		"openai-codex-account-4": {
			type: "oauth",
			access: "d",
			refresh: "dr",
			accountId: "d",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		seedCooldownsMsFromNow: {
			anthropic: 4 * 60 * 60 * 1000,
			"openai-codex-account-2": 4 * 60 * 60 * 1000,
		},
	});
	await t.fire("session_start");
	const providers: string[] = [];
	for (let i = 0; i < 4; i++) {
		await t.command("next");
		providers.push(t.ctx.model.provider);
	}
	const available = ["anthropic-account-2", "openai-codex-account-4"];
	assert.ok(
		providers.every((p) => available.includes(p)),
		`next must visit only available accounts; visited=${providers.join(",")}`,
	);
	assert.equal(
		new Set(providers).size,
		available.length,
		`next must cycle through every available account; visited=${providers.join(",")}`,
	);
});

test("high reasoning is the baseline and is restored across every provider rotation", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "anthropic", refresh: "anthropic-refresh" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "codex",
				refresh: "codex-refresh",
				accountId: "codex-account",
			},
			alibaba: { type: "api_key", key: "qwen-key" },
			ollama: { type: "api_key", key: "ollama-key" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});

	await t.fire("session_start");
	await t.fire("agent_start");
	for (let i = 0; i < 4; i++) await t.command("next");

	assert.deepEqual(
		new Set(t.rec.setModels.map((model) => model.split("/")[0])),
		new Set(["openai-codex-account-2", "alibaba", "ollama", "anthropic"]),
	);
	assert.ok(
		t.rec.thinkingLevels.length >= 5,
		`high must be applied at turn start and after every switch: ${JSON.stringify(t.rec.thinkingLevels)}`,
	);
	assert.ok(
		t.rec.thinkingLevels.every((level) => level === "high"),
		`no provider may escalate reasoning above high by default: ${JSON.stringify(t.rec.thinkingLevels)}`,
	);
});


const THINKING_ACCOUNTS: Account = {
	anthropic: {
		type: "oauth",
		access: "anthropic",
		refresh: "anthropic-refresh",
	},
	"openai-codex-account-2": {
		type: "oauth",
		access: "codex",
		refresh: "codex-refresh",
		accountId: "codex-account",
	},
};

test("a per-agent thinking level (--thinking low) is never clobbered to the global default", async () => {
	const t = setup({
		accounts: THINKING_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		thinkingLevel: "low",
	});

	await t.fire("session_start");
	await t.fire("agent_start");

	assert.equal(
		t.thinkingLevel(),
		"low",
		"agent_start must not raise a session configured for low thinking",
	);
	assert.ok(
		!t.rec.thinkingLevels.includes("high"),
		`the global default must never be forced onto the session: ${JSON.stringify(t.rec.thinkingLevels)}`,
	);

	await t.command("next");
	assert.equal(t.thinkingLevel(), "low");
	assert.ok(t.rec.thinkingLevels.every((level) => level === "low"));
});

test("a weaker fallback model's clamp never ratchets the thinking level down", async () => {
	const t = setup({
		accounts: THINKING_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		thinkingLevel: "high",
		thinkingCaps: { "openai-codex-account-2": "medium" },
	});

	await t.fire("session_start");
	await t.fire("agent_start");
	assert.equal(t.thinkingLevel(), "high");

	await t.command("next");
	assert.equal(t.thinkingLevel(), "medium", "the host clamp is expected here");

	await t.fire("agent_start");
	await t.command("next");
	assert.equal(
		t.thinkingLevel(),
		"high",
		`thinking must return to the user's level once a capable model is back: ${JSON.stringify(t.rec.thinkingLevels)}`,
	);
	assert.ok(
		!t.rec.thinkingLevels.includes("medium"),
		`the extension must never ASK for the clamped level: ${JSON.stringify(t.rec.thinkingLevels)}`,
	);
});

test("a mid-session /thinking change is honoured on the next turn and across failover", async () => {
	const t = setup({
		accounts: THINKING_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		thinkingLevel: "high",
	});

	await t.fire("session_start");
	await t.fire("agent_start");
	assert.equal(t.thinkingLevel(), "high");

	t.userSetsThinking("low");
	await t.fire("agent_start");
	assert.equal(
		t.thinkingLevel(),
		"low",
		`an explicit user choice must win over the previous level: ${JSON.stringify(t.rec.thinkingLevels)}`,
	);

	await t.command("next");
	assert.equal(
		t.thinkingLevel(),
		"low",
		"failover restores the user's CURRENT level, not the one from the first turn",
	);
});

test("an explicit reasoningLevel in config still forces that level on every turn", async () => {
	const t = setup({
		accounts: THINKING_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		thinkingLevel: "low",
		config: { reasoningLevel: "high" },
	});

	await t.fire("session_start");
	await t.fire("agent_start");

	assert.equal(
		t.thinkingLevel(),
		"high",
		"an explicitly configured level is an override and must be applied",
	);
});

test("manual next reaches an account blocked only by stale usage while free providers remain", async () => {
	const now = Date.now();
	const t = setup({
		accounts: {
			"openai-codex-account-2": {
				type: "oauth",
				access: "codex-access",
				refresh: "codex-refresh",
				accountId: "codex-account",
			},
			alibaba: { type: "api_key", key: "qwen-key" },
			ollama: { type: "api_key", key: "ollama-key" },
		},
		current: { provider: "alibaba", id: "qwen3.7-max" },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				"openai-codex-account-2": {
					provider: "openai-codex-account-2",
					family: "codex",
					fetchedAt: now - 7 * 24 * 60 * 60 * 1000,
					primary: {
						usedPercent: 100,
						resetAt: now + 30 * 24 * 60 * 60 * 1000,
					},
				},
			},
			lastSwitches: [],
		},
	});

	await t.fire("session_start");
	await t.command("next");
	await t.command("next");
	assert.deepEqual(t.rec.setModels.slice(-2), [
		"ollama/glm-5.2:cloud",
		"openai-codex-account-2/gpt-5.5",
	]);
});

test("manual next lands on a ready account before one believed spent", async () => {
	const accounts: Account = {
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
		"openai-codex-account-2": { type: "oauth", access: "b", refresh: "br", accountId: "b" },
		"openai-codex-account-4": { type: "oauth", access: "d", refresh: "dr", accountId: "d" },
	};
	for (const [spent, ready] of [
		["openai-codex-account-2", "openai-codex-account-4"],
		["openai-codex-account-4", "openai-codex-account-2"],
	]) {
		const t = setup({
			accounts,
			current: { provider: "anthropic", id: "claude-opus-5" },
			seedCooldownsMsFromNow: { [spent]: 60 * 60 * 1000 },
		});
		await t.fire("session_start");
		await t.command("next");
		assert.equal(t.ctx.model.provider, ready, `next must skip the spent ${spent}`);
	}
});

test("/multi-account use autocompletes accounts as they are typed, ready ones first", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex-account-2": { type: "oauth", access: "b", refresh: "br", accountId: "b" },
			"openai-codex-account-4": { type: "oauth", access: "d", refresh: "dr", accountId: "d" },
		},
		current: { provider: "anthropic", id: "claude-opus-5" },
		seedCooldownsMsFromNow: { "openai-codex-account-2": 60 * 60 * 1000 },
	});
	await t.fire("session_start");
	const all = t.complete("use ");
	assert.deepEqual(all?.map((item: any) => item.label), [
		"openai-codex-account-4",
		"openai-codex-account-2",
		"anthropic",
	]);
	assert.match(all[1].description, /cooldown/);
	assert.match(all[2].description, /current/);
	assert.deepEqual(t.complete("use codex-account-4")?.map((item: any) => item.value), [
		"use openai-codex-account-4",
	]);
	await t.command(all[0].value);
	assert.equal(t.ctx.model.provider, "openai-codex-account-4");
});

test("manual next does not land on an account whose last usage reading says it is spent and refusing", async () => {
	const now = Date.now();
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex-account-2": { type: "oauth", access: "b", refresh: "br", accountId: "b" },
			"openai-codex-account-4": { type: "oauth", access: "d", refresh: "dr", accountId: "d" },
		},
		current: { provider: "anthropic", id: "claude-opus-5" },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageUntrustedUntilByProvider: { "openai-codex-account-2": now + 60 * 60_000 },
			usageByProvider: {
				"openai-codex-account-2": {
					provider: "openai-codex-account-2",
					family: "codex",
					fetchedAt: now - 3 * 60 * 60_000,
					account: "alice@example.com",
					plan: "team",
					serviceable: false,
					primary: { usedPercent: 20, resetAt: now + 60 * 60_000, windowSeconds: 18_000 },
					secondary: { usedPercent: 100, resetAt: now + 5 * 86_400_000, windowSeconds: 604_800 },
				},
			},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	await t.command("next");
	assert.equal(t.ctx.model.provider, "openai-codex-account-4");
});

test("manual next stays put when every other account is cooling", async () => {
	const now = Date.now();
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex": { type: "oauth", access: "b", refresh: "br", accountId: "b" },
			"openai-codex-account-2": { type: "oauth", access: "c", refresh: "cr", accountId: "c" },
		},
		current: { provider: "anthropic", id: "claude-opus-5" },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {
				"openai-codex": now + 60 * 60_000,
				"openai-codex-account-2": now + 60 * 60_000,
			},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	await t.command("next");
	assert.equal(t.ctx.model.provider, "anthropic");
	assert.deepEqual(t.rec.setModels, [], "next must not switch into a cooling account");
});

test("manual next skips a cooling account and lands on the next ready one", async () => {
	const now = Date.now();
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex": { type: "oauth", access: "b", refresh: "br", accountId: "b" },
			"openai-codex-account-2": { type: "oauth", access: "c", refresh: "cr", accountId: "c" },
		},
		current: { provider: "anthropic", id: "claude-opus-5" },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: { "openai-codex": now + 60 * 60_000 },
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	await t.command("next");
	assert.equal(t.ctx.model.provider, "openai-codex-account-2");
});

test("manual next never downgrades to a weaker model of the same account (no mini flap)", async () => {
	const now = Date.now();
	const t = setup({
		accounts: {
			"openai-codex-account-2": {
				type: "oauth",
				access: "c",
				refresh: "cr",
				accountId: "codex-2",
			},
		},
		current: { provider: "openai-codex-account-2", id: "gpt-5.4" },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {
				"openai-codex-account-2/gpt-5.5": now + 2 * 60 * 60 * 1000,
			},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	for (let i = 0; i < 5; i++) await t.command("next");
	assert.ok(
		t.rec.setModels.every((m) => !/mini|spark/.test(m)),
		`next must never select a weaker model; setModels=${t.rec.setModels.join(",")}`,
	);
	assert.equal(
		t.ctx.model.id,
		"gpt-5.4",
		"the model must stay put rather than be auto-downgraded",
	);
});

test("manual next keeps every account selectable and always at its flagship model", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"anthropic-account-2": { type: "oauth", access: "a2", refresh: "a2r" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "b",
				refresh: "br",
				accountId: "b",
			},
		},
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
	});
	await t.fire("session_start");
	const seen: string[] = [];
	for (let i = 0; i < 6; i++) {
		await t.command("next");
		seen.push(`${t.ctx.model.provider}/${t.ctx.model.id}`);
	}
	const live = Object.entries(
		t.readState().exhaustedUntilByProvider ?? {},
	).filter(([, until]) => (until as number) > Date.now());
	assert.equal(
		live.length,
		0,
		`manual next must not cool the account it leaves; live cooldowns=${JSON.stringify(live)}`,
	);
	assert.ok(
		new Set(seen.map((s) => s.split("/")[0])).size >= 3,
		`next must keep cycling through every account; visited=${seen.join(",")}`,
	);
	assert.ok(
		seen.every((s) => s.endsWith("/gpt-5.5") || s.endsWith("/claude-opus-5")),
		`every account must be offered at its flagship model; visited=${seen.join(",")}`,
	);
});

fakeClockTest("resume fires on whichever account recovers first, not rotation order", async () => {
	const accounts: Account = {
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
		"openai-codex-account-2": {
			type: "oauth",
			access: "b",
			refresh: "br",
			accountId: "b",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedCooldownsMsFromNow: { "openai-codex-account-2": 1000 },
	});
	await t.fire("session_start");
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.ok(
		t.readState().pendingFrom && t.readState().pendingReason,
		"pending must be armed",
	);
	await wait(1400);
	assert.equal(
		t.rec.continueCalls.length,
		1,
		"work resumes when codex-2 recovers first",
	);
	assert.equal(t.rec.sent.length, 0);
	assert.equal(
		t.rec.setModels.at(-1),
		"openai-codex-account-2/gpt-5.5",
		"resume on the first-recovered account",
	);
});

test("a long over-estimated cooldown is corrected by fresh usage and resumes", async () => {
	const now = Date.now();
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { pendingPollMs: 150 },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				anthropic: {
					provider: "anthropic",
					family: "anthropic",
					fetchedAt: now,
					primary: { usedPercent: 0, resetAt: now - 1000 },
				},
			},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.equal(
		t.rec.continueCalls.length,
		1,
		"usage reconciliation should resume immediately on the same account",
	);
	assert.equal(t.rec.sent.length, 0);
	await wait(450);
	assert.equal(
		t.rec.continueCalls.length,
		1,
		"must resume once fresh usage shows the account recovered",
	);
});

test("a session limit the usage window can't see is not hot-retried every second", async () => {
	const now = Date.now();
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { pendingPollMs: 40 },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				anthropic: {
					provider: "anthropic",
					family: "anthropic",
					fetchedAt: now,
					primary: { usedPercent: 50, resetAt: now + 5 * 60 * 60 * 1000 },
				},
			},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	await finishError(t, "anthropic", "claude-opus-4-8", "usage limit has been reached");
	await finishError(t, "anthropic", "claude-opus-4-8", "usage limit has been reached");
	await wait(260);
	const until = t.readState().exhaustedUntilByProvider?.anthropic;
	assert.ok(
		typeof until === "number" && until > Date.now() + 60_000,
		`a repeatedly session-limited account must stay benched with a real cooldown, got ${JSON.stringify(until)}`,
	);
	assert.ok(
		t.rec.notifies.some((m) => /retry automatically in ~\d+[hm]\b/.test(m)) &&
			!t.rec.notifies.some((m) => /retry automatically in ~\d+s\b/.test(m)),
		`must schedule the retry for the real recovery, not ~seconds; notifies=${t.rec.notifies.join(" | ")}`,
	);
});


const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

test("a persisted far-future cooldown is clamped to the live ceiling on load", async () => {
	const now = Date.now();
	const provider = "openai-codex-account-2";
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: { [provider]: now + 30 * 24 * 60 * 60 * 1000 },
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	const until = t.readState().exhaustedUntilByProvider?.[provider];
	assert.ok(until, "the cooldown is clamped, not deleted");
	assert.ok(
		until <= now + SIX_HOURS_MS + 60_000,
		`far-future cooldown must be clamped to <= 6h, got ${(until - now) / 3600000}h`,
	);
});

test("a 429 whose error body carries a weeks-away resets_at is capped at the ceiling", async () => {
	const now = Date.now();
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	const resetsAt = Math.floor(now / 1000) + 30 * 24 * 60 * 60;
	await finishError(
		t,
		"anthropic",
		"claude-opus-4-8",
		`429 rate limit {"resets_at": ${resetsAt}}`,
	);
	const until = t.readState().exhaustedUntilByProvider?.anthropic;
	assert.ok(until, "a cooldown is recorded");
	assert.ok(
		until <= now + SIX_HOURS_MS + 60_000,
		`live cooldown must be capped at 6h, got ${(until - now) / 3600000}h`,
	);
});


test("OAuth-marked Anthropic payload gets one billing header", () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	const payload = {
		model: "claude-opus-4-8",
		stream: true,
		messages: [{ role: "user", content: "hello world this is a test message" }],
		system: [
			{
				type: "text",
				text: "You are Claude Code, Anthropic's official CLI for working.",
			},
		],
	};
	const once = t.beforeReq(payload) as any;
	assert.match(once.system[0].text, /^x-anthropic-billing-header:/);
	const expectedCcVersion = readFileSync(
		new URL("../index.ts", import.meta.url),
		"utf8",
	).match(/CLAUDE_CODE_VERSION = "([^"]+)"/)![1]!;
	assert.ok(
		once.system[0].text.includes(`cc_version=${expectedCcVersion}.`),
		`billing header must carry CLAUDE_CODE_VERSION (${expectedCcVersion}), got: ${once.system[0].text}`,
	);
	const billingCount = (system: any[]) =>
		system.filter((block) => /x-anthropic-billing-header:/.test(block.text))
			.length;
	assert.equal(billingCount(once.system), 1);
	assert.equal(
		billingCount((t.beforeReq(once) as any).system),
		1,
		"shaping is idempotent",
	);
});

test("public Anthropic and Qwen provider streams shape native requests without session hooks", async () => {
	const t = setup({ accounts: {
		anthropic: { type: "oauth", access: "sk-ant-oat01-fixture", refresh: "fixture" },
		"anthropic-account-2": { type: "oauth", access: "sk-ant-oat01-fixture-two", refresh: "fixture-two" },
		qwen: { type: "api_key", key: "fixture" },
		"qwen-account-2": { type: "api_key", key: "fixture-two" },
	}, config: { qwenProvider: "qwen", includeQwen: true } });
	for (const provider of ["anthropic", "anthropic-account-2", "qwen", "qwen-account-2"]) {
		const anthropic = provider.startsWith("anthropic");
		let body: any;
		const stream = t.providerConfigs.get(provider).streamSimple({ provider,
			api: anthropic ? "anthropic-messages" : "openai-completions",
			id: anthropic ? "claude-sonnet-4-6" : "qwen-max", baseUrl: "https://fixture.invalid/v1",
			reasoning: true, input: ["text"], contextWindow: 10000, maxTokens: 100,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, compat: { supportsDeveloperRole: true },
		}, usesModernAgentContext(PI_HOST_VERSION)
			? { messages: [{ role: "system", content: "fixture instructions", timestamp: 0 }, { role: "user", content: "fixture task", timestamp: 1 }] }
			: { systemPrompt: "fixture instructions", messages: [{ role: "user", content: "fixture task", timestamp: 0 }] }, {
			apiKey: anthropic ? "sk-ant-oat01-fixture" : "fixture", maxRetries: 0,
			onPayload: async (payload: any) => ({ ...payload, callerMarker: true }),
			fetch: async (_url: any, init: any) => {
				body = JSON.parse(init.body);
				return new Response(JSON.stringify({ error: { message: "fixture finished" } }), { status: 400 });
			},
		});
		await stream.result();
		assert.ok(body, `${provider} must reach the native request boundary`);
		assert.equal(body.callerMarker, true);
		if (anthropic) assert.equal(body.system.filter((b: any) => b.text.startsWith("x-anthropic-billing-header:")).length, 1);
		else {
			assert.ok(body.messages.some((m: any) => m.role === "system"));
			assert.ok(body.messages.every((m: any) => m.role !== "developer"));
		}
		assert.equal((await stream.result()).stopReason, "error");
	}
});

test("non-OAuth Anthropic payload is unchanged", () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	const payload = {
		model: "claude-opus-4-8",
		stream: true,
		messages: [{ role: "user", content: "hi" }],
		system: [{ type: "text", text: "Normal system prompt." }],
	};
	assert.deepEqual(t.beforeReq(payload), payload);
});


test("a refresh replaces the stale access token (not just the refresh token)", () => {
	const merged = mergeRefreshedCredentials(
		{ type: "oauth", access: "STALE", refresh: "OLD-R", expires: 1 },
		{ access: "FRESH", refresh: "NEW-R", expires: 2 },
	);
	assert.equal(
		merged.access,
		"FRESH",
		"the refreshed access token must win — dropping it 401s forever",
	);
	assert.equal(merged.refresh, "NEW-R");
	assert.equal(merged.expires, 2);
});

test("a refresh keeps the old refresh token when the provider mints no new one", () => {
	const merged = mergeRefreshedCredentials(
		{ type: "oauth", access: "STALE", refresh: "KEEP-ME" },
		{ access: "FRESH", refresh: "   " },
	);
	assert.equal(merged.access, "FRESH");
	assert.equal(
		merged.refresh,
		"KEEP-ME",
		"a blank refresh from the provider must not wipe the working one",
	);
});


test("invalidation no longer writes a 365-day cooldown entry", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { autoContinue: false },
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "invalid api key");
	assert.ok(t.readState().invalidatedByProvider?.anthropic);
	const until = t.readState().exhaustedUntilByProvider?.anthropic;
	assert.ok(
		until === undefined,
		`invalidation must not pollute cooldowns (found ${until})`,
	);
});

test("/multi-account revive restores an invalidated account to rotation", async () => {
	const accounts = {
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
		"openai-codex-account-2": {
			type: "oauth",
			access: "live-2",
			refresh: "refresh-2",
			accountId: "codex-2",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: {
			autoContinue: false,
			autoDiscover: true,
			fallbacks: ["anthropic", "openai-codex-account-2"],
		},
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "invalid api key");
	assert.ok(t.readState().invalidatedByProvider?.anthropic);
	await t.command("revive anthropic");
	assert.ok(
		!t.readState().invalidatedByProvider?.anthropic,
		"revive must clear the invalidation",
	);
});

test("an api_key provider's bare 401 is transient, not a year-long kill", async () => {
	const accounts = {
		ollama: { type: "api_key", key: "ollama-key" },
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
	};
	const t = setup({
		accounts,
		current: { provider: "ollama", id: "glm-5.2:cloud" },
		config: {
			autoContinue: false,
			autoDiscover: true,
			fallbacks: ["ollama", "anthropic"],
		},
	});
	await finishError(t, "ollama", "glm-5.2:cloud", "401 unauthorized");
	assert.ok(
		!t.readState().invalidatedByProvider?.ollama,
		"a bare 401 on an api_key provider must not kill it for a year",
	);
	const until = t.readState().exhaustedUntilByProvider?.ollama ?? 0;
	assert.ok(
		until > Date.now() && until - Date.now() <= 120_000,
		`api_key transient cooldown should be brief (sub-2min), got ${until - Date.now()}ms`,
	);
});

test("Ollama alias slots (ollama-account-2) join the rotation", async () => {
	const accounts = {
		ollama: { type: "api_key", key: "k1" },
		"ollama-account-2": { type: "api_key", key: "k2" },
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: {
			autoDiscover: true,
			fallbacks: ["anthropic", "ollama", "ollama-account-2"],
		},
	});
	await t.fire("session_start", { reason: "startup" });
	const startup = t.rec.notifies.find((m) =>
		m.includes("account(s) in rotation"),
	);
	assert.ok(startup, "session_start must report rotation size");
	assert.ok(
		/3 account\(s\) in rotation/.test(startup),
		`expected 3 accounts in rotation, got: ${startup}`,
	);
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	const switchedToOllama = t.rec.setModels.some(
		(m) => m.startsWith("ollama") || m.startsWith("ollama-account-"),
	);
	assert.ok(
		switchedToOllama,
		"a 429 on anthropic must fail over to an ollama-family slot",
	);
});

test("Alibaba/Qwen alias slots (alibaba-account-2) join the rotation", async () => {
	const accounts = {
		alibaba: { type: "api_key", key: "k1" },
		"alibaba-account-2": { type: "api_key", key: "k2" },
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: {
			autoDiscover: true,
			fallbacks: ["anthropic", "alibaba", "alibaba-account-2"],
		},
	});
	await t.fire("session_start", { reason: "startup" });
	const startup = t.rec.notifies.find((m) =>
		m.includes("account(s) in rotation"),
	);
	assert.ok(startup, "session_start must report rotation size");
	assert.ok(
		/3 account\(s\) in rotation/.test(startup),
		`expected 3 accounts in rotation, got: ${startup}`,
	);
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	const switchedToQwen = t.rec.setModels.some(
		(m) => m.startsWith("alibaba") || m.startsWith("alibaba-account-"),
	);
	assert.ok(
		switchedToQwen,
		"a 429 on anthropic must fail over to an alibaba/qwen-family slot",
	);
});

test("Kimi alias slots (kimi-coding-account-2) join the rotation", async () => {
	const accounts = {
		"kimi-coding": { type: "oauth", access: "k1", refresh: "kr1" },
		"kimi-coding-account-2": { type: "oauth", access: "k2", refresh: "kr2" },
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: {
			autoDiscover: true,
			fallbacks: ["anthropic", "kimi-coding", "kimi-coding-account-2"],
		},
	});
	await t.fire("session_start", { reason: "startup" });
	const startup = t.rec.notifies.find((m) =>
		m.includes("account(s) in rotation"),
	);
	assert.ok(startup, "session_start must report rotation size");
	assert.ok(
		/3 account\(s\) in rotation/.test(startup),
		`expected 3 accounts in rotation, got: ${startup}`,
	);
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	const switchedToKimi = t.rec.setModels.some((m) => m.startsWith("kimi-coding"));
	assert.ok(
		switchedToKimi,
		`a 429 on anthropic must fail over to a Kimi slot, got: ${t.rec.setModels.join(", ")}`,
	);
});

test("a Kimi subscription slot is registered so /login can offer it", async () => {
	const t = setup({
		accounts: {
			"kimi-coding": { type: "oauth", access: "k1", refresh: "kr1" },
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	const slot = t.providerConfigs.get("kimi-coding-account-2");
	assert.ok(slot, "the spare Kimi slot must be registered as a provider");
	assert.equal(slot.baseUrl, "https://api.kimi.com/coding");
	assert.equal(slot.api, "anthropic-messages");
	assert.ok(
		slot.models.some((model: any) => model.id === "k3"),
		"the slot must carry Kimi's own catalog, not an empty model list",
	);
	assert.equal(
		slot.oauth.isSubscription,
		true,
		"it must present as a subscription login, not an API key",
	);
	assert.equal(
		typeof slot.oauth.login,
		"function",
		"/login needs a real login flow on the slot",
	);
	assert.equal(
		slot.oauth.getApiKey({ type: "oauth", access: "tok", refresh: "r" }),
		"tok",
		"requests must authenticate with THIS slot's access token",
	);
	assert.equal(
		t.providerConfigs.has("kimi-coding"),
		false,
		"the native base Kimi provider must be left alone",
	);
});

test("native session model ignores shared preferences on startup, prompts and shutdown", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		thinkingLevel: "low",
		seedState: { lastUserModel: { provider: "openai-codex", id: "gpt-5.6-sol" }, lastUserThinkingLevel: "max" },
	});
	t.ctx.sessionManager = { getBranch: () => [] };
	try {
		await t.fire("session_start");
		await t.fire("agent_start");
		assert.equal(t.ctx.model.provider, "anthropic");
		assert.equal(t.thinkingLevel(), "low", "another pane cannot supply thinking intent");
		await t.fire("input", { text: "continue", source: "interactive" });
		assert.equal(t.ctx.model.provider, "anthropic");
		assert.deepEqual(t.rec.setModels, []);
	} finally { await t.fire("session_shutdown"); }
	assert.equal(JSON.parse(readFileSync(STATE, "utf8")).lastUserModel.provider, "openai-codex",
		"session shutdown must not publish a pane's live model as a shared default");
});

test("in-process child activations are passive and root reload reacquires ownership", async () => {
	const root = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" } });
	root.ctx.sessionManager = { getBranch: () => [] };
	await root.fire("session_start");
	const child = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		seedState: { lastUserModel: { provider: "anthropic", id: "claude-opus-4-8" } } });
	child.ctx.sessionManager = { getBranch: () => [] };
	try {
		await child.fire("session_start");
		assert.equal(child.ctx.model.provider, "openai-codex");
		await finishError(child, "openai-codex", "gpt-5.6-sol", "429 rate_limit_error");
		assert.deepEqual(child.rec.setModels, [], "parent runner alone owns child fallback");
		assert.equal(child.rec.continueCalls.length, 0);
	} finally { await child.fire("session_shutdown"); await root.fire("session_shutdown"); }
	const reloaded = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" } });
	reloaded.ctx.sessionManager = { getBranch: () => [] };
	try {
		await reloaded.fire("session_start", { reason: "reload" });
		await finishError(reloaded, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
		assert.ok(reloaded.rec.setModels.length > 0, "reload cannot permanently disable root failover");
	} finally { await reloaded.fire("session_shutdown"); }
});

test("pi-web hosted sibling sessions each activate: the in-process lease does not demote them", async () => {
	const first = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" }, piWebHost: true });
	first.ctx.sessionManager = { getBranch: () => [] };
	await first.fire("session_start");
	const second = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		piWebHost: true,
		seedState: { lastUserModel: { provider: "anthropic", id: "claude-opus-4-8" } } });
	second.ctx.sessionManager = { getBranch: () => [] };
	try {
		await second.fire("session_start");
		await finishError(second, "openai-codex", "gpt-5.6-sol", "429 rate_limit_error");
		assert.ok(second.rec.setModels.length > 0,
			"a pi-web sibling session is a root session: it must own its failover");
	} finally { await second.fire("session_shutdown"); await first.fire("session_shutdown"); }
});

test("PI_MULTI_ACCOUNT_INDEPENDENT_ROOTS lets any multi-session host opt in", async () => {
	const first = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" }, independentRoots: true });
	first.ctx.sessionManager = { getBranch: () => [] };
	await first.fire("session_start");
	const second = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		independentRoots: true,
		seedState: { lastUserModel: { provider: "anthropic", id: "claude-opus-4-8" } } });
	second.ctx.sessionManager = { getBranch: () => [] };
	try {
		await second.fire("session_start");
		await finishError(second, "openai-codex", "gpt-5.6-sol", "429 rate_limit_error");
		assert.ok(second.rec.setModels.length > 0,
			"an independent-roots host session must own its failover");
	} finally { await second.fire("session_shutdown"); await first.fire("session_shutdown"); }
});

test("shared proxy survives either independent-root shutdown order", async () => {
	for (const firstToClose of [true, false]) {
		rmSync(MODELS, { force: true });
		const accounts: Account = {
			"openai-codex": { type: "oauth", access: "base-fixture", refresh: "base-refresh", accountId: "base" },
			"openai-codex-account-2": { type: "oauth", access: "alias-fixture", refresh: "alias-refresh", accountId: "second" },
		};
		const first = setup({ accounts, piWebHost: true, current: { provider: "openai-codex", id: "gpt-5.6-sol" },
			config: { autoContinue: false, preferLatestModel: false } });
		first.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "web-root-a" };
		await first.fire("session_start");
		const publishedRoute = JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-2"].baseUrl;
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))["openai-codex-account-2"].type, "api_key");
		const second = setup({ reuseSlotProxyPort: true, accounts: {
			...JSON.parse(readFileSync(AUTH, "utf8")),
			"openai-codex-account-3": { type: "oauth", access: "third-fixture", refresh: "third-refresh", accountId: "third" },
		},
			piWebHost: true, current: { provider: "openai-codex", id: "gpt-5.6-sol" },
			config: { autoContinue: false, preferLatestModel: false } });
		second.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "web-root-b" };
		let firstClosed = false;
		let secondClosed = false;
		try {
			await second.fire("session_start");
			const extraRoute = JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-3"].baseUrl;
			assert.equal(new URL(extraRoute).port, new URL(publishedRoute).port);
			await (firstToClose ? first : second).fire("session_shutdown");
			if (firstToClose) firstClosed = true;
			else secondClosed = true;
			assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))["openai-codex-account-2"].type, "api_key",
				"a live sibling must keep OAuth behind the child-facing placeholder");
			assert.equal(JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-2"].baseUrl, publishedRoute);
			assert.equal((await callProxy(publishedRoute, "/codex/responses", {})).status, 401,
				"the canonical listener must still reject unauthenticated children");
			assert.equal((await callProxy(extraRoute, "/codex/responses", {})).status, 401,
				`a slot introduced by the sibling must remain routable when ${firstToClose ? "first" : "second"} exits first`);
			const thirdSlot = JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-3"];
			const realFetch = globalThis.fetch;
			try {
				globalThis.fetch = (async (_input: any, init: any) => {
					assert.equal(init.headers.authorization, "Bearer third-fixture",
						"the surviving root must still retrieve the sibling's credential from the sidecar");
					return new Response("{}", { status: 200 });
				}) as typeof fetch;
				assert.equal((await callProxy(extraRoute, "/codex/responses", {
					authorization: `Bearer ${thirdSlot.apiKey}`,
				})).status, 200);
			} finally { globalThis.fetch = realFetch; }
			await (firstToClose ? second : first).fire("session_shutdown");
			if (firstToClose) secondClosed = true;
			else firstClosed = true;
			assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))["openai-codex-account-2"].type, "oauth",
				"only the final root restores the child-facing auth file");
			assert.equal(JSON.parse(readFileSync(MODELS, "utf8")).providers?.["openai-codex-account-2"], undefined);
			await assert.rejects(callProxy(publishedRoute, "/codex/responses", {}),
				(error: any) => error?.code === "ECONNREFUSED" || error?.code === "ECONNRESET",
				"the final root must close the canonical listener");
		} finally {
			if (!secondClosed) await second.fire("session_shutdown");
			if (!firstClosed) await first.fire("session_shutdown");
			rmSync(MODELS, { force: true });
		}
	}
});

test("same-session rehydrate takes over failover without releasing shared proxy", async () => {
	rmSync(MODELS, { force: true });
	const accounts: Account = {
		"openai-codex": { type: "oauth", access: "base-fixture", refresh: "base-refresh", accountId: "base" },
		"openai-codex-account-2": { type: "oauth", access: "alias-fixture", refresh: "alias-refresh", accountId: "second" },
	};
	const original = setup({ accounts, piWebHost: true, current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		hostCodexModels: ["gpt-5.6-sol"], config: { autoContinue: false, preferLatestModel: false } });
	original.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "restored-session" };
	await original.fire("session_start");
	const publishedRoute = JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-2"].baseUrl;
	const replacement = setup({ reuseSlotProxyPort: true, accounts: JSON.parse(readFileSync(AUTH, "utf8")),
		piWebHost: true, current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		hostCodexModels: ["gpt-5.6-sol"], config: { autoContinue: false, preferLatestModel: false } });
	replacement.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "restored-session" };
	let originalClosed = false;
	try {
		await replacement.fire("session_start");
		await finishError(replacement, "openai-codex", "gpt-5.6-sol", "Codex error: The usage limit has been reached");
		assert.ok(replacement.rec.setModels.includes("openai-codex-account-2/gpt-5.6-sol"));
		await finishError(original, "openai-codex", "gpt-5.6-sol", "Codex error: The usage limit has been reached");
		assert.deepEqual(original.rec.setModels, [], "superseded instance must not switch the same session again");
		await original.fire("session_shutdown");
		originalClosed = true;
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))["openai-codex-account-2"].type, "api_key");
		assert.equal((await callProxy(publishedRoute, "/codex/responses", {})).status, 401);
	} finally {
		if (!originalClosed) await original.fire("session_shutdown");
		await replacement.fire("session_shutdown");
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))["openai-codex-account-2"].type, "oauth");
		rmSync(MODELS, { force: true });
	}
});

test("terminal Pi rehydrates the same session without admitting a different child", async () => {
	rmSync(MODELS, { force: true });
	const accounts: Account = {
		"openai-codex": { type: "oauth", access: "base-fixture", refresh: "base-refresh", accountId: "base" },
		"openai-codex-account-2": { type: "oauth", access: "alias-fixture", refresh: "alias-refresh", accountId: "second" },
	};
	const makeSession = (sessionId: string, reuseSlotProxyPort = false) => {
		const t = setup({ accounts: reuseSlotProxyPort ? JSON.parse(readFileSync(AUTH, "utf8")) : accounts,
			reuseSlotProxyPort, current: { provider: "openai-codex", id: "gpt-5.6-sol" },
			hostCodexModels: ["gpt-5.6-sol"], config: { autoContinue: false, preferLatestModel: false } });
		t.ctx.sessionManager = { getBranch: () => [], getSessionId: () => sessionId };
		return t;
	};
	const first = makeSession("terminal-session");
	await first.fire("session_start");
	const debugPath = join(AGENT_DIR, "provider-failover-debug.log");
	assert.ok(existsSync(MODELS), `terminal owner must publish models; notifications=${JSON.stringify(first.rec.notifies)}; decisions=${existsSync(debugPath) ? readFileSync(debugPath, "utf8").split("\n").slice(-20).join("\n") : "no decision log"}`);
	const publishedRoute = JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-2"].baseUrl;
	const resumed = makeSession("terminal-session", true);
	let firstClosed = false;
	let different: ReturnType<typeof setup> | undefined;
	try {
		await resumed.fire("session_start");
		await finishError(resumed, "openai-codex", "gpt-5.6-sol", "Codex error: The usage limit has been reached");
		assert.ok(resumed.rec.setModels.includes("openai-codex-account-2/gpt-5.6-sol"));
		await finishError(first, "openai-codex", "gpt-5.6-sol", "Codex error: The usage limit has been reached");
		assert.deepEqual(first.rec.setModels, []);
		await first.fire("session_shutdown");
		firstClosed = true;
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))["openai-codex-account-2"].type, "api_key");
		assert.equal((await callProxy(publishedRoute, "/codex/responses", {})).status, 401);
		different = makeSession("different-child", true);
		await different.fire("session_start");
		await finishError(different, "openai-codex", "gpt-5.6-sol", "Codex error: The usage limit has been reached");
		assert.deepEqual(different.rec.setModels, [], "a distinct in-process terminal child stays passive");
	} finally {
		if (different) await different.fire("session_shutdown");
		if (!firstClosed) await first.fire("session_shutdown");
		await resumed.fire("session_shutdown");
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))["openai-codex-account-2"].type, "oauth");
		rmSync(MODELS, { force: true });
	}
});

test("overlapping independent-root startup and shutdown retains the canonical proxy", async () => {
	rmSync(MODELS, { force: true });
	const accounts: Account = {
		"openai-codex-account-2": { type: "oauth", access: "alias-fixture", refresh: "alias-refresh", accountId: "second" },
	};
	const first = setup({ accounts, piWebHost: true, current: { provider: "anthropic", id: "claude-opus-4-8" } });
	first.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "overlap-first" };
	const firstStart = first.fire("session_start");
	const second = setup({ reuseSlotProxyPort: true, accounts: JSON.parse(readFileSync(AUTH, "utf8")),
		piWebHost: true, current: { provider: "anthropic", id: "claude-opus-4-8" } });
	second.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "overlap-second" };
	let firstClosed = false;
	try {
		const secondStart = second.fire("session_start");
		await first.fire("session_shutdown");
		firstClosed = true;
		await Promise.all([firstStart, secondStart]);
		const route = JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-2"].baseUrl;
		assert.equal(new URL(route).port, String(currentSlotProxyPort()));
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))["openai-codex-account-2"].type, "api_key");
		assert.equal((await callProxy(route, "/codex/responses", {})).status, 401);
	} finally {
		if (!firstClosed) await first.fire("session_shutdown");
		await second.fire("session_shutdown");
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))["openai-codex-account-2"].type, "oauth");
		rmSync(MODELS, { force: true });
	}
});

test("a proxy-disabled sibling cannot expose or unpublish another root's placeholders", async () => {
	rmSync(MODELS, { force: true });
	const accounts: Account = {
		"openai-codex-account-2": { type: "oauth", access: "alias-fixture", refresh: "alias-refresh", accountId: "second" },
	};
	const owner = setup({ accounts, piWebHost: true, current: { provider: "anthropic", id: "claude-opus-4-8" } });
	owner.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "proxy-owner" };
	await owner.fire("session_start");
	const route = JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-2"].baseUrl;
	const disabled = setup({ reuseSlotProxyPort: true, accounts: JSON.parse(readFileSync(AUTH, "utf8")),
		piWebHost: true, config: { childProxy: false }, current: { provider: "anthropic", id: "claude-opus-4-8" } });
	disabled.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "proxy-disabled-sibling" };
	let disabledClosed = false;
	try {
		await disabled.fire("session_start");
		assert.equal(disabled.providerConfigs.get("openai-codex-account-2")?.baseUrl, route,
			"the sibling must not send a published placeholder to public ChatGPT");
		await disabled.fire("session_shutdown");
		disabledClosed = true;
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))["openai-codex-account-2"].type, "api_key");
		assert.equal(JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-2"].baseUrl, route);
		assert.equal((await callProxy(route, "/codex/responses", {})).status, 401);
	} finally {
		if (!disabledClosed) await disabled.fire("session_shutdown");
		await owner.fire("session_shutdown");
		rmSync(MODELS, { force: true });
	}
});

test("a preloaded proxy-disabled sibling repairs a public alias after another root shadows it", async () => {
	rmSync(MODELS, { force: true });
	const accounts: Account = {
		"openai-codex-account-2": { type: "oauth", access: "alias-fixture", refresh: "alias-refresh", accountId: "second" },
	};
	const owner = setup({ accounts, piWebHost: true, current: { provider: "anthropic", id: "claude-opus-4-8" } });
	owner.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "late-owner" };
	const disabled = setup({ reuseSlotProxyPort: true, accounts, piWebHost: true,
		config: { childProxy: false }, current: { provider: "anthropic", id: "claude-opus-4-8" } });
	disabled.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "preloaded-disabled" };
	assert.equal(disabled.providerConfigs.get("openai-codex-account-2")?.baseUrl, "https://chatgpt.com/backend-api",
		"before publication, a proxy-disabled root can register the real OAuth route");
	let ownerClosed = false;
	let disabledClosed = false;
	try {
		await owner.fire("session_start");
		const route = JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-2"].baseUrl;
		await disabled.fire("session_start");
		assert.equal(disabled.providerConfigs.get("openai-codex-account-2")?.baseUrl, route,
			"startup must re-register the alias rather than send a new placeholder to ChatGPT");
		await disabled.fire("session_shutdown");
		disabledClosed = true;
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))["openai-codex-account-2"].type, "api_key");
		await owner.fire("session_shutdown");
		ownerClosed = true;
	} finally {
		if (!disabledClosed) await disabled.fire("session_shutdown");
		if (!ownerClosed) await owner.fire("session_shutdown");
		rmSync(MODELS, { force: true });
	}
});

test("an already-running proxy-disabled root switches its alias before a sibling publishes placeholders", async () => {
	rmSync(MODELS, { force: true });
	const accounts: Account = {
		"openai-codex-account-2": { type: "oauth", access: "alias-fixture", refresh: "alias-refresh", accountId: "second" },
	};
	const enabled = setup({ accounts, piWebHost: true, current: { provider: "anthropic", id: "claude-opus-4-8" } });
	enabled.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "later-publisher" };
	const disabled = setup({ reuseSlotProxyPort: true, accounts, piWebHost: true,
		config: { childProxy: false }, current: { provider: "anthropic", id: "claude-opus-4-8" } });
	disabled.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "already-running-disabled" };
	await disabled.fire("session_start");
	assert.equal(disabled.providerConfigs.get("openai-codex-account-2")?.baseUrl, "https://chatgpt.com/backend-api");
	let enabledClosed = false;
	try {
		await enabled.fire("session_start");
		const route = JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-2"].baseUrl;
		assert.equal(disabled.providerConfigs.get("openai-codex-account-2")?.baseUrl, route,
			"the public alias must be retired before any child-facing placeholder is published");
		await enabled.fire("session_shutdown");
		enabledClosed = true;
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))["openai-codex-account-2"].type, "api_key",
			"the still-running disabled root must keep the canonical route alive");
		assert.equal((await callProxy(route, "/codex/responses", {})).status, 401);
	} finally {
		if (!enabledClosed) await enabled.fire("session_shutdown");
		await disabled.fire("session_shutdown");
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))["openai-codex-account-2"].type, "oauth");
		rmSync(MODELS, { force: true });
	}
});

test("unusable slots never restore hidden OAuth before the last root exits", async () => {
	rmSync(MODELS, { force: true });
	const slot = "openai-codex-account-2";
	const first = setup({ piWebHost: true, accounts: {
		[slot]: { type: "oauth", access: "expired-fixture", refresh: "fixture-refresh", accountId: "second" },
	}, current: { provider: "anthropic", id: "claude-opus-4-8" } });
	first.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "expired-first" };
	await first.fire("session_start");
	const sidecar = JSON.parse(readFileSync(PROXY_OAUTH_SIDECAR, "utf8"));
	writeFileSync(PROXY_OAUTH_SIDECAR, JSON.stringify({
		...sidecar, [slot]: { ...sidecar[slot], refresh: undefined, expires: 1 },
	}));
	const second = setup({ reuseSlotProxyPort: true, piWebHost: true,
		accounts: JSON.parse(readFileSync(AUTH, "utf8")),
		current: { provider: "anthropic", id: "claude-opus-4-8" } });
	second.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "expired-second" };
	let firstClosed = false;
	try {
		await second.fire("session_start");
		await first.fire("session_shutdown");
		firstClosed = true;
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))[slot].type, "api_key",
			"a still-active root may not expose unusable real OAuth in child-facing auth");
	} finally {
		if (!firstClosed) await first.fire("session_shutdown");
		await second.fire("session_shutdown");
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))[slot].type, "oauth");
		rmSync(MODELS, { force: true });
	}
});

test("a pi-subagents child process stays passive even under pi-web", async () => {
	const child = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		subagentChild: true, piWebHost: true,
		seedState: { lastUserModel: { provider: "anthropic", id: "claude-opus-4-8" } } });
	child.ctx.sessionManager = { getBranch: () => [] };
	try {
		await child.fire("session_start");
		await finishError(child, "openai-codex", "gpt-5.6-sol", "429 rate_limit_error");
		assert.deepEqual(child.rec.setModels, [], "parent runner alone owns child fallback");
		assert.equal(child.rec.continueCalls.length, 0);
	} finally { await child.fire("session_shutdown"); }
});

test("explicit child marker cannot join independent host's proxy membership", async () => {
	rmSync(MODELS, { force: true });
	const accounts: Account = {
		"openai-codex": { type: "oauth", access: "base-fixture", refresh: "base-refresh", accountId: "base" },
		"openai-codex-account-2": { type: "oauth", access: "alias-fixture", refresh: "alias-refresh", accountId: "second" },
	};
	const root = setup({ accounts, independentRoots: true, current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		config: { autoContinue: false, preferLatestModel: false } });
	root.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "sdk-root" };
	await root.fire("session_start");
	const publishedRoute = JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-2"].baseUrl;
	const child = setup({ reuseSlotProxyPort: true, accounts: JSON.parse(readFileSync(AUTH, "utf8")),
		independentRoots: true, subagentChild: true, current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		config: { autoContinue: false, preferLatestModel: false } });
	child.ctx.sessionManager = { getBranch: () => [], getSessionId: () => "sdk-child" };
	let rootClosed = false;
	try {
		await child.fire("session_start");
		await finishError(child, "openai-codex", "gpt-5.6-sol", "Codex error: The usage limit has been reached");
		assert.deepEqual(child.rec.setModels, [], "PI_SUBAGENT_CHILD takes precedence over the independent-root opt-in");
		await root.fire("session_shutdown");
		rootClosed = true;
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))["openai-codex-account-2"].type, "oauth",
			"a passive child cannot keep the parent's publication alive");
		assert.equal(JSON.parse(readFileSync(MODELS, "utf8")).providers?.["openai-codex-account-2"], undefined);
		await assert.rejects(callProxy(publishedRoute, "/codex/responses", {}),
			(error: any) => error?.code === "ECONNREFUSED" || error?.code === "ECONNRESET");
	} finally {
		await child.fire("session_shutdown");
		if (!rootClosed) await root.fire("session_shutdown");
		rmSync(MODELS, { force: true });
	}
});

test("manual model selection adopts host per-model thinking defaults in auto mode", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" }, thinkingLevel: "low" });
	await t.fire("session_start");
	await t.fire("agent_start");
	t.ctx.model = { provider: "openai-codex", id: "gpt-5.6-sol" };
	t.userSetsThinking("high");
	await t.fire("thinking_level_select", { level: "high", previousLevel: "low" });
	await t.fire("model_select", { model: t.ctx.model, source: "set" });
	await t.fire("agent_start");
	assert.equal(t.thinkingLevel(), "high");
	await t.fire("session_shutdown");
});

test("session_start restores lastUserModel after Pi falls back to anthropic/claude-opus-4-8", async () => {
	installCursorProvider();
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			cursor: { type: "oauth", access: "c", refresh: "cr" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		thinkingLevel: "high",
		modelSetThinkingLevel: "low",
		config: { includeCursor: true, fallbacks: ["anthropic", "cursor"] },
		seedState: {
			stateVersion: 5,
			lastUserModel: { provider: "cursor", id: "cursor-grok-4.6" },
			lastUserThinkingLevel: "high",
			lastModelByFamily: { cursor: "cursor-grok-4.6" },
			exhaustedUntilByProvider: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			lastSwitches: [],
		},
	});
	await t.fire("session_start", { reason: "startup" });
	assert.deepEqual(
		t.ctx.model,
		{ provider: "cursor", id: "cursor-grok-4.6" },
		`startup must put the session back on the last live model, not Pi's anthropic default; setModels=${t.rec.setModels.join(",")}`,
	);
	assert.equal(t.thinkingLevel(), "high");
	uninstallCursorProvider();
});

test("explicit CLI model wins over remembered startup state and is not remembered on shutdown", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "c",
				refresh: "cr",
				accountId: "codex-2",
			},
		},
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		thinkingLevel: "high",
		config: { enabled: false },
		cliArgs: ["--model", "openai-codex-account-2/gpt-5.5"],
		seedState: {
			stateVersion: 5,
			lastUserModel: { provider: "anthropic", id: "claude-opus-4-8" },
			lastUserThinkingLevel: "low",
			lastModelByFamily: { anthropic: "claude-opus-4-8" },
			lastSwitches: [],
		},
	});
	await t.fire("session_start", { reason: "startup" });
	assert.deepEqual(t.ctx.model, {
		provider: "openai-codex-account-2",
		id: "gpt-5.5",
	});
	assert.equal(t.thinkingLevel(), "high");
	assert.ok(!t.rec.notifies.some((message) => message.includes("restored")));
	await t.fire("session_shutdown");
	assert.deepEqual(t.readState().lastUserModel, {
		provider: "anthropic",
		id: "claude-opus-4-8",
	});
	assert.equal(t.readState().lastUserThinkingLevel, "low");
});

test("explicit CLI model thinking is catalog-resolved before startup fallback", async (suite) => {
	const provider = "openai-codex";
	const base = "acme:model/v1.2+fast@2026-09-01";
	for (const scenario of [
		{
			name: "a complete real model ID ending in :high wins",
			models: [`${base}:high`],
			currentId: `${base}:high`,
			cliArgs: ["--model", `${provider}/${base}:high`],
			expectedThinking: "low",
		},
		{
			name: "a valid suffix applies when the stripped model resolves",
			models: [base],
			currentId: base,
			cliArgs: ["--model", `${provider}/${base}:high`],
			expectedThinking: "high",
		},
		{
			name: "a valid suffix applies to a recognized-provider custom model",
			models: [base],
			currentId: "future-model",
			cliArgs: ["--model", `${provider}/future-model:high`],
			expectedThinking: "high",
		},
		{
			name: "--provider custom model shorthand follows the same resolution",
			models: [base],
			currentId: "future-model",
			cliArgs: ["--provider", provider, "--model", "future-model:high"],
			expectedThinking: "high",
		},
		{
			name: "an invalid suffix is not a thinking override",
			models: [base],
			currentId: `${base}:turbo`,
			cliArgs: ["--model", `${provider}/${base}:turbo`],
			expectedThinking: "low",
		},
		{
			name: "standalone --thinking takes precedence",
			models: [base],
			currentId: base,
			cliArgs: ["--thinking", "high", "--model", `${provider}/${base}:low`],
			expectedThinking: "high",
		},
		{
			name: "invalid standalone --thinking does not suppress model shorthand",
			models: [base],
			currentId: base,
			cliArgs: ["--thinking", "invalid", "--model", `${provider}/${base}:high`],
			expectedThinking: "high",
		},
	]) {
		await suite.test(scenario.name, async () => {
			const t = setup({
				accounts: {
					[provider]: { type: "api_key" },
					anthropic: { type: "oauth", access: "a", refresh: "ar" },
				},
				hostCodexModels: scenario.models,
				current: { provider, id: scenario.currentId },
				thinkingLevel: "medium",
				modelSetThinkingLevel: "low",
				config: { fallbacks: ["anthropic"] },
				cliArgs: scenario.cliArgs,
			});
			await t.fire("session_start", { reason: "startup" });
			assert.equal(
				t.ctx.model.provider,
				"anthropic",
				"the unavailable launch model must fall back before agent_start",
			);
			assert.equal(t.thinkingLevel(), scenario.expectedThinking);
			await t.fire("session_shutdown");
		});
	}
});

test("explicit CLI thinking wins while ordinary model restoration remains enabled", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "c",
				refresh: "cr",
				accountId: "codex-2",
			},
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		thinkingLevel: "high",
		modelSetThinkingLevel: "low",
		config: { enabled: false },
		cliArgs: ["--thinking", "high"],
		seedState: {
			stateVersion: 5,
			lastUserModel: {
				provider: "openai-codex-account-2",
				id: "gpt-5.5",
			},
			lastUserThinkingLevel: "medium",
			lastModelByFamily: { "openai-codex": "gpt-5.5" },
			lastSwitches: [],
		},
	});
	await t.fire("session_start", { reason: "startup" });
	assert.deepEqual(t.ctx.model, {
		provider: "openai-codex-account-2",
		id: "gpt-5.5",
	});
	assert.equal(t.thinkingLevel(), "high");
	assert.deepEqual(t.rec.thinkingLevels, ["high"]);
	await t.setModel("anthropic", "claude-opus-4-8");
	await t.fire("session_shutdown");
	assert.deepEqual(t.readState().lastUserModel, {
		provider: "anthropic",
		id: "claude-opus-4-8",
	});
	assert.equal(t.readState().lastUserThinkingLevel, "medium");
});

test("internal thinking restores do not become explicit CLI intent", async (suite) => {
	for (const delivery of ["sync", "delayed"] as const) {
		await suite.test(`${delivery} thinking event delivery`, async () => {
			const t = setup({
				accounts: {
					anthropic: { type: "oauth", access: "a", refresh: "ar" },
				},
				current: { provider: "anthropic", id: "claude-opus-4-8" },
				thinkingLevel: "low",
				thinkingLevelSelectDelivery: delivery,
				config: { enabled: false },
				cliArgs: ["--thinking", "high"],
				seedState: {
					stateVersion: 5,
					lastUserModel: { provider: "anthropic", id: "claude-opus-4-8" },
					lastUserThinkingLevel: "medium",
					lastModelByFamily: { anthropic: "claude-opus-4-8" },
					lastSwitches: [],
				},
			});
			await t.fire("session_start", { reason: "startup" });
			assert.equal(t.thinkingLevel(), "high");
			assert.equal(
				t.readState().lastUserThinkingLevel,
				"medium",
				"the extension's own restore must not persist the one-shot CLI level",
			);

			t.userSetsThinking("low");
			await t.fire("thinking_level_select", {
				level: "low",
				previousLevel: "high",
			});
			t.userSetsThinking("high");
			await t.fire("thinking_level_select", {
				level: "high",
				previousLevel: "low",
			});
			assert.equal(
				t.readState().lastUserThinkingLevel,
				"high",
				"the genuine identical choice must be recorded before delayed internal delivery",
			);
			await t.settleThinkingLevelSelects();
			await t.fire("session_shutdown");
			assert.equal(
				t.readState().lastUserThinkingLevel,
				"high",
				"a later genuine identical choice must take ownership of thinking intent",
			);
		});
	}
});

test("native model thinking resets do not become explicit CLI intent", async (suite) => {
	for (const delivery of ["before", "after"] as const) {
		await suite.test(`${delivery} model_select delivery`, async () => {
			const t = setup({
				accounts: {
					anthropic: { type: "oauth", access: "a", refresh: "ar" },
					"openai-codex-account-2": {
						type: "oauth",
						access: "c",
						refresh: "cr",
						accountId: "codex-2",
					},
				},
				current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
				thinkingLevel: "high",
				modelSetThinkingLevel: "low",
				modelThinkingLevelSelectDelivery: delivery,
				config: { enabled: false },
				cliArgs: ["--model", "openai-codex-account-2/gpt-5.5"],
				seedState: {
					stateVersion: 5,
					lastUserModel: { provider: "anthropic", id: "claude-opus-4-8" },
					lastUserThinkingLevel: "high",
					lastModelByFamily: { anthropic: "claude-opus-4-8" },
					lastSwitches: [],
				},
			});
			await t.fire("session_start", { reason: "startup" });
			await t.setModel("anthropic", "claude-opus-4-8");
			await t.settleThinkingLevelSelects();
			assert.equal(t.thinkingLevel(), "low");
			assert.equal(
				t.readState().lastUserThinkingLevel,
				"high",
				"the model's native reset must not become remembered user intent",
			);

			t.userSetsThinking("high");
			await t.fire("thinking_level_select", {
				level: "high",
				previousLevel: "low",
			});
			t.userSetsThinking("low");
			await t.fire("thinking_level_select", {
				level: "low",
				previousLevel: "high",
			});
			await t.fire("session_shutdown");
			assert.deepEqual(t.readState().lastUserModel, {
				provider: "anthropic",
				id: "claude-opus-4-8",
			});
			assert.equal(
				t.readState().lastUserThinkingLevel,
				"low",
				"a later genuine identical choice must not be hidden",
			);
		});
	}
});

test("explicit CLI model can be replaced by a genuine thinking selection only", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "c",
				refresh: "cr",
				accountId: "codex-2",
			},
		},
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		thinkingLevel: "high",
		config: { enabled: false },
		cliArgs: ["--model", "openai-codex-account-2/gpt-5.5"],
		seedState: {
			stateVersion: 5,
			lastUserModel: { provider: "anthropic", id: "claude-opus-4-8" },
			lastUserThinkingLevel: "low",
			lastModelByFamily: { anthropic: "claude-opus-4-8" },
			lastSwitches: [],
		},
	});
	await t.fire("session_start", { reason: "startup" });
	t.userSetsThinking("medium");
	await t.fire("thinking_level_select", {
		level: "medium",
		previousLevel: "high",
	});
	await t.fire("session_shutdown");
	assert.deepEqual(t.readState().lastUserModel, {
		provider: "anthropic",
		id: "claude-opus-4-8",
	});
	assert.equal(t.readState().lastUserThinkingLevel, "medium");
});

test("no-session explicit launch neither restores nor overwrites the global preference", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "c",
				refresh: "cr",
				accountId: "codex-2",
			},
		},
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		thinkingLevel: "high",
		config: { enabled: false },
		cliArgs: [
			"--no-session",
			"--model",
			"openai-codex-account-2/gpt-5.5",
			"--thinking",
			"high",
		],
		seedState: {
			stateVersion: 5,
			lastUserModel: { provider: "anthropic", id: "claude-opus-4-8" },
			lastUserThinkingLevel: "low",
			lastModelByFamily: { anthropic: "claude-opus-4-8" },
			lastSwitches: [],
		},
	});
	await t.fire("session_start", { reason: "startup" });
	assert.deepEqual(t.ctx.model, {
		provider: "openai-codex-account-2",
		id: "gpt-5.5",
	});
	await t.fire("session_shutdown");
	assert.deepEqual(t.readState().lastUserModel, {
		provider: "anthropic",
		id: "claude-opus-4-8",
	});
	assert.equal(t.readState().lastUserThinkingLevel, "low");
});

test("explicit CLI preference can be replaced by a genuine user model selection", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "c",
				refresh: "cr",
				accountId: "codex-2",
			},
		},
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		thinkingLevel: "high",
		config: { enabled: false },
		cliArgs: ["--model", "openai-codex-account-2/gpt-5.5"],
		seedState: {
			stateVersion: 5,
			lastUserModel: { provider: "anthropic", id: "claude-opus-4-8" },
			lastUserThinkingLevel: "low",
			lastModelByFamily: { anthropic: "claude-opus-4-8" },
			lastSwitches: [],
		},
	});
	await t.fire("session_start", { reason: "startup" });
	t.setCurrent("anthropic", "claude-opus-4-8");
	await t.fire("model_select", {
		model: { provider: "anthropic", id: "claude-opus-4-8" },
		previousModel: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		source: "set",
	});
	await t.fire("session_shutdown");
	assert.deepEqual(t.readState().lastUserModel, {
		provider: "anthropic",
		id: "claude-opus-4-8",
	});
});

test("manual rotation commands own the model preference after an explicit CLI launch", async (suite) => {
	for (const command of ["next", "switch anthropic", "best"]) {
		await suite.test(command, async () => {
			const t = setup({
				accounts: {
					anthropic: { type: "oauth", access: "a", refresh: "ar" },
					"openai-codex-account-2": {
						type: "oauth",
						access: "c",
						refresh: "cr",
						accountId: "codex-2",
					},
				},
				current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
				thinkingLevel: "high",
				cliArgs: ["--model", "openai-codex-account-2/gpt-5.5"],
				seedState: {
					stateVersion: 5,
					lastUserModel: { provider: "alibaba", id: "qwen3.7-max" },
					lastUserThinkingLevel: "low",
					lastModelByFamily: { qwen: "qwen3.7-max" },
					lastSwitches: [],
				},
			});
			await t.fire("session_start", { reason: "startup" });
			await t.command(command);
			assert.notEqual(t.ctx.model.provider, "openai-codex-account-2");
			await t.fire("session_shutdown");
			assert.deepEqual(t.readState().lastUserModel, t.ctx.model);
			assert.equal(
				t.readState().lastUserThinkingLevel,
				"low",
				"a manual model choice must not take ownership of thinking",
			);
		});
	}
});

test("manual no-op choices own the model preference after an explicit CLI launch", async (suite) => {
	for (const command of ["best", "switch openai-codex-account-2/gpt-5.5"]) {
		await suite.test(command, async () => {
			const current = { provider: "openai-codex-account-2", id: "gpt-5.5" };
			const t = setup({
				accounts: {
					"openai-codex-account-2": {
						type: "oauth",
						access: "c",
						refresh: "cr",
						accountId: "codex-2",
					},
				},
				current,
				thinkingLevel: "high",
				cliArgs: ["--model", `${current.provider}/${current.id}`],
				seedState: {
					stateVersion: 5,
					lastUserModel: { provider: "anthropic", id: "claude-opus-4-8" },
					lastUserThinkingLevel: "low",
					lastModelByFamily: { anthropic: "claude-opus-4-8" },
					lastSwitches: [],
				},
			});
			await t.fire("session_start", { reason: "startup" });
			await t.command(command);
			await t.fire("session_shutdown");
			assert.deepEqual(t.readState().lastUserModel, current);
			assert.equal(t.readState().lastUserThinkingLevel, "low");
		});
	}
});

test("pi-subagents child keeps its explicit launch model and delegates fallback to the parent runner", async () => {
	const t = setup({
		accounts: {
			qoder: { type: "api_key", key: "qoder-key" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "codex-token",
				refresh: "codex-refresh",
				accountId: "codex-2",
			},
		},
		current: { provider: "qoder", id: "qfmodel" },
		thinkingLevel: "high",
		subagentChild: true,
		settings: {
			defaultProvider: "openai-codex-account-2",
			defaultModel: "gpt-5.6-sol",
		},
		seedState: {
			stateVersion: 5,
			lastUserModel: {
				provider: "openai-codex-account-2",
				id: "gpt-5.6-sol",
			},
			lastUserThinkingLevel: "medium",
			lastModelByFamily: { "openai-codex": "gpt-5.6-sol" },
			exhaustedUntilByProvider: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			lastSwitches: [],
			pendingFrom: "openai-codex-account-2/gpt-5.6-sol",
			pendingReason: "parent session is waiting for quota reset",
			pendingSince: 123,
			pendingOwner: "parent-session-fixture",
		},
	});
	const authBeforeChild = readFileSync(AUTH, "utf8");
	const modelsBeforeChild = existsSync(MODELS)
		? readFileSync(MODELS, "utf8")
		: undefined;

	await t.fire("session_start", { reason: "startup" });
	assert.equal(
		t.readState().pendingFrom,
		"openai-codex-account-2/gpt-5.6-sol",
		"child startup must preserve the parent's persisted pending recovery",
	);
	assert.deepEqual(t.ctx.model, { provider: "qoder", id: "qfmodel" });
	assert.equal(t.thinkingLevel(), "high");
	assert.deepEqual(
		t.rec.setModels,
		[],
		"child startup must not restore the parent process's remembered model",
	);
	assert.equal(
		readFileSync(AUTH, "utf8"),
		authBeforeChild,
		"a delegated child must not replace shared OAuth credentials with proxy placeholders",
	);
	assert.equal(
		existsSync(MODELS) ? readFileSync(MODELS, "utf8") : undefined,
		modelsBeforeChild,
		"a delegated child must not publish its short-lived routes into shared models.json",
	);
	const localCodex = t.providerConfigs.get("openai-codex-account-2");
	assert.match(String(localCodex?.baseUrl), /^http:\/\/127\.0\.0\.1:\d+\//);
	assert.equal(
		(
			await callProxy(localCodex.baseUrl, "/codex/responses", {
				authorization: "Bearer deliberately-wrong",
			})
		).status,
		401,
		"the child still needs a process-local route for the exact provider it was launched on",
	);
	assert.equal(
		t.readState().pendingFrom,
		"openai-codex-account-2/gpt-5.6-sol",
		"serving a child proxy request must preserve the parent's pending recovery",
	);

	await t.fire("before_agent_start");
	assert.equal(
		t.readState().pendingFrom,
		"openai-codex-account-2/gpt-5.6-sol",
		"starting the child turn must not clear the parent's persisted pending recovery",
	);
	await finishError(t, "qoder", "qfmodel", "429 rate limit");
	assert.deepEqual(
		t.rec.setModels,
		[],
		"child errors must surface to pi-subagents instead of starting a competing failover chain",
	);
	assert.equal(t.rec.continueCalls.length, 0);
	assert.equal(t.rec.sent.length, 0);
	await t.fire("model_select", {
		model: { provider: "qoder", id: "qfmodel" },
		source: "set",
	});
	await t.fire("session_shutdown");
	assert.equal(readFileSync(AUTH, "utf8"), authBeforeChild);
	assert.equal(
		existsSync(MODELS) ? readFileSync(MODELS, "utf8") : undefined,
		modelsBeforeChild,
		"child shutdown must not restore or unpublish files it never owned",
	);
	assert.equal(
		t.readState().pendingFrom,
		"openai-codex-account-2/gpt-5.6-sol",
		"a delegated child must not clear the parent process's pending recovery",
	);
	assert.equal(
		t.readState().pendingReason,
		"parent session is waiting for quota reset",
	);
});

test("session_start restores settings.json default when lastUserModel is missing", async () => {
	installCursorProvider();
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			cursor: { type: "oauth", access: "c", refresh: "cr" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { includeCursor: true, fallbacks: ["anthropic", "cursor"] },
		settings: {
			defaultProvider: "cursor",
			defaultModel: "cursor-grok-4.6",
		},
	});
	await t.fire("session_start", { reason: "startup" });
	assert.deepEqual(
		t.ctx.model,
		{ provider: "cursor", id: "cursor-grok-4.6" },
		`settings.json default must win over Pi's anthropic fallback; setModels=${t.rec.setModels.join(",")}`,
	);
	uninstallCursorProvider();
});

test("startup preflight restores lastUserModel instead of failing over Pi's accidental kimi fallback", async () => {
	installCursorProvider();
	const t = setup({
		accounts: {
			"kimi-coding": { type: "oauth", access: "k", refresh: "kr" },
			cursor: { type: "oauth", access: "c", refresh: "cr" },
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
		},
		current: { provider: "kimi-coding", id: "k3" },
		config: {
			includeCursor: true,
			fallbacks: ["kimi-coding", "anthropic", "cursor"],
		},
		seedState: {
			stateVersion: 5,
			lastUserModel: { provider: "cursor", id: "cursor-grok-4.6" },
			lastModelByFamily: { cursor: "cursor-grok-4.6" },
			exhaustedUntilByProvider: { "kimi-coding": Date.now() + 60 * 60 * 1000 },
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			lastSwitches: [],
		},
	});
	await t.fire("session_start", { reason: "startup" });
	assert.deepEqual(
		t.ctx.model,
		{ provider: "cursor", id: "cursor-grok-4.6" },
		`kimi-on-cooldown must not steal startup; Pi's fallback is not the user's model; setModels=${t.rec.setModels.join(",")}`,
	);
	uninstallCursorProvider();
});

test("a state-version migration still remembers the last live model", async () => {
	installCursorProvider();
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			cursor: { type: "oauth", access: "c", refresh: "cr" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { includeCursor: true, fallbacks: ["anthropic", "cursor"] },
		seedState: {
			stateVersion: 3,
			lastUserModel: { provider: "cursor", id: "cursor-grok-4.6" },
			lastModelByFamily: { cursor: "cursor-grok-4.6" },
			exhaustedUntilByProvider: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			lastSwitches: [],
		},
	});
	await t.fire("session_start", { reason: "startup" });
	assert.deepEqual(
		t.ctx.model,
		{ provider: "cursor", id: "cursor-grok-4.6" },
		`migrating state must keep lastUserModel; setModels=${t.rec.setModels.join(",")}`,
	);
	uninstallCursorProvider();
});

test("Kimi OAuth and empty spare slots never pollute the static registry", async () => {
	for (const childProxy of [false, true]) {
		for (const accounts of [ONE_ACCOUNT, {
			"kimi-coding": { type: "oauth", access: "fixture-k", refresh: "fixture-r" },
			"kimi-coding-account-2": { type: "oauth", access: "fixture-k2", refresh: "fixture-r2" },
		}] as Account[]) {
			writeFileSync(MODELS, JSON.stringify({ providers: { custom: { modelOverrides: { mine: { contextWindow: 1234 } } } } }));
			const t = setup({ accounts, config: { childProxy } });
			try {
				for (const event of ["session_start", "rediscover", "reload"]) {
					if (event === "session_start") await t.fire(event);
					else await t.command(event);
					const providers = JSON.parse(readFileSync(MODELS, "utf8")).providers;
					assert.deepEqual(Object.keys(providers).filter(id => id.startsWith("kimi-coding")), []);
					assert.equal(providers.custom.modelOverrides.mine.contextWindow, 1234);
					assert.ok(t.providerConfigs.has("kimi-coding-account-2"), "login registration remains available");
				}
			} finally { await t.fire("session_shutdown"); }
		}
	}
});

test("a keyed Kimi slot is published for bare children without publishing its OAuth spare", async () => {
	const t = setup({
		accounts: {
			"kimi-coding": { type: "api_key", key: "fixture-kimi-base" },
			"kimi-coding-account-2": { type: "api_key", key: "fixture-kimi-slot" },
		},
	});
	await t.fire("session_start");
	const modelsJson = JSON.parse(readFileSync(MODELS, "utf8"));
	const slot = modelsJson.providers?.["kimi-coding-account-2"];
	assert.ok(slot, "kimi-coding-account-2 must be provisioned into models.json");
	assert.equal(slot.api, "anthropic-messages");
	assert.equal(slot.baseUrl, "https://api.kimi.com/coding");
	assert.ok(
		Array.isArray(slot.models) &&
			slot.models.every(
				(model: unknown) =>
					!!model &&
					typeof model === "object" &&
					typeof (model as { id?: unknown }).id === "string",
			),
		"Pi's models.json schema requires model objects, not string ids",
	);
	assert.ok(slot.models.some((model: { id: string }) => model.id === "k3"));
	assert.equal(modelsJson.providers?.["kimi-coding-account-3"], undefined);
	assert.equal(existsSync(SETTINGS), false);
});

test("string model ids already in models.json are rewritten as objects", async () => {
	writeFileSync(
		MODELS,
		JSON.stringify({
			providers: {
				"kimi-coding-account-2": {
					api: "anthropic-messages",
					baseUrl: "https://api.kimi.com/coding",
					models: ["k3", "k3-256k"],
				},
			},
		}),
	);
	const t = setup({
		accounts: {
			"kimi-coding-account-2": { type: "api_key", key: "fixture-kimi-slot" },
		},
	});
	await t.fire("session_start");
	const slot = JSON.parse(readFileSync(MODELS, "utf8")).providers[
		"kimi-coding-account-2"
	];
	assert.ok(
		slot.models.every(
			(model: unknown) =>
				!!model &&
				typeof model === "object" &&
				typeof (model as { id?: unknown }).id === "string",
		),
	);
	assert.ok(slot.models.some((model: { id: string }) => model.id === "k3"));
});

test("a failover switch never rewrites settings.json — the user's base config stays in base form", async () => {
	const t = setup({
		accounts: {
			"kimi-coding-account-2": { type: "oauth", access: "k2", refresh: "kr2" },
		},
		current: { provider: "kimi-coding-account-2", id: "k3" },
		settings: { defaultProvider: "cursor", defaultModel: "cursor-grok-4.6" },
	});
	await t.fire("model_select", {
		model: { provider: "kimi-coding-account-2", id: "k3" },
	});
	const settings = JSON.parse(readFileSync(SETTINGS, "utf8"));
	assert.equal(settings.defaultProvider, "cursor");
	assert.equal(settings.defaultModel, "cursor-grok-4.6");
});

test("session_shutdown remembers the live model so the next start can restore it", async () => {
	const t = setup({
		accounts: {
			cursor: { type: "oauth", access: "c", refresh: "cr" },
		},
		current: { provider: "cursor", id: "cursor-grok-4.6" },
	});
	await t.fire("session_shutdown");
	const state = t.readState();
	assert.deepEqual(state.lastUserModel, {
		provider: "cursor",
		id: "cursor-grok-4.6",
	});
	assert.equal(state.lastModelByFamily?.cursor, "cursor-grok-4.6");
});

test("add kimi points at the interactive subscription login, not a manual api key", async () => {
	const t = setup({
		accounts: {
			"kimi-coding": { type: "oauth", access: "k1", refresh: "kr1" },
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
		},
	});
	await t.fire("session_start");
	await t.command("add kimi");
	const notice = t.rec.notifies.at(-1) ?? "";
	assert.match(notice, /kimi-coding-account-2/);
	assert.match(notice, /\/login/);
	assert.doesNotMatch(
		notice,
		/auth\.json/,
		"Kimi has a device-code OAuth flow; telling the user to paste an API key by hand was the bug",
	);
});

test("only-active preference persists without removing models from Pi", async () => {
	const t = setup({
		accounts: TWO_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	await t.command("only-active on");
	const codex = [...t.rec.registrations]
		.reverse()
		.find((r) => r.provider === "openai-codex-account-2");
	assert.ok((codex?.models ?? 0) > 0, "inactive authenticated slots remain available through Pi");
	const anthropic = [...t.rec.registrations]
		.reverse()
		.find((r) => r.provider === "anthropic");
	assert.notEqual(anthropic?.models, 0, "the active provider keeps its models");
	const cfg = JSON.parse(readFileSync(CONFIG, "utf8"));
	assert.equal(cfg.onlyActive, true, "the flag must survive restarts via config");
	assert.ok(t.rec.notifies.at(-1)?.includes("only-active ON"));
});

test("a preference that cannot be saved says so instead of failing silently", async () => {
	const t = setup({
		accounts: TWO_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	rmSync(CONFIG, { force: true });
	mkdirSync(CONFIG);
	try {
		await t.command("only-active on");
		assert.ok(
			t.rec.notifies.some((n) => n.includes("applied for this session only")),
			"an unsaved preference must be reported",
		);
		assert.ok(t.rec.notifies.at(-1)?.includes("only-active ON"), "the setting still applies");
	} finally {
		rmSync(CONFIG, { recursive: true, force: true });
	}
});

test("failover under only-active preserves all registered routes", async () => {
	const t = setup({
		accounts: TWO_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	await t.command("only-active on");
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	const lastSwitch = t.rec.setModels.at(-1) ?? "";
	assert.ok(
		lastSwitch.startsWith("openai-codex-account-2/"),
		`the failover must still reach the hidden account, got ${lastSwitch}`,
	);
	const codex = [...t.rec.registrations]
		.reverse()
		.find((r) => r.provider === "openai-codex-account-2");
	assert.ok(
		(codex?.models ?? 0) > 0,
		"the new active account must be visible in /model again",
	);
	assert.ok(
		![...t.rec.registrations].some(
			(r) => r.provider === "anthropic" && r.models === 0,
		),
		"a provider Pi knows on its own is never emptied to narrow /model",
	);
	assert.ok(
		![...t.rec.registrations].some(
			(r) => r.provider === "openai-codex-account-2" && r.models === 0,
		),
		"independent Pi clients can still resolve every authenticated slot",
	);
});

test("only-active off restores every hidden provider", async () => {
	const t = setup({
		accounts: TWO_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	await t.command("only-active");
	assert.ok(t.rec.notifies.at(-1)?.includes("only-active ON"));
	await t.command("only-active");
	assert.ok(t.rec.notifies.at(-1)?.includes("only-active OFF"));
	const codex = [...t.rec.registrations]
		.reverse()
		.find((r) => r.provider === "openai-codex-account-2");
	assert.ok(
		(codex?.models ?? 0) > 0,
		"the hidden account's models must be restored",
	);
	const cfg = JSON.parse(readFileSync(CONFIG, "utf8"));
	assert.equal(cfg.onlyActive, false);
});

test("only-active re-apply on message_start is a no-op when nothing changed", async () => {
	const t = setup({
		accounts: TWO_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	await t.command("only-active on");
	const before = t.rec.registrations.length;
	await t.fire("message_start", {});
	await t.fire("message_start", {});
	assert.equal(
		t.rec.registrations.length,
		before,
		"a steady registry must not be re-registered on every turn",
	);
});

test("immediate failover never injects a continuation user message", async () => {
	const t = setup({
		accounts: TWO_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { autoDiscover: true },
	});
	await t.fire("session_start");
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.equal(t.rec.continueCalls.length, 1);
	assert.equal(t.rec.sent.length, 0);
});
test("malformed config arrays are sanitized instead of crashing failover", async () => {
	const t = setup({
		accounts: TWO_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: {
			autoDiscover: true,
			fallbacks: ["openai-codex-account-2", 42, null, ""],
			limitErrorPatterns: [null, "usage limit", 0],
			ignoreErrorPatterns: [false, "context window"],
		} as any,
	});
	await t.fire("session_start");
	await finishError(t, "anthropic", "claude-opus-4-8", "usage limit reached");
	assert.equal(t.ctx.model.provider, "openai-codex-account-2");
});

test("corrupt pending target state is ignored safely on resume checks", async () => {
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			pendingContinuationPrompt: "old pending prompt",
			pendingFrom: { provider: "anthropic" },
			pendingReason: "account cooldown expired",
			lastSwitches: [],
		} as any,
	});
	await t.fire("session_start");
	assert.ok(!t.readState().pendingFrom);
});

test("reload re-reads config from disk before handling the next failure", async () => {
	const t = setup({
		accounts: TWO_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { enabled: false, fallbacks: [] },
	});
	await t.fire("session_start");
	writeFileSync(
		CONFIG,
		`${JSON.stringify({ enabled: true, autoDiscover: false, fallbacks: ["openai-codex-account-2"] }, null, "\t")}\n`,
	);
	await t.command("reload");
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.equal(t.ctx.model.provider, "openai-codex-account-2");
});

test("disable blocks automatic failover and enable restores it", async () => {
	const t = setup({
		accounts: TWO_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { autoDiscover: true },
	});
	await t.fire("session_start");
	await t.command("disable");
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.equal(t.ctx.model.provider, "anthropic");

	await t.command("enable");
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit again");
	assert.equal(t.ctx.model.provider, "openai-codex-account-2");
});

test("add cursor guides the user through subscription login, not API-key setup", async () => {
	installCursorProvider();
	try {
		const t = setup({ accounts: ONE_ACCOUNT });
		await t.command("add cursor");
		const notice = t.rec.notifies.at(-1) ?? "";
		assert.match(notice, /authenticate your Cursor subscription in the browser/);
		assert.doesNotMatch(notice, /api[_ -]?key/i);
	} finally {
		uninstallCursorProvider();
	}
});


test(
	"includeCursor default-on never registers a phantom cursor slot nor warns while the Cursor provider is not installed",
	{ concurrency: false },
	async () => {
		uninstallCursorProvider();
		const t = setup({ accounts: ONE_ACCOUNT, config: { includeCursor: true } });

		await t.fire("session_start");
		await wait(120);
		await t.command("status");

		const status = t.rec.notifies.find((message) =>
			message.includes("Registered login slots"),
		);
		assert.ok(status, "status output should be produced");
		assert.doesNotMatch(status, /cursor-account-\d/);
		assert.equal(
			t.rec.notifies.some((message) =>
				message.includes("Cursor subscription support not found"),
			),
			false,
		);
		await t.fire("session_shutdown");
	},
);

test(
	"cloning the Cursor provider is enough: the spare cursor slot appears on the next rediscover",
	{ concurrency: false },
	async () => {
		uninstallCursorProvider();
		const t = setup({ accounts: ONE_ACCOUNT, config: { includeCursor: true } });
		await t.fire("session_start");
		await wait(120);

		installCursorProvider();
		try {
			await t.command("rediscover");
			await wait(120);
			await t.command("status");
			const status = t.rec.notifies
				.filter((message) => message.includes("Registered login slots"))
				.at(-1);
			assert.match(status ?? "", /cursor-account-2/);
		} finally {
			uninstallCursorProvider();
			await t.fire("session_shutdown");
		}
	},
);

test("remove codex drops the highest numbered authed alias slot", async () => {
	const accounts: Account = {
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
		"openai-codex": {
			type: "oauth",
			access: "c1",
			refresh: "cr1",
			accountId: "codex-1",
		},
		"openai-codex-account-2": {
			type: "oauth",
			access: "c2",
			refresh: "cr2",
			accountId: "codex-2",
		},
		"openai-codex-account-3": {
			type: "oauth",
			access: "c3",
			refresh: "cr3",
			accountId: "codex-3",
		},
	};
	const t = setup({ accounts });
	await t.fire("session_start");
	await t.command("remove codex");
	const auth = JSON.parse(readFileSync(AUTH, "utf8"));
	assert.ok(!auth["openai-codex-account-3"]);
	assert.ok(auth["openai-codex-account-2"]);
	assert.ok(auth["openai-codex"]);
	const notice = t.rec.notifies.at(-1) ?? "";
	assert.match(notice, /removed openai-codex-account-3/);
});

test("remove <provider-id> deletes a specific slot from auth.json", async () => {
	const t = setup({ accounts: TWO_ACCOUNTS });
	await t.fire("session_start");
	await t.command("remove openai-codex-account-2");
	const auth = JSON.parse(readFileSync(AUTH, "utf8"));
	assert.ok(!auth["openai-codex-account-2"]);
	assert.ok(auth.anthropic);
});

test("remove anthropic with only the base slot removes that credential", async () => {
	const t = setup({ accounts: ONE_ACCOUNT });
	await t.fire("session_start");
	await t.command("remove anthropic");
	const auth = JSON.parse(readFileSync(AUTH, "utf8"));
	assert.ok(!auth.anthropic);
});

test("credential deletion uses the host lock and preserves a concurrent unrelated update", async () => {
	const initial = {
		"openai-codex-account-2": { type: "oauth", access: "old", refresh: "old-refresh" },
		unrelated: { type: "api_key", key: "keep-me" },
	};
	writeFileSync(AUTH, JSON.stringify(initial));
	const storage = {
		delete: async (provider: string) => {
			const latest = JSON.parse(readFileSync(AUTH, "utf8"));
			latest.concurrentLogin = { type: "oauth", access: "new", refresh: "new-refresh" };
			delete latest[provider];
			writeFileSync(AUTH, JSON.stringify(latest));
		},
	};

	assert.equal(await removeCredentialFromAuthStorage(storage, "openai-codex-account-2"), true);
	const auth = JSON.parse(readFileSync(AUTH, "utf8"));
	assert.equal(auth["openai-codex-account-2"], undefined);
	assert.equal(auth.unrelated.key, "keep-me");
	assert.equal(auth.concurrentLogin.access, "new");
});

test("credential deletion refuses modify-only hosts because undefined means no change in Pi", async () => {
	let modified = "";
	const storage = {
		modify: async (provider: string, fn: (current: unknown) => unknown) => {
			modified = provider;
			assert.equal(await fn({ type: "oauth" }), undefined);
		},
	};
	assert.equal(await removeCredentialFromAuthStorage(storage, "anthropic"), false);
	assert.equal(modified, "");
});

test("real Pi AuthStorage deletes against latest disk state and preserves another storage instance's login", async () => {
	const { AuthStorage } = await import(new URL(
		"../node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js", import.meta.url).href);
	const root = mkdtempSync(join(tmpdir(), "real-auth-delete-"));
	const path = join(root, "auth.json");
	try {
		writeFileSync(path, JSON.stringify({ obsolete: { type: "api_key", key: "fixture-old" } }));
		const first = AuthStorage.create(path);
		const second = AuthStorage.create(path);
		await second.modify("new-login", () => ({ type: "api_key", key: "fixture-new" }));
		assert.equal(await removeCredentialFromAuthStorage(first, "obsolete"), true);
		const result = JSON.parse(readFileSync(path, "utf8"));
		assert.equal(result.obsolete, undefined);
		assert.equal(result["new-login"].key, "fixture-new");
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("removing a shadow-backed slot also removes its parent-only OAuth sidecar", async () => {
	const slot = "openai-codex-account-2";
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			[slot]: { type: "oauth", access: "c", refresh: "cr", accountId: "codex-2" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))[slot]?.type, "api_key");
	assert.ok(JSON.parse(readFileSync(PROXY_OAUTH_SIDECAR, "utf8"))[slot]);

	await t.command(`remove ${slot}`);
	assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))[slot], undefined);
	assert.equal(JSON.parse(readFileSync(PROXY_OAUTH_SIDECAR, "utf8"))[slot], undefined);
	await t.fire("session_shutdown");
});

test("remove without args prints usage", async () => {
	const t = setup({ accounts: ONE_ACCOUNT });
	await t.command("remove");
	const notice = t.rec.notifies.at(-1) ?? "";
	assert.match(notice, /usage:.*remove/i);
});

fakeClockTest("transient overload retries the same account instead of rotating siblings", async () => {
	const accounts: Account = {
		"openai-codex-account-2": {
			type: "oauth",
			access: "b",
			refresh: "br",
			accountId: "codex-2",
		},
		"openai-codex-account-4": {
			type: "oauth",
			access: "d",
			refresh: "dr",
			accountId: "codex-4",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		config: { transientCooldownMs: 500, pendingPollMs: 200 },
	});
	await t.fire("session_start");
	await finishError(
		t,
		"openai-codex-account-2",
		"gpt-5.5",
		"Codex err: Our servers are currently overloaded. Please try again later.",
	);
	assert.equal(
		t.rec.setModels.length,
		0,
		"transient overload must not switch to a sibling account",
	);
	assert.ok(
		t.readState().pendingFrom && t.readState().pendingReason,
		"pending retry must be armed",
	);
	await wait(1300);
	assert.equal(
		t.rec.setModels.length,
		0,
		"retry must stay on the same account",
	);
	assert.equal(
		t.rec.continueCalls.length,
		1,
		"resume must fire after cooldown",
	);
	assert.equal(t.rec.sent.length, 0);
});

fakeClockTest("a successful Pi-native retry cancels the extension's same-route wake", async () => {
	const provider = "kimi-coding";
	const t = setup({
		accounts: {
			[provider]: { type: "oauth", access: "k1", refresh: "kr1" },
		},
		current: { provider, id: "k3" },
		config: { transientCooldownMs: 25, pendingPollMs: 25 },
	});
	await t.fire("session_start");
	await t.fire("agent_start");

	const error = assistantError(provider, "k3", "500 server_error");
	await t.fire("message_end", { message: error });
	assert.equal(t.readState().pendingFrom, "kimi-coding/k3");

	await t.fire("after_provider_response", { status: 200, headers: {} });
	assert.equal(t.readState().pendingFrom, undefined, "success must retire pending recovery");
	await wait(1100);
	assert.equal(t.rec.continueCalls.length, 0, "no stale continuation may follow success");
	assert.equal(t.rec.sent.length, 0, "no synthetic retry prompt may follow success");
});

fakeClockTest("a second consecutive transient error keeps the route and a native success cancels its wake", async () => {
	const t = setup({
		accounts: {
			"kimi-coding": { type: "oauth", access: "k1", refresh: "kr1" },
			"kimi-coding-account-2": { type: "oauth", access: "k2", refresh: "kr2" },
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
		},
		current: { provider: "kimi-coding", id: "k3" },
		config: { providerOrder: ["anthropic", "kimi-coding"] },
	});
	await t.fire("session_start");
	await t.fire("agent_start");

	const first = assistantError("kimi-coding", "k3", "500 server_error");
	await t.fire("message_end", { message: first });
	assert.equal(t.rec.setModels.length, 0, "one same-route retry is allowed");
	assert.equal(t.readState().pendingFrom, "kimi-coding/k3");

	const second = assistantError("kimi-coding", "k3", "500 server_error");
	await t.fire("message_end", { message: second });

	assert.deepEqual(t.rec.setModels, [], "neither a sibling nor another provider may be selected");
	assert.equal(t.readState().pendingFrom, "kimi-coding/k3");
	assert.equal(t.readState().exhaustedUntilByProvider?.["kimi-coding"], undefined);

	await t.fire("after_provider_response", { status: 200, headers: {} });
	assert.equal(t.readState().pendingFrom, undefined);
	await wait(1100);
	assert.equal(t.rec.continueCalls.length, 0);
	assert.equal(t.rec.sent.length, 0);
});

test("temporary failures preserve the selected provider and do not poison quota health", async () => {
	installCursorProvider();
	try {
		for (const error of [
			"Provider finish_reason: error\nCursor Run stalled: no useful output for 5m; stream timed out",
			"503 server overloaded",
		]) {
			const t = setup({
				accounts: {
					cursor: { type: "oauth", access: "c1", refresh: "cr1" },
					anthropic: { type: "oauth", access: "a", refresh: "ar" },
				},
				current: { provider: "cursor", id: "cursor-grok-4.6" },
				config: { includeCursor: true, transientCooldownMs: 25, pendingPollMs: 25 },
				omitContinueAgent: true,
			});
			await t.fire("session_start");
			await finishError(t, "cursor", "cursor-grok-4.6", error);
			assert.deepEqual(t.rec.setModels, [], "temporary failure is not permission to switch");
			assert.equal(t.readState().exhaustedUntilByProvider?.cursor, undefined);
			assert.equal(t.readState().pendingFrom, "cursor/cursor-grok-4.6");
			await wait(1100);
			assert.equal(t.rec.sent.length, 1, "the same route must actually resume");
			await t.fire("before_agent_start", {});
			assert.deepEqual(t.rec.setModels, [], "preflight must not undo same-route recovery");
			await finishError(t, "cursor", "cursor-grok-4.6", error);
			assert.deepEqual(t.rec.setModels, [], "repetition still is not quota evidence");
			assert.equal(t.readState().exhaustedUntilByProvider?.cursor, undefined);
			await t.fire("session_shutdown");
		}
	} finally {
		uninstallCursorProvider();
	}
});

test("a Cursor transport stall retries the exact route even with healthy alternatives", async () => {
	installCursorProvider();
	try {
		const t = setup({
			accounts: {
				cursor: { type: "oauth", access: "c1", refresh: "cr1" },
				"cursor-account-2": { type: "oauth", access: "c2", refresh: "cr2" },
				anthropic: { type: "oauth", access: "a", refresh: "ar" },
			},
			current: { provider: "cursor", id: "cursor-grok-4.6" },
			config: { includeCursor: true, providerOrder: ["cursor", "anthropic"], transientCooldownMs: 1 },
		});
		await t.fire("session_start");
		await t.fire("agent_start");
		const stall = () => assistantError(
			"cursor",
			"cursor-grok-4.6",
			"Provider finish_reason: error\nCursor produced no output for 1m; stream timed out",
		);

		await t.fire("message_end", { message: stall() });
		assert.deepEqual(t.rec.setModels, [], "a dead Run is not a dead account");
		assert.equal(t.readState().pendingFrom, "cursor/cursor-grok-4.6");
		assert.equal(t.readState().exhaustedUntilByProvider?.cursor, undefined);
		assert.equal(
			t.readState().exhaustedUntilByProvider?.["cursor-account-2"],
			undefined,
			"the healthy sibling is neither selected nor cooled",
		);

		await t.fire("after_provider_response", { status: 200, headers: {} });
		assert.equal(t.readState().pendingFrom, undefined);

		await t.fire("message_end", { message: stall() });
		assert.deepEqual(t.rec.setModels, [], "a second stall cannot authorize fallback either");
		assert.equal(t.readState().pendingFrom, "cursor/cursor-grok-4.6");
	} finally {
		uninstallCursorProvider();
	}
});

test("a lone stalled Cursor route keeps retrying, slower, without quota cooldown", async () => {
	installCursorProvider();
	try {
		const t = setup({
			accounts: {
				cursor: { type: "oauth", access: "c1", refresh: "cr1" },
			},
			current: { provider: "cursor", id: "cursor-grok-4.6" },
			config: { includeCursor: true, providerOrder: ["cursor"], transientCooldownMs: 1 },
		});
		await t.fire("session_start");
		await t.fire("agent_start");

		for (let attempt = 1; attempt <= 6; attempt++) {
			await t.fire("message_end", {
				message: assistantError(
					"cursor", "cursor-grok-4.6",
					"Provider finish_reason: error\nCursor Run stalled: no useful output for 5m; stream timed out",
				),
			});
			assert.equal(t.readState().pendingFrom, "cursor/cursor-grok-4.6", `attempt ${attempt} keeps the wake armed`);
		}
		assert.deepEqual(t.rec.setModels, []);
		assert.equal(t.readState().exhaustedUntilByProvider?.cursor, undefined);
		assert.ok(t.rec.notifies.some((message) => /keeps retrying.*NOT changed/.test(message)));
	} finally {
		uninstallCursorProvider();
	}
});

test("a Cursor stall wake resumes Cursor despite alternative same-model capacity", async () => {
	installCursorProvider();
	try {
		const t = setup({
			accounts: {
				cursor: { type: "oauth", access: "c1", refresh: "cr1" },
				"openai-codex-account-2": {
					type: "oauth",
					access: "o2",
					refresh: "or2",
					accountId: "codex-2",
				},
			},
			current: { provider: "cursor", id: "cursor-grok-4.6" },
			config: {
				includeCursor: true,
				providerOrder: ["cursor", "openai-codex"],
				preferredModels: { "openai-codex": ["cursor-grok-4.6"] },
				transientCooldownMs: 1,
				pendingPollMs: 25,
			},
			hostModelsByProvider: {
				"openai-codex-account-2": ["cursor-grok-4.6"],
			},
			seedState: {
				stateVersion: 5,
				exhaustedUntilByProvider: {},
				exhaustedUntilByModel: {},
				lastProbeAtByProvider: {},
				invalidatedByProvider: {},
				lastSwitches: [],
				usageByProvider: {
					cursor: {
						provider: "cursor",
						family: "cursor",
						fetchedAt: Date.now(),
						serviceable: true,
						primary: { usedPercent: 2, resetAt: Date.now() + 60_000 },
					},
				},
			},
			omitContinueAgent: true,
		});
		await t.fire("session_start");
		await t.fire("agent_start");

		await t.fire("message_end", {
			message: assistantError(
				"cursor",
				"cursor-grok-4.6",
				"Provider finish_reason: error\nCursor Run stalled: no upstream frames for 1m; stream timed out",
			),
		});
		assert.deepEqual(t.rec.setModels, []);

		await wait(1100);
		assert.deepEqual(t.rec.setModels, [], "the wake must preserve the selected route");
		assert.equal(t.rec.sent.length, 1, "Cursor must continue the interrupted task");
		assert.match(String(t.rec.sent[0].prompt), /retrying cursor\/cursor-grok-4.6/);
	} finally {
		uninstallCursorProvider();
	}
});

test("Cursor stall evidence survives tool-use progress until the task actually finishes", async () => {
	installCursorProvider();
	try {
		const t = setup({
			accounts: {
				cursor: { type: "oauth", access: "c1", refresh: "cr1" },
				"cursor-account-2": { type: "oauth", access: "c2", refresh: "cr2" },
				anthropic: { type: "oauth", access: "a", refresh: "ar" },
			},
			current: { provider: "cursor", id: "cursor-grok-4.6" },
			config: { includeCursor: true, providerOrder: ["cursor", "anthropic"], transientCooldownMs: 1 },
		});
		await t.fire("session_start");
		await t.fire("agent_start");
		const stall = (provider: string) => assistantError(
			provider,
			"cursor-grok-4.6",
			"Provider finish_reason: error\nCursor Run stalled: no upstream frames for 1m; stream timed out",
		);

		await t.fire("message_end", { message: stall("cursor") });
		assert.deepEqual(t.rec.setModels, []);
		await t.fire("after_provider_response", { status: 200, headers: {} });

		await t.fire("message_end", {
			message: {
				role: "assistant",
				provider: "cursor",
				model: "cursor-grok-4.6",
				stopReason: "toolUse",
				timestamp: messageTimestamp++,
				content: [{ type: "toolCall", id: "cursor-progress", name: "read", arguments: { path: "README.md" } }],
			},
		});

		for (let attempt = 2; attempt <= 4; attempt++) {
			await t.fire("message_end", { message: stall("cursor") });
		}
		assert.deepEqual(t.rec.setModels, []);
		assert.ok(
			t.rec.notifies.some((message) => /4 failed attempts.*keeps retrying/.test(message)),
			"the fourth stall is counted as the fourth even across successful tools, and slows down",
		);
		assert.equal(t.readState().pendingFrom, "cursor/cursor-grok-4.6", "slowing down never drops the wake");
	} finally {
		uninstallCursorProvider();
	}
});

fakeClockTest("repeated transient errors still resume the same route when Pi has no native retry left", async () => {
	const t = setup({
		accounts: {
			"kimi-coding": { type: "oauth", access: "k1", refresh: "kr1" },
			"kimi-coding-account-2": { type: "oauth", access: "k2", refresh: "kr2" },
		},
		current: { provider: "kimi-coding", id: "k3" },
		config: { transientCooldownMs: 25, pendingPollMs: 25 },
		omitContinueAgent: true,
	});
	await t.fire("session_start");
	await t.fire("agent_start");
	await finishError(t, "kimi-coding", "k3", "500 server_error");

	await wait(1100);
	assert.equal(t.rec.sent.length, 1, "the first failure gets its one same-route retry");
	await t.fire("before_agent_start", {});
	await finishError(t, "kimi-coding", "k3", "500 server_error");
	assert.deepEqual(t.rec.setModels, []);
	assert.equal(t.readState().pendingFrom, "kimi-coding/k3");

	await wait(1100);
	assert.equal(t.rec.sent.length, 2, "without native retry, the same-route wake must continue");
	assert.match(String(t.rec.sent[1].prompt), /retrying kimi-coding\/k3/);
});

test("hyphenated Invalid API-key immediately invalidates Alibaba and fails over", async () => {
	const accounts: Account = {
		alibaba: { type: "api_key", key: "bad-key" },
		cursor: { type: "oauth", access: "c-tok", refresh: "c-ref" },
	};
	const t = setup({
		accounts,
		current: { provider: "alibaba", id: "qwen3.7-max" },
		config: {
			fallbacks: ["cursor/composer-2.5", "alibaba"],
			includeCursor: true,
		},
	});
	await t.fire("session_start");
	await finishError(
		t,
		"alibaba",
		"qwen3.7-max",
		"401 Invalid API-key provided. For details, see: https://www.alibabacloud.com/help/en/model-studio/error-code#apikey-error",
	);
	const state = t.readState();
	assert.ok(
		state.invalidatedByProvider?.alibaba,
		"bad Alibaba API-key must invalidate the slot immediately",
	);
	assert.notEqual(
		t.ctx.model.provider,
		"alibaba",
		"must not keep serving requests on invalidated Alibaba",
	);
});

test("pending resume after auth failure does not rotate back to the same provider", async () => {
	const accounts: Account = {
		alibaba: { type: "api_key", key: "bad-key" },
		cursor: { type: "oauth", access: "c-tok", refresh: "c-ref" },
	};
	const t = setup({
		accounts,
		current: { provider: "alibaba", id: "qwen3.7-max" },
		config: {
			fallbacks: ["cursor/composer-2.5", "alibaba"],
			includeCursor: true,
			pendingPollMs: 200,
		},
	});
	await t.fire("session_start");
	await finishError(
		t,
		"alibaba",
		"qwen3.7-max",
		"401 Invalid API-key provided. For details, see: https://www.alibabacloud.com/help/en/model-studio/error-code#apikey-error",
	);
	const switches = t.readState().lastSwitches ?? [];
	const selfSwitch = switches.find(
		(s: { from?: string; to?: string }) => s.from === s.to,
	);
	assert.equal(
		selfSwitch,
		undefined,
		"failover must never record alibaba -> alibaba",
	);
});


function okAssistant(provider: string, model: string) {
	return {
		role: "assistant",
		content: [],
		provider,
		model,
		stopReason: "stop",
		timestamp: messageTimestamp++,
	};
}

test("does not re-resume from a successful assistant turn (the 'Cannot continue from message role: assistant' bug)", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		idle: false,
	});
	await t.fire("before_agent_start", {});
	const err = assistantError("anthropic", "claude-opus-4-8", "429 rate limit");
	await t.fire("message_end", { message: err });
	t.setIdle(true);
	await t.fire("agent_end", { messages: [err] });
	assert.equal(t.rec.continueCalls.length, 1, "the error turn resumes once");

	const ok = okAssistant("openai-codex-account-2", "gpt-5.5");
	await t.fire("agent_end", { messages: [ok] });
	assert.equal(
		t.rec.continueCalls.length,
		1,
		"a successful turn is never resumed",
	);

	await t.fire("agent_end", { messages: [ok] });
	assert.equal(
		t.rec.continueCalls.length,
		1,
		"must never resume from a completed assistant message",
	);
});

fakeClockTest("successful completion cancels a pending same-model retry", async () => {
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { transientCooldownMs: 25, pendingPollMs: 25 },
		omitContinueAgent: true,
	});
	await t.fire("session_start");
	try {
		await finishError(t, "anthropic", "claude-opus-4-8", "500 server error");
		assert.ok(t.readState().pendingFrom, "a retry must be pending before completion");
		const ok = okAssistant("anthropic", "claude-opus-4-8");
		await t.fire("message_end", { message: ok });
		await t.fire("agent_end", { messages: [ok] });
		assert.equal(t.readState().pendingFrom, undefined, "completion must clear the pending retry");
		await wait(1100);
		assert.equal(t.rec.sent.length, 0, "completed work must not receive a synthetic retry prompt");
		assert.equal(t.rec.continueCalls.length, 0);
	} finally {
		await t.fire("session_shutdown");
	}
});

test("successful completion cancels a resume already waiting for the host to go idle", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		idle: false,
	});
	try {
		await t.fire("before_agent_start", {});
		const err = assistantError("anthropic", "claude-opus-4-8", "429 rate limit");
		await t.fire("message_end", { message: err });
		const pending = t.fire("agent_end", { messages: [err] });
		await wait(30);
		await t.fire("agent_end", { messages: [okAssistant(t.ctx.model.provider, t.ctx.model.id)] });
		t.setIdle(true);
		await pending;
		assert.equal(t.rec.continueCalls.length, 0, "an in-flight resume must not restart completed work");
		assert.equal(t.rec.sent.length, 0);
	} finally {
		t.setIdle(true);
		await t.fire("session_shutdown");
	}
});

fakeClockTest("successful completion cancels a retry waiting for its model switch", async () => {
	let release: () => void = () => {};
	const blocked = new Promise<void>((resolve) => { release = resolve; });
	let switchStarted = false;
	let blockSwitch = false;
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { transientCooldownMs: 25, pendingPollMs: 25 },
		omitContinueAgent: true,
		setModelBlocks: async () => {
			if (blockSwitch) {
				switchStarted = true;
				await blocked;
			}
		},
	});
	await t.fire("session_start");
	try {
		await finishError(t, "anthropic", "claude-opus-4-8", "500 server error");
		t.setCurrent("anthropic", "claude-sonnet-4-6");
		blockSwitch = true;
		await wait(1100);
		assert.ok(switchStarted, "the retry must be waiting for its model switch");
		await t.fire("agent_end", { messages: [okAssistant(t.ctx.model.provider, t.ctx.model.id)] });
		release();
		await wait(30);
		assert.equal(t.rec.sent.length, 0, "a completed model switch must not inject a stale retry");
		assert.equal(t.readState().pendingFrom, undefined);
	} finally {
		release();
		await t.fire("session_shutdown");
	}
});

fakeClockTest("successful completion cancels prompt injection after a pending continuation rejects", async () => {
	let release: () => void = () => {};
	const blocked = new Promise<void>((resolve) => { release = resolve; });
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { transientCooldownMs: 25, pendingPollMs: 25 },
		continueBlocks: async () => {
			await blocked;
			throw new Error("Cannot continue from message role: assistant");
		},
	});
	await t.fire("session_start");
	try {
		await finishError(t, "anthropic", "claude-opus-4-8", "500 server error");
		await wait(1100);
		assert.equal(t.rec.continueCalls.length, 1, "the retry must be waiting for continueAgent");
		await t.fire("agent_end", { messages: [okAssistant(t.ctx.model.provider, t.ctx.model.id)] });
		release();
		await wait(30);
		assert.equal(t.rec.sent.length, 0, "a rejected stale continuation must not inject another prompt");
	} finally {
		release();
		await t.fire("session_shutdown");
	}
});

test("successful completion cannot let an old continuation suppress a new task retry", async () => {
	let release: () => void = () => {};
	let started: () => void = () => {};
	const blocked = new Promise<void>((resolve) => { release = resolve; });
	const continuing = new Promise<void>((resolve) => { started = resolve; });
	let first = true;
	const t = setup({
		accounts: {
			...TWO_ACCOUNTS,
			"openai-codex-account-3": { type: "oauth", access: "third-access", refresh: "third-refresh" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		continueBlocks: async () => {
			if (first) {
				first = false;
				started();
				await blocked;
			}
		},
	});
	try {
		await t.fire("before_agent_start", {});
		const err = assistantError("anthropic", "claude-opus-4-8", "429 rate limit");
		await t.fire("message_end", { message: err });
		const pending = t.fire("agent_end", { messages: [err] });
		await continuing;
		await t.fire("agent_end", { messages: [okAssistant(t.ctx.model.provider, t.ctx.model.id)] });
		await t.fire("before_agent_start", {});
		await t.fire("agent_start", {});
		release();
		await pending;
		await finishError(t, t.ctx.model.provider, t.ctx.model.id, "429 rate limit");
		assert.equal(t.rec.continueCalls.length, 2, "the new task must receive its own retry");
	} finally {
		release();
		await t.fire("session_shutdown");
	}
});

for (const outcome of ["resolves", "rejects"] as const) {
	test(`an old continuation that ${outcome} cannot stop a new retry watchdog`, async (context) => {
		let releaseOld: () => void = () => {};
		let releaseNew: () => void = () => {};
		let oldStarted: () => void = () => {};
		let newStarted: () => void = () => {};
		const oldBlocked = new Promise<void>((resolve) => { releaseOld = resolve; });
		const newBlocked = new Promise<void>((resolve) => { releaseNew = resolve; });
		const oldReady = new Promise<void>((resolve) => { oldStarted = resolve; });
		const newReady = new Promise<void>((resolve) => { newStarted = resolve; });
		let first = true;
		const t = setup({
			accounts: {
				...TWO_ACCOUNTS,
				"openai-codex-account-3": { type: "oauth", access: "third-access", refresh: "third-refresh" },
			},
			current: { provider: "anthropic", id: "claude-opus-4-8" },
			config: { stuckWatchdogMs: 1000 },
			continueBlocks: async () => {
				if (first) {
					first = false;
					oldStarted();
					await oldBlocked;
					if (outcome === "rejects") throw new Error("Cannot continue from message role: assistant");
				} else {
					newStarted();
					await newBlocked;
				}
			},
		});
		let oldPending: Promise<unknown> | undefined;
		let newPending: Promise<unknown> | undefined;
		try {
			await t.fire("before_agent_start", {});
			const oldError = assistantError("anthropic", "claude-opus-4-8", "429 rate limit");
			await t.fire("message_end", { message: oldError });
			oldPending = t.fire("agent_end", { messages: [oldError] });
			await oldReady;
			await t.fire("agent_end", { messages: [okAssistant(t.ctx.model.provider, t.ctx.model.id)] });
			await t.fire("before_agent_start", {});
			await t.fire("agent_start", {});
			const newError = assistantError(t.ctx.model.provider, t.ctx.model.id, "429 rate limit");
			await t.fire("message_end", { message: newError });
			context.mock.timers.enable({ apis: ["setTimeout"] });
			newPending = t.fire("agent_end", { messages: [newError] });
			await newReady;
			releaseOld();
			await oldPending;
			assert.equal(t.rec.aborts, 0);
			assert.equal(t.rec.sent.length, 0, "the old continuation must not inject a stale prompt");
			context.mock.timers.tick(1000);
			assert.equal(t.rec.aborts, 1, "the newer stalled retry must retain its watchdog");
		} finally {
			releaseOld();
			releaseNew();
			await Promise.all([oldPending, newPending]);
			await t.fire("session_shutdown");
		}
	});
}

test("an un-continuable resume (e.g. tail aborted by the watchdog) recovers by injecting the continuation prompt — never a red error", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		idle: false,
		continueThrows: "Cannot continue from message role: assistant",
	});
	const err = assistantError("anthropic", "claude-opus-4-8", "429 rate limit");
	await t.fire("message_end", { message: err });
	t.setIdle(true);
	await t.fire("agent_end", { messages: [err] });
	assert.equal(
		t.rec.continueCalls.length,
		1,
		"it tries the seamless resume first",
	);
	assert.ok(
		!t.rec.notifies.some((n) =>
			/could not resume with existing context/i.test(n),
		),
		"the cryptic continue error is never surfaced as a red error",
	);
	assert.equal(
		t.rec.sent.length,
		1,
		"it falls back to injecting the continuation prompt so the work keeps moving by itself",
	);
});

fakeClockTest("a rejected prompt injection remains armed and retries on the selected fallback", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { pendingPollMs: 25 },
		omitContinueAgent: true,
		sendUserMessageRejects: 1,
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.equal(t.ctx.model.provider, "openai-codex-account-2");
	assert.equal(t.rec.sent.length, 1, "the first injection attempt must reach the host");
	assert.ok(t.readState().pendingFrom, "an asynchronous host rejection must re-arm the continuation");
	await wait(1100);
	assert.equal(t.rec.sent.length, 2, "the selected fallback must retry its continuation");
	assert.equal(t.readState().pendingFrom, undefined);
});

test("host build WITHOUT pi.continueAgent still auto-resumes the failover (inject continuation prompt) instead of dead-ending with a red 'Update @earendil-works/pi-coding-agent' error", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		omitContinueAgent: true,
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	assert.deepEqual(t.rec.setModels, ["openai-codex-account-2/gpt-5.5"]);
	assert.equal(
		t.rec.continueCalls.length,
		0,
		"there is no continueAgent on this host build",
	);
	assert.equal(
		t.rec.sent.length,
		1,
		"it injects the continuation prompt so the session keeps moving without a manual reload",
	);
	// external: Pi rejects injected messages during a run unless delivered as followUp.
	assert.equal(
		t.rec.sent[0].options?.deliverAs,
		"followUp",
		"the continuation must queue as a follow-up so it isn't rejected while the turn is still streaming",
	);
	assert.ok(
		!t.rec.notifies.some((n) => /requires pi\.continueAgent/i.test(n)),
		"the old dead-end 'seamless resume requires pi.continueAgent()' error must be gone",
	);
});

test("the injected continuation never points at a [handoff:interrupted-turn] record that does not exist (empty quota-rejected turn, session branch as in OptChat)", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		omitContinueAgent: true,
	});
	const failed = assistantError("anthropic", "claude-opus-4-8", "429 rate_limit_error");
	t.ctx.sessionManager.getBranch = () => [
		{ type: "message", message: failed },
	];
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	assert.equal(t.rec.sent.length, 1);
	const prompt = t.rec.sent[0].prompt;
	assert.ok(
		!/preserved verbatim in this session as a \[handoff:interrupted-turn\] record/.test(prompt),
		`the prompt claims a record the empty turn cannot have: ${prompt}`,
	);
	assert.match(prompt, /no \[handoff:interrupted-turn\] record to read/);
});

test("the injected continuation carries the handoff record inline, so a host that replaces the transcript still delivers it", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		omitContinueAgent: true,
	});
	const failed = {
		...assistantError("anthropic", "claude-opus-4-8", "429 rate_limit_error"),
		content: [
			{ type: "text", text: "Applied migration 0042; seeding is next." },
			{ type: "toolCall", id: "call_seed", name: "bash", arguments: { command: "npm run db:seed" } },
		],
	};
	t.ctx.sessionManager.getBranch = () => [{ type: "message", message: failed }];
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	const prompt = t.rec.sent[0].prompt;
	assert.ok(prompt.includes("[handoff:interrupted-turn] The turn below ran on"), "record is inline");
	assert.ok(prompt.includes("Applied migration 0042; seeding is next."));
	assert.ok(prompt.includes("npm run db:seed") && prompt.includes("result: NONE"));
});

test("an unreadable branch is disclosed without claiming a missing record or lost-free continuation", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		omitContinueAgent: true,
	});
	t.ctx.sessionManager.getBranch = () => { throw new Error("branch unavailable"); };
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	assert.equal(t.rec.sent.length, 1);
	assert.match(t.rec.sent[0].prompt, /could not be inspected/);
	assert.match(t.rec.sent[0].prompt, /verify actual tool outcomes/);
	assert.ok(!t.rec.sent[0].prompt.includes("nothing from that turn was lost"));
});

test("a legacy persisted continuationPrompt that claims the record is replaced by the truthful default", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		omitContinueAgent: true,
		config: {
			continuationPrompt:
				"Provider failover activated: switched to {to} after {from} hit a quota or rate limit. Continue the interrupted task from where it stopped. The interrupted turn itself is preserved verbatim in this session as a [handoff:interrupted-turn] record — read it before acting: it contains the reasoning and output of that turn plus every tool call it issued, marking which ones never returned a result. Anything shown there was already attempted, so verify the current state instead of redoing it, and do not restart the task from the beginning.",
		},
	} as any);
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	assert.ok(!t.rec.sent[0].prompt.includes("preserved verbatim in this session"));
	assert.match(t.rec.sent[0].prompt, /Provider failover activated: switched to /);
});

test("a genuinely maxed monthly Codex account is benched for its REAL reset, so failover advances to a healthy Qwen/Alibaba account instead of ping-ponging between spent Codex slots", async () => {
	const now = Date.now();
	const accounts: Account = {
		"openai-codex-account-2": {
			type: "oauth",
			access: "c2",
			refresh: "r2",
			accountId: "codex-2",
		},
		"openai-codex-account-3": {
			type: "oauth",
			access: "c3",
			refresh: "r3",
			accountId: "codex-3",
		},
		alibaba: { type: "api_key", key: "qwen-key" },
	};
	const monthly = {
		usedPercent: 100,
		resetAt: now + 30 * 24 * 60 * 60 * 1000,
	};
	const t = setup({
		accounts,
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				"openai-codex-account-2": {
					provider: "openai-codex-account-2",
					family: "codex",
					fetchedAt: now,
					primary: monthly,
				},
				"openai-codex-account-3": {
					provider: "openai-codex-account-3",
					family: "codex",
					fetchedAt: now,
					primary: monthly,
				},
			},
			lastSwitches: [],
		},
	});
	await finishError(
		t,
		"openai-codex-account-2",
		"gpt-5.5",
		"usage limit has been reached",
	);
	assert.ok(
		t.rec.setModels.some((m) => m.startsWith("alibaba/")),
		`a fresh 100% sibling is known dead, so failover must go directly to healthy Qwen/Alibaba; got ${JSON.stringify(t.rec.setModels)}`,
	);
	assert.ok(
		!t.rec.setModels.some((m) => m.startsWith("openai-codex-account-3/")),
		"automatic routing must not spend a user turn re-proving a fresh provider verdict",
	);
	assert.equal(
		t.rec.setModels.filter((m) => m.startsWith("openai-codex-account-2/")).length,
		0,
		"must not ping-pong back onto the Codex slot that already refused",
	);
});

test("a spent account known ONLY from a STALE usage snapshot is still tried when it is a same-family sibling", async () => {
	const now = Date.now();
	const accounts: Account = {
		"openai-codex-account-2": {
			type: "oauth",
			access: "c2",
			refresh: "r2",
			accountId: "codex-2",
		},
		"openai-codex-account-3": {
			type: "oauth",
			access: "c3",
			refresh: "r3",
			accountId: "codex-3",
		},
		alibaba: { type: "api_key", key: "qwen-key" },
	};
	const t = setup({
		accounts,
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				"openai-codex-account-3": {
					provider: "openai-codex-account-3",
					family: "codex",
					fetchedAt: now - 60 * 60 * 1000,
					primary: {
						usedPercent: 100,
						resetAt: now + 14 * 24 * 60 * 60 * 1000,
					},
				},
			},
			lastSwitches: [],
		},
	});
	await finishError(
		t,
		"openai-codex-account-2",
		"gpt-5.5",
		"usage limit has been reached",
	);
	assert.ok(
		t.rec.setModels.some((m) => m.startsWith("openai-codex-account-3/")),
		`same-family sibling is tried even on a stale 100% forecast; got ${JSON.stringify(t.rec.setModels)}`,
	);
	assert.ok(
		!t.rec.setModels.some((m) => m.startsWith("alibaba/")),
		"must not jump family while a Codex sibling has not refused",
	);
});

test("a 100% usage forecast still benches a dead account when failing over FROM another family", async () => {
	const now = Date.now();
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex-account-3": {
				type: "oauth",
				access: "c3",
				refresh: "r3",
				accountId: "codex-3",
			},
			alibaba: { type: "api_key", key: "qwen-key" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				"openai-codex-account-3": {
					provider: "openai-codex-account-3",
					family: "codex",
					fetchedAt: now - 60 * 60 * 1000,
					primary: {
						usedPercent: 100,
						resetAt: now + 14 * 24 * 60 * 60 * 1000,
					},
				},
			},
			lastSwitches: [],
		},
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	assert.ok(
		t.rec.setModels.some((m) => m.startsWith("alibaba/")),
		`must fail over to the live Qwen account, got ${JSON.stringify(t.rec.setModels)}`,
	);
	assert.ok(
		!t.rec.setModels.some((m) => m.startsWith("openai-codex-account-3/")),
		"must NOT land on a spent Codex account when leaving a different family",
	);
});

test("startup capability preflight: a host missing pi.continueAgent is flagged ONCE as an expected fallback (info), not a scary error", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		omitContinueAgent: true,
	});
	await t.fire("session_start");
	assert.ok(
		t.rec.notifies.some((n) =>
			/seamless in-place resume .*not available/i.test(n),
		),
		"it states seamless resume is unavailable but failover still switches + auto-continues",
	);
	assert.ok(
		!t.rec.notifies.some((n) =>
			/IMPOSSIBLE|cannot auto-continue|does not expose pi\.setModel/i.test(n),
		),
		"switching and the injection fallback both work, so no error/warning is raised",
	);
});

test("startup capability preflight: a host missing BOTH continueAgent and sendUserMessage warns up front that auto-continue is impossible", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		omitContinueAgent: true,
		omitSendUserMessage: true,
	});
	await t.fire("session_start");
	assert.ok(
		t.rec.notifies.some((n) =>
			/neither pi\.continueAgent.*nor pi\.sendUserMessage|cannot auto-continue/i.test(
				n,
			),
		),
		"the user is warned up front they must re-send the prompt after a switch on this host",
	);
});

test("startup capability preflight: a fully-capable host raises NO capability notice (only the normal 'loaded' line)", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	assert.ok(
		!t.rec.notifies.some((n) =>
			/seamless in-place resume|IMPOSSIBLE|neither pi\.continueAgent|does not expose pi\.setModel/i.test(
				n,
			),
		),
		"nothing is degraded on a normal host, so no capability warning appears",
	);
});

test("session_before_compact: leaves Pi's native compaction alone when the active account is healthy", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		compactionAuth: { ok: true, apiKey: "test-key" },
		compactFn: async () => {
			throw new Error("the extension must not replace native compaction");
		},
	});
	const result = await t.fire("session_before_compact", {
		reason: "threshold",
		preparation: {
			messagesToSummarize: [],
			firstKeptEntryId: "e1",
			tokensBefore: 1000,
		},
		signal: { aborted: false },
	});
	assert.equal(result, undefined, "healthy account → Pi's native compaction");
	assert.equal(
		t.rec.compactionAuthFor.length,
		0,
		"native compaction owns auth and stream setup on a healthy account",
	);
});

test("session_before_compact: a routed provider gets the full watchdog budget, not one third", async () => {
	const asked: string[] = [];
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "c-tok-2",
				refresh: "c-ref-2",
				accountId: "codex-2",
			},
		},
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		seedCooldownsMsFromNow: { "openai-codex-account-2": 60 * 60 * 1000 },
		compactionAuth: { ok: true, apiKey: "test-key" },
		config: { compactionWatchdogMs: 90 },
		compactFn: async (_preparation, model) => {
			asked.push(model.provider);
			await wait(55);
			return COMPACTION_SUMMARY;
		},
	});
	const result = await t.fire("session_before_compact", {
		reason: "threshold",
		preparation: {
			messagesToSummarize: [],
			firstKeptEntryId: "e1",
			tokensBefore: 250000,
		},
		signal: { aborted: false },
	});
	assert.equal(result?.compaction?.summary, COMPACTION_SUMMARY.summary);
	assert.deepEqual(asked, ["anthropic"]);
});

test("session_before_compact: a healthy current account is never sent through the fallback watchdog", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		compactionAuth: { ok: true, apiKey: "test-key" },
		config: { compactionWatchdogMs: 40 },
		compactFn: async () => {
			throw new Error("native compaction must own the healthy path");
		},
	});
	const result = await t.fire("session_before_compact", {
		reason: "manual",
		preparation: {
			messagesToSummarize: [],
			firstKeptEntryId: "e1",
			tokensBefore: 250000,
		},
		signal: { aborted: false },
	});
	assert.equal(result, undefined);
	assert.equal(t.rec.compactionAuthFor.length, 0);
});

test("session_before_compact: routes the summary to a healthy account when the active account is cooling", async () => {
	const t = setup({
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		seedCooldownsMsFromNow: { "openai-codex-account-2": 60 * 60 * 1000 },
		compactionAuth: { ok: false },
	});
	const result = await t.fire("session_before_compact", {
		reason: "overflow",
		preparation: {
			messagesToSummarize: [],
			firstKeptEntryId: "e1",
			tokensBefore: 250000,
		},
		signal: { aborted: false },
	});
	assert.ok(
		t.rec.compactionAuthFor.some((m) => m.startsWith("anthropic/")),
		"compaction is routed to the healthy anthropic account, not the cooling codex one",
	);
	assert.ok(
		!t.rec.compactionAuthFor.some((m) =>
			m.startsWith("openai-codex-account-2/"),
		),
		"the cooling account is never chosen to summarize",
	);
	assert.equal(
		result?.cancel,
		true,
		"auth unavailable → cancel, never Pi default on the spent account",
	);
});

test("session_before_compact: cancels instead of hanging on Pi default when no account is available", async () => {
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedCooldownsMsFromNow: { anthropic: 60 * 60 * 1000 },
	});
	const result = await t.fire("session_before_compact", {
		reason: "overflow",
		preparation: {
			messagesToSummarize: [],
			firstKeptEntryId: "e1",
			tokensBefore: 250000,
		},
		signal: { aborted: false },
	});
	assert.equal(
		result?.cancel,
		true,
		"no live account → cancel (Pi default on the spent account is the hang)",
	);
	assert.equal(
		t.rec.compactionAuthFor.length,
		0,
		"no reroute attempted when nothing is healthy",
	);
});

const COMPACTION_SUMMARY = {
	summary: "the conversation so far",
	firstKeptEntryId: "e1",
	tokensBefore: 250000,
};

function hangingCompact(onAbort: () => void) {
	return (
		_preparation: unknown,
		_model: unknown,
		_apiKey: unknown,
		_headers: unknown,
		_instructions: unknown,
		signal?: AbortSignal,
	) =>
		new Promise((_, reject) => {
			const fail = () => {
				onAbort();
				const err = new Error("aborted");
				err.name = "AbortError";
				reject(err);
			};
			if (signal?.aborted) {
				fail();
				return;
			}
			signal?.addEventListener?.("abort", fail, { once: true });
		});
}

test("session_before_compact: returns the summary from a live account", async () => {
	const t = setup({
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		seedCooldownsMsFromNow: { "openai-codex-account-2": 60 * 60 * 1000 },
		compactionAuth: { ok: true, apiKey: "test-key" },
		compactFn: async () => COMPACTION_SUMMARY,
	});
	const result = await t.fire("session_before_compact", {
		reason: "manual",
		preparation: {
			messagesToSummarize: [],
			firstKeptEntryId: "e1",
			tokensBefore: 250000,
		},
		signal: { aborted: false },
	});
	assert.equal(result?.compaction?.summary, COMPACTION_SUMMARY.summary);
	assert.ok(
		t.rec.compactionAuthFor.some((m) => m.startsWith("anthropic/")),
		"summary is generated on the live anthropic account",
	);
});

test("session_before_compact: a healthy Cursor account still routes the summary off Cursor", async () => {
	installCursorProvider();
	const asked: string[] = [];
	const t = setup({
		accounts: {
			cursor: { type: "oauth", access: "c-tok", refresh: "c-ref" },
			"cursor-account-2": { type: "oauth", access: "c2", refresh: "cr2" },
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "c-tok-2",
				refresh: "c-ref-2",
				accountId: "codex-2",
			},
		},
		current: { provider: "cursor", id: "cursor-grok-4.6" },
		compactionAuth: { ok: true, apiKey: "test-key" },
		config: { includeCursor: true },
		compactFn: async (_preparation, model) => {
			asked.push((model as { provider: string }).provider);
			return COMPACTION_SUMMARY;
		},
	});
	await t.fire("session_start");
	const result = await t.fire("session_before_compact", {
		reason: "threshold",
		preparation: {
			messagesToSummarize: [],
			firstKeptEntryId: "e1",
			tokensBefore: 250000,
		},
		signal: { aborted: false },
	});
	assert.equal(result?.compaction?.summary, COMPACTION_SUMMARY.summary);
	assert.ok(asked.length > 0, "a live non-Cursor account must produce the summary");
	assert.ok(
		!asked.some((provider) => provider === "cursor" || provider.startsWith("cursor-account-")),
		`Cursor must not summarize; asked ${asked.join(", ")}`,
	);
	assert.ok(
		!t.rec.compactionAuthFor.some((model) => model.startsWith("cursor")),
		`must not even ask Cursor for compaction auth; got ${t.rec.compactionAuthFor.join(", ")}`,
	);
	uninstallCursorProvider();
});

test("session_before_compact: Cursor-only session cancels instead of summarizing on Cursor", async () => {
	installCursorProvider();
	const t = setup({
		accounts: {
			cursor: { type: "oauth", access: "c-tok", refresh: "c-ref" },
		},
		current: { provider: "cursor", id: "cursor-grok-4.6" },
		compactionAuth: { ok: true, apiKey: "test-key" },
		config: { includeCursor: true },
		compactFn: async () => {
			throw new Error("must not compact on Cursor");
		},
	});
	await t.fire("session_start");
	const result = await t.fire("session_before_compact", {
		reason: "threshold",
		preparation: {
			messagesToSummarize: [],
			firstKeptEntryId: "e1",
			tokensBefore: 250000,
		},
		signal: { aborted: false },
	});
	assert.equal(
		result?.cancel,
		true,
		"no non-Cursor account → cancel; Pi native on Cursor is the hang",
	);
	assert.equal(
		t.rec.compactionAuthFor.length,
		0,
		"Cursor must not be asked to summarize",
	);
	uninstallCursorProvider();
});

test("session_before_compact: a timed-out live summary is aborted and cancelled — never handed to the spent account", async () => {
	let aborted = false;
	const t = setup({
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		seedCooldownsMsFromNow: { "openai-codex-account-2": 60 * 60 * 1000 },
		compactionAuth: { ok: true, apiKey: "test-key" },
		config: { compactionWatchdogMs: 40 },
		compactFn: hangingCompact(() => {
			aborted = true;
		}),
	});
	const result = await t.fire("session_before_compact", {
		reason: "manual",
		preparation: {
			messagesToSummarize: [],
			firstKeptEntryId: "e1",
			tokensBefore: 250000,
		},
		signal: { aborted: false },
	});
	assert.equal(
		result?.cancel,
		true,
		"timeout cancels instead of falling through to the spent Codex account",
	);
	assert.equal(
		result?.compaction,
		undefined,
		"no fake summary is returned after a timeout",
	);
	assert.equal(aborted, true, "the timed-out compact() call is aborted, not leaked");
	assert.ok(
		t.rec.notifies.some((n) => /cancelled instead of hanging/i.test(n)),
		"the user is told the spinner will stop, not that Pi default will take over",
	);
});

test("session_before_compact: Escape cancels immediately instead of starting Pi default on the spent account", async () => {
	const signal = new AbortController();
	signal.abort();
	const t = setup({
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		seedCooldownsMsFromNow: { "openai-codex-account-2": 60 * 60 * 1000 },
		compactionAuth: { ok: true, apiKey: "test-key" },
		compactFn: async () => {
			throw new Error("compact must not run after abort");
		},
	});
	const result = await t.fire("session_before_compact", {
		reason: "manual",
		preparation: {
			messagesToSummarize: [],
			firstKeptEntryId: "e1",
			tokensBefore: 250000,
		},
		signal: signal.signal,
	});
	assert.equal(result?.cancel, true);
	assert.equal(
		t.rec.compactionAuthFor.length,
		0,
		"an already-aborted compact never resolves auth or starts a summary",
	);
});

test("session_before_compact: a timeout on the first live account tries the next one", async () => {
	const tried: string[] = [];
	let abortedFirst = false;
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
			"anthropic-account-2": {
				type: "oauth",
				access: "a-tok-2",
				refresh: "a-ref-2",
			},
			"openai-codex-account-2": {
				type: "oauth",
				access: "c-tok-2",
				refresh: "c-ref-2",
				accountId: "codex-2",
			},
		},
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		seedCooldownsMsFromNow: { "openai-codex-account-2": 60 * 60 * 1000 },
		compactionAuth: { ok: true, apiKey: "test-key" },
		config: { compactionWatchdogMs: 40 },
		compactFn: (preparation, model, apiKey, headers, instructions, signal) => {
			tried.push(model.provider);
			if (model.provider === "anthropic") {
				return hangingCompact(() => {
					abortedFirst = true;
				})(
					preparation,
					model,
					apiKey,
					headers,
					instructions,
					signal,
				);
			}
			return Promise.resolve(COMPACTION_SUMMARY);
		},
	});
	const result = await t.fire("session_before_compact", {
		reason: "overflow",
		preparation: {
			messagesToSummarize: [],
			firstKeptEntryId: "e1",
			tokensBefore: 250000,
		},
		signal: { aborted: false },
	});
	assert.ok(tried.includes("anthropic"), "the first live account is tried");
	assert.equal(abortedFirst, true, "the timed-out first attempt is aborted");
	assert.ok(
		tried.includes("anthropic-account-2"),
		`the next live account is tried after the timeout; got: ${tried.join(", ")}`,
	);
	assert.equal(result?.compaction?.summary, COMPACTION_SUMMARY.summary);
});

test("the wait-for-idle before a resume is bounded — never an infinite busy-loop", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		idle: false,
		config: { resumeIdleTimeoutMs: 50 },
	});
	const err = assistantError("anthropic", "claude-opus-4-8", "429 rate limit");
	await t.fire("message_end", { message: err });
	await t.fire("agent_end", { messages: [err] });
	assert.equal(
		t.rec.continueCalls.length,
		0,
		"must not call continueAgent while the prior turn never goes idle",
	);
	assert.ok(
		t.rec.notifies.some((n) => /did not go idle/i.test(n)),
		"the bounded wait surfaces a clear, recoverable notice",
	);
});

test("a 'still busy' auto-retry resumes the SAME model — it never downgrades gpt-5.5 to gpt-5.4 on the same account", async () => {
	const t = setup({
		accounts: TWO_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		idle: false,
		config: {
			resumeIdleTimeoutMs: 40,
			pendingPollMs: 40,
			cooldownMs: 40,
			autoContinue: true,
		},
	});
	const err = assistantError("anthropic", "claude-opus-4-8", "429 rate limit");
	await t.fire("message_end", { message: err });
	assert.deepEqual(
		t.rec.setModels,
		["openai-codex-account-2/gpt-5.5"],
		"the switch lands on the newest model",
	);
	await t.fire("agent_end", { messages: [err] });
	assert.ok(
		/still busy/i.test(t.readState().pendingReason ?? ""),
		"a busy auto-retry must be armed (not a model failure)",
	);
	t.setIdle(true);
	await wait(250);
	assert.ok(
		!t.rec.setModels.some((m) => m.endsWith("/gpt-5.4")),
		`busy-retry must NEVER downgrade to gpt-5.4; got: ${t.rec.setModels.join(", ")}`,
	);
	assert.ok(
		t.rec.continueCalls.length >= 1,
		"the work resumes on the same model",
	);
	assert.equal(
		t.ctx.model.id,
		"gpt-5.5",
		"the resumed model is still the latest, gpt-5.5",
	);
	await t.fire("session_shutdown");
});

test("a silent resumed turn is AUTO-cancelled and auto-resume armed — no manual prompt needed (active watchdog)", async () => {
	let release: () => void = () => {};
	const blocked = new Promise<void>((res) => {
		release = res;
	});
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		idle: false,
		config: { stuckWatchdogMs: 40 },
		continueBlocks: () => blocked,
	});
	const err = assistantError("anthropic", "claude-opus-4-8", "429 rate limit");
	await t.fire("message_end", { message: err });
	t.setIdle(true);
	const pending = t.fire("agent_end", { messages: [err] });
	await wait(120);
	assert.ok(
		t.rec.aborts >= 1,
		"the watchdog ACTIVELY cancels the wedged turn — it does not just warn and wait",
	);
	assert.ok(
		t.rec.notifies.some((n) => /resume automatically|auto-cancel/i.test(n)),
		"the user is told it will continue by itself",
	);
	release();
	await pending;
	await t.fire("agent_end", {
		messages: [{ role: "assistant", stopReason: "aborted" }],
	});
	const state = t.readState();
	assert.ok(
		state.pendingFrom || state.pendingReason,
		"auto-resume is armed to continue the work when an account frees up",
	);
	await t.fire("session_shutdown");
});

test("a watchdog abort the host never reports does not turn a later user Esc into a recovery", async () => {
	let release: () => void = () => {};
	const blocked = new Promise<void>((res) => {
		release = res;
	});
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		idle: false,
		config: { stuckWatchdogMs: 40 },
		continueBlocks: () => blocked,
	});
	const err = assistantError("anthropic", "claude-opus-4-8", "429 rate limit");
	await t.fire("message_end", { message: err });
	t.setIdle(true);
	const pending = t.fire("agent_end", { messages: [err] });
	await wait(120);
	assert.ok(t.rec.aborts >= 1, "the watchdog cancelled the wedged turn");
	await wait(200);
	assert.ok(
		readDebugLog().some((entry) => entry.kind === "resume_abort_unanswered"),
		"an abort the host never reported is written off instead of staying armed",
	);
	release();
	await pending;
	await t.input("keep going");
	await t.fire("agent_end", {
		messages: [{ role: "assistant", stopReason: "aborted" }],
	});
	const state = t.readState();
	assert.ok(
		!state.pendingFrom && !state.pendingReason,
		"a user Esc after an unanswered watchdog abort is a stop, not an auto-resume",
	);
	await t.fire("session_shutdown");
});

for (const outcome of ["new prompt", "completed turn", "settled attempt past the grace period"] as const) {
	test(`a watchdog awaiting an abort report cannot rearm recovery after a ${outcome}`, async (testCtx) => {
		let release!: () => void;
		let markStarted!: () => void;
		const blocked = new Promise<void>((resolve) => { release = resolve; });
		const started = new Promise<void>((resolve) => { markStarted = resolve; });
		const t = setup({
			current: { provider: "anthropic", id: "claude-opus-4-8" },
			idle: false,
			config: { stuckWatchdogMs: 40 },
			continueBlocks: () => {
				markStarted();
				return blocked;
			},
		});
		testCtx.mock.timers.enable({ apis: ["setTimeout"] });
		const err = assistantError("anthropic", "claude-opus-4-8", "429 rate limit");
		await t.fire("message_end", { message: err });
		t.setIdle(true);
		const pending = t.fire("agent_end", { messages: [err] });
		try {
			await started;
			testCtx.mock.timers.tick(40);
			assert.equal(t.rec.aborts, 1, "the watchdog requested an abort");
			if (outcome === "completed turn") {
				await t.fire("agent_end", { messages: [okAssistant(t.ctx.model.provider, t.ctx.model.id)] });
			} else {
				if (outcome === "new prompt") {
					await t.input("new task");
				} else {
					release();
					await pending;
					testCtx.mock.timers.tick(160);
				}
				await t.fire("agent_end", { messages: [{ role: "assistant", stopReason: "aborted" }] });
			}
			assert.equal(t.readState().pendingReason, undefined, "no retry is armed for work that ended");
		} finally {
			release();
			await pending;
			await t.fire("session_shutdown");
		}
	});
}

test("the watchdog never aborts a resumed turn while a tool (build/test) is running", async () => {
	let release: () => void = () => {};
	const blocked = new Promise<void>((res) => {
		release = res;
	});
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		idle: false,
		config: { stuckWatchdogMs: 40 },
		continueBlocks: () => blocked,
	});
	const err = assistantError("anthropic", "claude-opus-4-8", "429 rate limit");
	await t.fire("message_end", { message: err });
	t.setIdle(true);
	const pending = t.fire("agent_end", { messages: [err] });
	await t.fire("tool_execution_start", {});
	await wait(120);
	assert.equal(
		t.rec.aborts,
		0,
		"a running build/test command must never be killed as 'stuck'",
	);
	await t.fire("tool_execution_end", {});
	release();
	await pending;
	await t.fire("session_shutdown");
});


test("after repeated resume failures the breaker opens, pauses auto-continue and keeps a wake for later", async () => {
	const accounts: Account = {
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
		"openai-codex-account-2": {
			type: "oauth",
			access: "b",
			refresh: "br",
			accountId: "b",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		continueThrows: "network exploded mid-resume",
	});
	for (let i = 0; i < 3; i++) {
		await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	}
	assert.ok(
		t.rec.notifies.some((n) => /safe mode|auto-continue/i.test(n)),
		"the breaker announces it has dropped to advisory mode",
	);
	const continueCallsAtTrip = t.rec.continueCalls.length;
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.equal(
		t.rec.continueCalls.length,
		continueCallsAtTrip,
		"while the breaker is open, no more auto-resume attempts are made (no worse than manual)",
	);
	assert.ok(
		t.readState().pendingFrom,
		"the breaker only delays recovery: a wake stays armed for when it closes",
	);
});

test("the breaker resets on a genuine new user prompt so auto-continue is restored", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		continueThrows: "network exploded mid-resume",
	});
	for (let i = 0; i < 3; i++) {
		await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	}
	await t.input("ok continue please");
	const status = await t.command("status");
	void status;
	assert.ok(
		t.rec.notifies.some((n) => /Auto-continue breaker: closed/i.test(n)),
		"a fresh user prompt closes the breaker and re-enables auto-continue",
	);
});


function faultyAssistantMessage() {
	return {
		role: "assistant",
		stopReason: "error",
		get errorMessage(): string {
			throw new Error("synthetic internal fault");
		},
	};
}

test("an unexpected internal fault in an event handler is contained, not propagated to the host", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("message_end", { message: faultyAssistantMessage() });
	assert.ok(
		t.rec.notifies.some((n) => /recovered from an internal error/i.test(n)),
		"the fault is reported once and swallowed",
	);
});

test("repeated identical internal faults are reported once, not spammed", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("message_end", { message: faultyAssistantMessage() });
	await t.fire("message_end", { message: faultyAssistantMessage() });
	await t.fire("message_end", { message: faultyAssistantMessage() });
	const recovered = t.rec.notifies.filter((n) =>
		/recovered from an internal error/i.test(n),
	);
	assert.equal(
		recovered.length,
		1,
		"identical faults are deduped within the window (no notification storm)",
	);
});

test("structured API throttling requires explicit valid throttle evidence", () => {
	const error = { code: "rate_limit_exceeded", type: "rate_limit_error", message: "Rate limit exceeded." };
	assert.equal(isTemporaryApiThrottle(`429: ${JSON.stringify(error)}`), true);
	assert.equal(isTemporaryApiThrottle(`429: ${JSON.stringify({ error })}`), true);
	assert.equal(isTemporaryApiThrottle(`401: ${JSON.stringify(error)}`), false);
	for (const text of [
		'429: {"code":"insufficient_quota","type":"rate_limit_error"}',
		'429: {"code":"rate_limit_exceeded","type":"billing_error"}',
		'429: {"code":"rate_limit_exceeded"',
		'429: null', '429: []', '429: Too Many Requests',
	]) assert.equal(isTemporaryApiThrottle(text), false, text);
});

test("structured API throttling does not hide insufficient credits", async () => {
	const t = setup({
		current: { provider: "abliteration", id: "abliterated-model-large-flash" },
		accounts: { ...TWO_ACCOUNTS, abliteration: { type: "api_key", key: "fixture-only" } },
		config: { childProxy: false },
	});
	try {
		await finishError(t, "abliteration", "abliterated-model-large-flash",
			'429: {"error":{"code":"insufficient_quota","type":"rate_limit_error","message":"Insufficient credits"}}');
		assert.ok(t.rec.setModels.length > 0);
		assert.ok(t.readState().exhaustedUntilByProvider?.abliteration > Date.now());
	} finally { await t.fire("session_shutdown"); }
});

test("a quota error on the ACTIVE unmanaged provider (e.g. plain openai API) still fails over to a managed account", async () => {
	const t = setup({
		current: { provider: "openai", id: "gpt-5.5" },
	});
	await finishError(
		t,
		"openai",
		"gpt-5.5",
		"You exceeded your current quota, please check your plan and billing details. insufficient_quota",
	);
	assert.ok(
		t.rec.setModels.length > 0,
		`must rescue the task by switching to a managed account, got: ${t.rec.setModels.join(", ") || "none"}`,
	);
});

test("a bodyless 429 on an active unmanaged provider retries the same route", async () => {
	const t = setup({
		current: { provider: "cerebras", id: "qwen-3.8-27b" },
		config: { transientCooldownMs: 60_000 },
	});
	await finishError(t, "cerebras", "qwen-3.8-27b", "429 status code (no body)");

	assert.deepEqual(t.rec.setModels, [], "a bodyless throttle must not authorize failover");
	const state = t.readState();
	assert.equal(state.pendingFrom, "cerebras/qwen-3.8-27b");
	assert.equal(
		state.exhaustedUntilByProvider?.cerebras,
		undefined,
		"a bodyless rate limit must not poison the whole provider",
	);
	assert.equal(state.exhaustedUntilByModel?.["cerebras/qwen-3.8-27b"], undefined);
	assert.match(t.rec.notifies.join("\n"), /temporary error.*cerebras\/qwen-3\.8-27b/i);
	assert.doesNotMatch(t.rec.notifies.join("\n"), /out of quota/i);
});

for (const retryAfter of [undefined, "120"]) {
	test(`structured API throttling retains the selected route (Retry-After: ${retryAfter ?? "absent"})`, async (context) => {
		const now = Date.now();
		context.mock.method(Date, "now", () => now);
		const provider = "abliteration";
		const id = "abliterated-model-large-flash";
		const t = setup({
			current: { provider, id },
			accounts: { ...TWO_ACCOUNTS, [provider]: { type: "api_key", key: "fixture-only" } },
			config: { transientCooldownMs: 60_000, childProxy: false },
		});
		try {
			if (retryAfter) await t.fire("after_provider_response", { status: 429, headers: { "retry-after": retryAfter } });
			await finishError(t, provider, id,
				'429: {"code":"rate_limit_exceeded","message":"Rate limit exceeded.","type":"rate_limit_error","param":null}');
			const state = t.readState();
			assert.deepEqual(t.rec.setModels, [], "throttling is not evidence of spent credits");
			assert.equal(state.exhaustedUntilByProvider?.[provider], undefined);
			assert.equal(state.exhaustedUntilByModel?.[`${provider}/${id}`], undefined);
			assert.equal(state.pendingFrom, `${provider}/${id}`);
			assert.match(t.rec.notifies.join("\n"), retryAfter ? /same account and model in ~2m/i : /same account and model in ~1m/i);
			assert.match(t.rec.notifies.join("\n"), /temporary error/i);
			assert.doesNotMatch(t.rec.notifies.join("\n"), /out of quota/i);
			await t.input("another request");
			assert.deepEqual(t.rec.setModels, [], "a later preflight must not reroute a throttled API account");
		} finally { await t.fire("session_shutdown"); }
	});
}

test("a bodyless unmanaged 429 honors Retry-After on the same-route retry", async () => {
	const t = setup({
		current: { provider: "cerebras", id: "qwen-3.8-27b" },
		config: { transientCooldownMs: 60_000 },
	});
	await t.fire("after_provider_response", {
		status: 429,
		headers: { "retry-after": "120" },
	});
	await finishError(t, "cerebras", "qwen-3.8-27b", "429 status code (no body)");

	assert.deepEqual(t.rec.setModels, []);
	assert.equal(t.readState().pendingFrom, "cerebras/qwen-3.8-27b");
	assert.match(t.rec.notifies.join("\n"), /same account and model in ~2m/i);
});

test("neverFailoverProviders leaves an unmanaged provider's own retry logic alone", async () => {
	const t = setup({
		current: { provider: "self-retrying", id: "some-model" },
		config: { neverFailoverProviders: ["self-retrying"] },
	});
	await finishError(
		t,
		"self-retrying",
		"some-model",
		"You exceeded your current quota, please check your plan and billing details. insufficient_quota",
	);
	assert.equal(
		t.rec.setModels.length,
		0,
		`must not switch underneath a provider that retries itself, got: ${t.rec.setModels.join(", ")}`,
	);
	const log = readDebugLog();
	assert.ok(
		log.some(
			(entry) =>
				entry.kind === "failover_suppressed" &&
				entry.provider === "self-retrying",
		),
		"the suppression must be visible in the black-box log, not silent",
	);
});

for (const boundary of ["session_start", "input", "before_agent_start"]) {
	for (const health of ["provider cooldown", "model cooldown", "invalidated", "auth unknown"]) {
		test(`neverFailoverProviders preserves an exempt route at ${boundary} with ${health}`, async () => {
			const current = { provider: "cerebras", id: "qwen-3.8-27b" };
			const until = Date.now() + 6 * 60 * 60 * 1000;
			const t = setup({
				current,
				accounts: { ...TWO_ACCOUNTS, ...(health === "auth unknown" ? {} : {
					cerebras: { type: "api_key", key: "fixture-only" },
				}) },
				config: { neverFailoverProviders: ["cerebras"], includeOtherProviders: false, childProxy: false },
				seedState: {
					stateVersion: 5,
					exhaustedUntilByProvider: health === "provider cooldown" ? { cerebras: until } : {},
					exhaustedUntilByModel: health === "model cooldown" ? { "cerebras/qwen-3.8-27b": until } : {},
					invalidatedByProvider: health === "invalidated" ? { cerebras: "fixture refusal" } : {},
				},
			});
			try {
				if (boundary === "input") assert.equal((await t.input("test request"))?.action, "continue");
				else await t.fire(boundary);
				assert.deepEqual(t.ctx.model, current);
				assert.deepEqual(t.rec.setModels, []);
				assert.equal(t.readState().pendingFrom, undefined);
				assert.equal(t.rec.sent.length, 0);
				assert.doesNotMatch(t.rec.notifies.join("\n"), /selected account unavailable|no account is ready/);
			} finally { await t.fire("session_shutdown"); }
		});
	}
}

test("preflight still routes an unavailable non-exempt provider", async () => {
	const t = setup({ current: { provider: "cerebras", id: "qwen-3.8-27b" },
		accounts: { ...TWO_ACCOUNTS, cerebras: { type: "api_key", key: "fixture-only" } },
		config: { neverFailoverProviders: ["openrouter"], childProxy: false },
		seedCooldownsMsFromNow: { cerebras: 6 * 60 * 60 * 1000 } });
	try {
		await t.input("test request");
		assert.notEqual(t.ctx.model.provider, "cerebras");
		assert.ok(t.rec.setModels.length > 0);
	} finally { await t.fire("session_shutdown"); }
});

test("neverFailoverProviders retains documented managed-provider behavior", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { neverFailoverProviders: ["anthropic"], childProxy: false },
		seedCooldownsMsFromNow: { anthropic: 6 * 60 * 60 * 1000 } });
	try {
		await t.input("test request");
		assert.notEqual(t.ctx.model.provider, "anthropic");
	} finally { await t.fire("session_shutdown"); }
});

test("neverFailoverProviders leaves native compaction on the exempt provider despite stale cooldown", async () => {
	const t = setup({ current: { provider: "cerebras", id: "qwen-3.8-27b" },
		config: { neverFailoverProviders: ["cerebras"], childProxy: false },
		seedCooldownsMsFromNow: { cerebras: 6 * 60 * 60 * 1000 },
		compactionAuth: { ok: true, apiKey: "fixture-only" },
		compactFn: async () => { throw new Error("must use native compaction"); } });
	try {
		const result = await t.fire("session_before_compact", { reason: "threshold",
			preparation: { messagesToSummarize: [], firstKeptEntryId: "e1", tokensBefore: 1000 },
			signal: { aborted: false } });
		assert.equal(result, undefined);
		assert.deepEqual(t.rec.compactionAuthFor, []);
	} finally { await t.fire("session_shutdown"); }
});

fakeClockTest("adding neverFailoverProviders while a retry is pending cancels that extension-owned wake", async () => {
	const t = setup({ current: { provider: "cerebras", id: "qwen-3.8-27b" },
		accounts: { ...TWO_ACCOUNTS, cerebras: { type: "api_key", key: "fixture-only" } },
		config: { childProxy: false, transientCooldownMs: 25, pendingPollMs: 25 } });
	try {
		await finishError(t, "cerebras", "qwen-3.8-27b", "429 status code (no body)");
		assert.equal(t.readState().pendingFrom, "cerebras/qwen-3.8-27b");
		const config = JSON.parse(readFileSync(CONFIG, "utf8"));
		writeFileSync(CONFIG, JSON.stringify({ ...config, neverFailoverProviders: ["cerebras"] }));
		await t.command("reload");
		await wait(1300);
		assert.equal(t.readState().pendingFrom, undefined);
		assert.deepEqual(t.rec.setModels, []);
		assert.equal(t.rec.continueCalls.length, 0);
		assert.equal(t.rec.sent.length, 0);
	} finally { await t.fire("session_shutdown"); }
});

test("neverFailoverProviders still permits a manual switch away from an exempt route", async () => {
	const t = setup({ current: { provider: "cerebras", id: "qwen-3.8-27b" },
		config: { neverFailoverProviders: ["cerebras"], childProxy: false } });
	try {
		await t.command("switch openai-codex-account-2");
		assert.equal(t.ctx.model.provider, "openai-codex-account-2");
	} finally { await t.fire("session_shutdown"); }
});

test("neverFailoverProviders does not disable failover for other providers", async () => {
	const t = setup({
		current: { provider: "openai", id: "gpt-5.5" },
		config: { neverFailoverProviders: ["some-other-provider"] },
	});
	await finishError(
		t,
		"openai",
		"gpt-5.5",
		"You exceeded your current quota, please check your plan and billing details. insufficient_quota",
	);
	assert.ok(
		t.rec.setModels.length > 0,
		"an unrelated pin must not suppress a normal rescue",
	);
});

test("a limit error on an unmanaged provider that is NOT the active model is ignored (no hijack)", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await finishError(t, "deepseek", "deepseek-chat", "429 quota exceeded");
	assert.equal(
		t.rec.setModels.length,
		0,
		"an unrelated background provider error must not trigger a switch",
	);
});

test("failover prefers the latest model: a turn stuck on gpt-5.4 is upgraded back to gpt-5.5 on a codex→codex switch", async () => {
	const accounts: Account = {
		"openai-codex-account-2": {
			type: "oauth",
			access: "b",
			refresh: "br",
			accountId: "b",
		},
		"openai-codex-account-3": {
			type: "oauth",
			access: "c",
			refresh: "cr",
			accountId: "c",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "openai-codex-account-2", id: "gpt-5.4" },
	});
	await finishError(
		t,
		"openai-codex-account-2",
		"gpt-5.4",
		"429 rate_limit_error",
	);
	assert.ok(
		t.rec.setModels.some((m) => m.endsWith("/gpt-5.5")),
		`must upgrade to the latest model, got: ${t.rec.setModels.join(", ")}`,
	);
	assert.ok(
		!t.rec.setModels.some((m) => m.endsWith("/gpt-5.4")),
		"must not carry the downgraded gpt-5.4 forward",
	);
});

test("exhausted account fails over to a sibling with the same model before any other family", async () => {
	const t = setup({
		accounts: {
			"kimi-coding": { type: "oauth", access: "k1", refresh: "kr1" },
			"kimi-coding-account-2": { type: "oauth", access: "k2", refresh: "kr2" },
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
		},
		current: { provider: "kimi-coding-account-2", id: "k3" },
		thinkingLevel: "high",
		config: { providerOrder: ["anthropic", "kimi-coding"] },
	});
	await t.fire("session_start");
	await t.fire("agent_start");
	await finishError(
		t,
		"kimi-coding-account-2",
		"k3",
		"429 rate_limit_error",
	);
	assert.equal(
		t.rec.setModels[0],
		"kimi-coding/k3",
		`must take the other Kimi slot at k3, not a random family flagship; got ${t.rec.setModels.join(", ")}`,
	);
	assert.ok(
		!t.rec.setModels.some((m) => m.startsWith("anthropic")),
		`must not jump to Claude while a Kimi sibling can take k3; got ${t.rec.setModels.join(", ")}`,
	);
	assert.equal(
		t.thinkingLevel(),
		"high",
		"the session thinking level must survive the sibling switch",
	);
});

test("a sibling that already refused yields to another family", async () => {
	const t = setup({
		accounts: {
			"kimi-coding": { type: "oauth", access: "k1", refresh: "kr1" },
			"kimi-coding-account-2": { type: "oauth", access: "k2", refresh: "kr2" },
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
		},
		current: { provider: "kimi-coding", id: "k3" },
		config: { providerOrder: ["anthropic", "kimi-coding"] },
	});
	await t.fire("session_start");
	await t.fire("agent_start");
	await finishError(t, "kimi-coding", "k3", "429 rate_limit_error");
	assert.equal(
		t.rec.setModels[0],
		"kimi-coding-account-2/k3",
		`first hop stays in family; got ${t.rec.setModels.join(", ")}`,
	);
	await finishError(
		t,
		"kimi-coding-account-2",
		"k3",
		"429 rate_limit_error",
	);
	assert.ok(
		t.rec.setModels.some((m) => m.startsWith("anthropic/")),
		`after the sibling also refused, another family must take over; got ${t.rec.setModels.join(", ")}`,
	);
	assert.equal(
		t.rec.setModels.filter((m) => m.startsWith("kimi-coding/")).length,
		0,
		`must not ping-pong back to the sibling that just refused; got ${t.rec.setModels.join(", ")}`,
	);
});

test("a fresh provider verdict of 100% skips the dead Codex sibling", async () => {
	const now = Date.now();
	const t = setup({
		accounts: {
			"openai-codex": {
				type: "oauth",
				access: "c1",
				refresh: "cr1",
				accountId: "plus-1",
			},
			"openai-codex-account-2": {
				type: "oauth",
				access: "c2",
				refresh: "cr2",
				accountId: "free-2",
			},
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
		},
		current: { provider: "openai-codex", id: "gpt-5.5" },
		thinkingLevel: "high",
		config: { providerOrder: ["anthropic", "openai-codex"] },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {
				"openai-codex-account-2": now + 10 * 60 * 1000,
			},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				"openai-codex-account-2": {
					provider: "openai-codex-account-2",
					family: "codex",
					fetchedAt: now,
					serviceable: false,
					plan: "free",
					primary: {
						usedPercent: 100,
						resetAt: now + 60 * 60 * 1000,
					},
				},
			},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	await t.fire("agent_start");
	await finishError(
		t,
		"openai-codex",
		"gpt-5.5",
		"You have hit your ChatGPT usage limit (plus plan). Try again in ~1596 min.",
	);
	assert.ok(
		t.rec.setModels.some((m) => m.startsWith("anthropic/claude-opus-")),
		`Opus is the compatible live peer after a frontier Codex slot is known spent; got ${t.rec.setModels.join(", ")}`,
	);
	assert.ok(
		!t.rec.setModels.some((m) => m.startsWith("openai-codex-account-2/")),
		`the explicitly blocked sibling must not be retried automatically; got ${t.rec.setModels.join(", ")}`,
	);
	assert.equal(
		t.thinkingLevel(),
		"high",
		"the session thinking level must survive the cross-provider switch",
	);
	const afterHop = t.rec.setModels.length;
	await t.fire("before_agent_start", {});
	assert.equal(
		t.rec.setModels.length,
		afterHop,
		`the compatible live hop must survive last-moment preflight; it bounced to ${t.rec.setModels.slice(afterHop).join(", ")}`,
	);
});

test("cursor failover keeps grok and thinking level instead of jumping to another family", async () => {
	installCursorProvider();
	const t = setup({
		accounts: {
			cursor: { type: "oauth", access: "c1", refresh: "cr1" },
			"cursor-account-2": { type: "oauth", access: "c2", refresh: "cr2" },
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
		},
		current: { provider: "cursor-account-2", id: "cursor-grok-4.6" },
		thinkingLevel: "high",
		config: { includeCursor: true, providerOrder: ["anthropic", "cursor"] },
	});
	await t.fire("session_start");
	await t.fire("agent_start");
	await finishError(
		t,
		"cursor-account-2",
		"cursor-grok-4.6",
		"429 rate_limit_error",
	);
	assert.equal(
		t.rec.setModels[0],
		"cursor/cursor-grok-4.6",
		`must take the other Cursor slot at grok, not Claude; got ${t.rec.setModels.join(", ")}`,
	);
	assert.equal(t.thinkingLevel(), "high");
	uninstallCursorProvider();
});

test("cursor-grok-4.6-high on one account matches folded grok on a sibling", async () => {
	installCursorProvider();
	const t = setup({
		accounts: {
			cursor: { type: "oauth", access: "c1", refresh: "cr1" },
			"cursor-account-2": { type: "oauth", access: "c2", refresh: "cr2" },
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
		},
		current: { provider: "cursor-account-2", id: "cursor-grok-4.6-high" },
		thinkingLevel: "high",
		config: { includeCursor: true, providerOrder: ["anthropic", "cursor"] },
	});
	await t.fire("session_start");
	await t.fire("agent_start");
	await finishError(
		t,
		"cursor-account-2",
		"cursor-grok-4.6-high",
		"429 rate_limit_error",
	);
	assert.equal(
		t.rec.setModels[0],
		"cursor/cursor-grok-4.6",
		`effort suffix is the thinking level, not a different model; got ${t.rec.setModels.join(", ")}`,
	);
	assert.equal(t.thinkingLevel(), "high");
	uninstallCursorProvider();
});


test("a Codex generation only the HOST knows about (gpt-5.6) wins without a release: no silent fallback to gpt-5.5", async () => {
	const accounts: Account = {
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
		"openai-codex-account-2": {
			type: "oauth",
			access: "c",
			refresh: "cr",
			accountId: "codex-2",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		hostCodexModels: ["gpt-5.6", "gpt-5.5", "gpt-5.4", "gpt-5.4-mini"],
	});

	await t.fire("session_start");
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");

	assert.ok(
		t.rec.setModels.some((m) => m.endsWith("/gpt-5.6")),
		`must select the newest generation the host knows, got: ${t.rec.setModels.join(", ")}`,
	);
	assert.ok(
		!t.rec.setModels.some((m) => m.endsWith("/gpt-5.5")),
		`must not fall back to the older generation, got: ${t.rec.setModels.join(", ")}`,
	);
	await t.fire("session_shutdown");
});

test("ordinary Opus/Sol failover cannot promote itself into Astra or Fable", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex-account-2": { type: "oauth", access: "c", refresh: "cr", accountId: "codex-2" },
		},
		current: { provider: "anthropic", id: "claude-opus-5" },
		hostCodexModels: ["gpt-6-astra", "gpt-5.6-sol", "gpt-5.5"],
		hostModelsByProvider: { anthropic: ["claude-fable-5-1", "claude-opus-5"] },
	});
	await t.fire("session_start");
	await finishError(t, "anthropic", "claude-opus-5", "429 rate_limit_error");
	assert.equal(t.rec.setModels.at(-1), "openai-codex-account-2/gpt-5.6-sol");
	assert.ok(!t.rec.setModels.some((model) => /astra|fable/i.test(model)));
	await t.fire("session_shutdown");
});

function assistantReply(provider: string, model: string) {
	return { ...okAssistant(provider, model), content: [{ type: "text", text: "ok" }], stopReason: "toolUse" };
}

function warmupSetup(config: Record<string, unknown> = { failoverWarmupModels: { anthropic: "claude-haiku-5-5" } }) {
	return claudeAndCodexSetup({
		current: { provider: "openai-codex-account-2", id: "gpt-5.6-sol" },
		hostCodexModels: ["gpt-5.6-sol"],
		anthropicModels: ["claude-opus-5-5", "claude-haiku-5-5"],
		config,
	});
}

test("failover warm-up: the first call after a switch runs on the warm-up model, the next on the flagship", async () => {
	const t = warmupSetup();
	await t.fire("session_start");
	await finishError(t, "openai-codex-account-2", "gpt-5.6-sol", "You have hit your ChatGPT usage limit (team plan).");
	assert.equal(t.rec.setModels.at(-1), "anthropic/claude-haiku-5-5");
	assert.notEqual(t.readState().lastUserModel?.id, "claude-haiku-5-5", "warm-up is not a user preference");
	const before = t.rec.setModels.length;
	await t.fire("message_end", { message: assistantReply("anthropic", "claude-haiku-5-5") });
	assert.deepEqual(t.rec.setModels.slice(before), ["anthropic/claude-opus-5-5"]);
	await t.fire("message_end", { message: assistantReply("anthropic", "claude-opus-5-5") });
	assert.equal(t.rec.setModels.length, before + 1, "upgrade happens once");
	await t.fire("session_shutdown");
});

test("failover warm-up is opt-in and yields to a manual model choice", async () => {
	const off = warmupSetup({});
	await off.fire("session_start");
	await finishError(off, "openai-codex-account-2", "gpt-5.6-sol", "You have hit your ChatGPT usage limit (team plan).");
	assert.equal(off.rec.setModels.at(-1), "anthropic/claude-opus-5-5");
	assert.ok(!off.rec.setModels.some((model) => /haiku/.test(model)));
	await off.fire("session_shutdown");

	const t = warmupSetup();
	await t.fire("session_start");
	await finishError(t, "openai-codex-account-2", "gpt-5.6-sol", "You have hit your ChatGPT usage limit (team plan).");
	assert.equal(t.rec.setModels.at(-1), "anthropic/claude-haiku-5-5");
	await t.setModel("anthropic", "claude-haiku-5-5");
	const before = t.rec.setModels.length;
	await t.fire("message_end", { message: assistantReply("anthropic", "claude-haiku-5-5") });
	assert.equal(t.rec.setModels.length, before, "a manual selection cancels the pending upgrade");
	await t.fire("session_shutdown");
});

test("failover warm-up is skipped when the account has no such model", async () => {
	const t = warmupSetup({ failoverWarmupModels: { anthropic: "claude-haiku-9" } });
	const find = t.ctx.modelRegistry.find;
	t.ctx.modelRegistry.find = (provider: string, id: string) =>
		id === "claude-haiku-9" ? undefined : find(provider, id);
	await t.fire("session_start");
	await finishError(t, "openai-codex-account-2", "gpt-5.6-sol", "You have hit your ChatGPT usage limit (team plan).");
	assert.equal(t.rec.setModels.at(-1), "anthropic/claude-opus-5-5");
	await t.fire("session_shutdown");
});

test("manually selected Astra stays apex: exact sibling first, then native Fable", async () => {
	const t = setup({
		accounts: {
			"openai-codex": { type: "oauth", access: "c1", refresh: "cr1", accountId: "codex-1" },
			"openai-codex-account-2": { type: "oauth", access: "c2", refresh: "cr2", accountId: "codex-2" },
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
		},
		current: { provider: "openai-codex", id: "gpt-6-astra" },
		hostCodexModels: ["gpt-6-astra", "gpt-5.6-sol"],
		hostModelsByProvider: { anthropic: ["claude-fable-5-1", "claude-fable-5", "claude-opus-5"] },
	});
	await t.fire("session_start");
	await t.fire("model_select", { model: { provider: "openai-codex", id: "gpt-6-astra" } });
	await finishError(t, "openai-codex", "gpt-6-astra", "429 rate_limit_error");
	assert.equal(t.rec.setModels.at(-1), "openai-codex-account-2/gpt-6-astra");
	await finishError(t, "openai-codex-account-2", "gpt-6-astra", "429 rate_limit_error");
	assert.equal(t.rec.setModels.at(-1), "anthropic/claude-fable-5-1");
	assert.ok(!t.rec.setModels.some((model) => /(?:sol|opus)/i.test(model)), "apex must not silently downgrade");
	await t.fire("session_shutdown");
});

test("Fable model unavailability tries the same-family apex version before Astra", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex-account-2": { type: "oauth", access: "c", refresh: "cr", accountId: "codex-2" },
		},
		current: { provider: "anthropic", id: "claude-fable-5-1" },
		hostCodexModels: ["gpt-6-astra", "gpt-5.6-sol"],
		hostModelsByProvider: { anthropic: ["claude-fable-5-1", "claude-fable-5", "claude-opus-5"] },
	});
	await t.fire("session_start");
	await finishError(t, "anthropic", "claude-fable-5-1", "model not found");
	assert.equal(t.rec.setModels.at(-1), "anthropic/claude-fable-5");
	await finishError(t, "anthropic", "claude-fable-5", "model not found");
	assert.equal(t.rec.setModels.at(-1), "openai-codex-account-2/gpt-6-astra");
	await t.fire("session_shutdown");
});

test("numbered Anthropic slots inherit native Fable metadata from the host catalog", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a1", refresh: "ar1" },
			"anthropic-account-2": { type: "oauth", access: "a2", refresh: "ar2" },
		},
		current: { provider: "anthropic", id: "claude-fable-5-1" },
		hostModelsByProvider: { anthropic: ["claude-fable-5-1", "claude-fable-5", "claude-opus-5"] },
	});
	await t.fire("session_start");
	const fable = t.ctx.modelRegistry.find("anthropic-account-2", "claude-fable-5-1");
	assert.equal(fable?.api, "anthropic-messages");
	assert.deepEqual(fable?.input, ["text", "image"]);
	assert.equal(fable?.contextWindow, 1_000_000);
	assert.equal(fable?.maxTokens, 128_000);
	assert.deepEqual(fable?.thinkingLevelMap, { off: null, xhigh: "xhigh", max: "max" });
	await t.fire("session_shutdown");
});

test("a published Anthropic slot lists the host's newer Claude models for readers outside this process", async () => {
	rmSync(MODELS, { force: true });
	const t = setup({
		accounts: {
			anthropic: { type: "api_key", key: "fixture-key" },
			"anthropic-account-2": { type: "oauth", access: "sk-ant-oat01-catalog-fixture", refresh: "catalog-refresh" },
		},
		current: { provider: "anthropic-account-2", id: "claude-opus-5-5" },
		hostModelsByProvider: { anthropic: ["claude-opus-5-5", "claude-opus-5"] },
	});
	try {
		await t.fire("session_start");
		const slot = JSON.parse(readFileSync(MODELS, "utf8")).providers["anthropic-account-2"];
		const ids = slot.models.map((model: { id: string }) => model.id);
		assert.equal(ids[0], "claude-opus-5-5", `published ${ids.join(", ")}`);
		assert.ok(ids.includes("claude-opus-5"), "the static fallbacks stay listed");
	} finally {
		await t.fire("session_shutdown");
		rmSync(MODELS, { force: true });
	}
});

test("account failover honors the saved Codex default instead of promoting to Astra", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "api_key", key: "fixture-key" },
			"openai-codex": { type: "oauth", access: "c1", refresh: "cr1" },
			"openai-codex-account-2": { type: "oauth", access: "c2", refresh: "cr2" },
		},
		settings: { defaultProvider: "openai-codex", defaultModel: "gpt-6.1-sol" },
		current: { provider: "openai-codex", id: "gpt-6.1-sol" },
		hostCodexModels: ["gpt-6-astra", "gpt-6.1-sol"],
		hostModelsByProvider: { anthropic: ["claude-fable-5-1"] },
	});
	await t.fire("session_start");
	t.ctx.model = { provider: "anthropic", id: "claude-fable-5-1" };
	await finishError(t, "anthropic", "claude-fable-5-1", "429 rate limit");
	assert.equal(t.rec.setModels.at(-1), "openai-codex/gpt-6.1-sol");
	await finishError(t, "openai-codex", "gpt-6.1-sol", "429 rate limit");
	assert.equal(t.rec.setModels.at(-1), "openai-codex-account-2/gpt-6.1-sol");
	assert.ok(t.rec.setModels.every((model) => !model.includes("astra")));
	await t.fire("session_shutdown");
});

test("an unavailable saved default does not silently fall back to Astra", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "api_key", key: "fixture-key" },
			"openai-codex-account-2": { type: "oauth", access: "c2", refresh: "cr2" },
		},
		settings: { defaultProvider: "openai-codex-account-2", defaultModel: "unavailable-default" },
		current: { provider: "anthropic", id: "claude-fable-5-1" },
		hostCodexModels: ["gpt-6-astra", "gpt-6.1-sol"],
		hostModelsByProvider: { anthropic: ["claude-fable-5-1"] },
	});
	await t.fire("session_start");
	await finishError(t, "anthropic", "claude-fable-5-1", "429 rate limit");
	assert.deepEqual(t.rec.setModels, []);
	assert.ok(t.rec.notifies.some((message) => message.includes("no immediately available fallback")));
	await t.fire("session_shutdown");
});

test("manual account switches honor the saved default rather than the catalog flagship", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "api_key", key: "fixture-key" },
			"anthropic-account-2": { type: "oauth", access: "a2", refresh: "ar2" },
		},
		current: { provider: "anthropic", id: "claude-opus-5-5" },
		settings: { defaultProvider: "anthropic", defaultModel: "claude-opus-5-5" },
		hostModelsByProvider: { anthropic: ["claude-fable-5-1", "claude-opus-5-5"] },
	});
	await t.fire("session_start");
	await t.command("use anthropic-account-2");
	assert.equal(t.rec.setModels.at(-1), "anthropic-account-2/claude-opus-5-5");
	await t.fire("session_shutdown");
});

test("credit balance failure automatically selects the OAuth slot without rediscover or use", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "api_key", key: "k1" },
			"anthropic-account-2": { type: "oauth", access: "a2", refresh: "ar2" },
		},
		current: { provider: "anthropic", id: "claude-opus-5-5" },
		hostModelsByProvider: {
			anthropic: ["claude-fable-5-1", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"],
			"anthropic-account-2": ["claude-opus-5", "claude-sonnet-4-6"],
		},
	});
	await t.fire("session_start");
	await finishError(
		t,
		"anthropic",
		"claude-opus-5-5",
		'400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}',
	);
	assert.deepEqual(t.rec.setModels, ["anthropic-account-2/claude-opus-5-5"]);
	assert.equal(t.ctx.model.provider, "anthropic-account-2");
	assert.ok(t.rec.notifies.some((message) => message.includes("→ anthropic-account-2/claude-opus-5-5")));
	assert.ok(!t.rec.notifies.some((message) => message.includes("no immediately available fallback")));
	await t.fire("agent_end");
	assert.equal(t.rec.continueCalls.length, 1, "accepted switch must resume the interrupted turn");
	await t.fire("session_shutdown");
});

test("native apex sessions do not activate paid OpenAI/OpenRouter fallback without an explicit target", async () => {
	const accounts: Account = {
		"openai-codex": { type: "oauth", access: "c", refresh: "cr", accountId: "codex" },
		openai: { type: "api_key", key: "paid-openai" },
		openrouter: { type: "api_key", key: "paid-router" },
	};
	const hostModelsByProvider = {
		openai: ["gpt-6-astra"],
		openrouter: ["anthropic/claude-fable-5.1"],
	};
	const closed = setup({
		accounts,
		current: { provider: "openai-codex", id: "gpt-6-astra" },
		hostCodexModels: ["gpt-6-astra", "gpt-5.6-sol"],
		hostModelsByProvider,
	});
	await closed.fire("session_start");
	await finishError(closed, "openai-codex", "gpt-6-astra", "429 rate_limit_error");
	assert.deepEqual(closed.rec.setModels, [], "auto-discovery alone is not permission to spend a paid apex route");
	await closed.fire("session_shutdown");

	const optedIn = setup({
		accounts,
		current: { provider: "openai-codex", id: "gpt-6-astra" },
		config: { fallbacks: ["openai/gpt-6-astra"] },
		hostCodexModels: ["gpt-6-astra", "gpt-5.6-sol"],
		hostModelsByProvider,
	});
	await optedIn.fire("session_start");
	await finishError(optedIn, "openai-codex", "gpt-6-astra", "429 rate_limit_error");
	assert.equal(optedIn.rec.setModels.at(-1), "openai/gpt-6-astra");
	await optedIn.fire("session_shutdown");
});

test("an unreleased Codex generation is also selectable on a numbered account alias, not just the base provider", async () => {
	const accounts: Account = {
		"openai-codex-account-2": {
			type: "oauth",
			access: "c",
			refresh: "cr",
			accountId: "codex-2",
		},
		"openai-codex-account-3": {
			type: "oauth",
			access: "d",
			refresh: "dr",
			accountId: "codex-3",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "openai-codex-account-2", id: "gpt-5.6" },
		hostCodexModels: ["gpt-5.6", "gpt-5.5"],
	});

	await t.fire("session_start");
	await finishError(t, "openai-codex-account-2", "gpt-5.6", "429 rate_limit_error");

	assert.equal(t.rec.setModels.at(-1), "openai-codex-account-3/gpt-5.6");
	await t.fire("session_shutdown");
});

test("failover never downgrades across accounts: gpt-5.5 on a healthy account beats gpt-5.4 on a nearer account", async () => {
	const now = Date.now();
	const accounts: Account = {
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
		"openai-codex-account-2": {
			type: "oauth",
			access: "b",
			refresh: "br",
			accountId: "b",
		},
		"openai-codex-account-3": {
			type: "oauth",
			access: "c",
			refresh: "cr",
			accountId: "c",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: {
			autoContinue: false,
			fallbacks: [
				"anthropic",
				"openai-codex-account-2",
				"openai-codex-account-3",
			],
		},
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {
				"openai-codex-account-2/gpt-5.5": now + 30 * 60 * 1000,
			},
			invalidatedByProvider: {},
			lastSwitches: [],
		},
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	assert.equal(
		t.rec.setModels[0],
		"openai-codex-account-3/gpt-5.5",
		`must pick the newest model on a healthy account, not a nearer account's gpt-5.4; got: ${t.rec.setModels.join(", ")}`,
	);
	assert.ok(
		!t.rec.setModels.some((m) => m.endsWith("/gpt-5.4")),
		"must never downgrade to gpt-5.4 while gpt-5.5 is available on any healthy account",
	);
});

test("preferredModels config override pins the newest model per provider without a code change", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { preferredModels: { "openai-codex": ["gpt-5.5", "gpt-5.4"] } },
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	assert.ok(
		t.rec.setModels.some((m) => m.endsWith("/gpt-5.5")),
		`override should select gpt-5.5, got: ${t.rec.setModels.join(", ")}`,
	);
});

test("a persisted same-band pin outranks catalog defaults and survives reload and restart", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" }, config: { preferredModels: { "openai-codex": ["gpt-5.5", "gpt-5.4"] } } });
	await t.command("pin openai-codex-account-2/gpt-5.4");
	await t.command("reload");
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	assert.equal(t.rec.setModels.at(-1), "openai-codex-account-2/gpt-5.4");
	await t.fire("session_shutdown");
	const restarted = setup({ preserveConfig: true, current: { provider: "anthropic", id: "claude-opus-4-8" } });
	await finishError(restarted, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	assert.equal(restarted.rec.setModels.at(-1), "openai-codex-account-2/gpt-5.4");
	await restarted.fire("session_shutdown");
	const unpinned = setup({ preserveConfig: true });
	await unpinned.command("unpin openai-codex");
	await unpinned.fire("session_shutdown");
	const fresh = setup({ preserveConfig: true, current: { provider: "anthropic", id: "claude-opus-4-8" } });
	await finishError(fresh, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	assert.equal(fresh.rec.setModels.at(-1), "openai-codex-account-2/gpt-5.5");
	await fresh.fire("session_shutdown");
});

test("a different model pin cannot displace a healthy exact sibling as a fake upgrade", async () => {
	const accounts = {
		"openai-codex-account-2": { type: "oauth", access: "two", refresh: "two-r", accountId: "two" },
		"openai-codex-account-3": { type: "oauth", access: "three", refresh: "three-r", accountId: "three" },
	};
	const t = setup({ accounts, current: { provider: "openai-codex-account-2", id: "gpt-5.4" },
		config: { preferredModels: { "openai-codex": ["gpt-5.5", "gpt-5.4"] }, pinnedModels: { "openai-codex": "gpt-5.5" } } });
	await finishError(t, "openai-codex-account-2", "gpt-5.4", "429 rate_limit_error");
	assert.equal(t.rec.setModels.at(-1), "openai-codex-account-3/gpt-5.4");
	await t.fire("session_shutdown");
});

test("a selected older pin stays on its exact sibling instead of upgrading to a default", async () => {
	const t = setup({ accounts: {
		"openai-codex-account-2": { type: "oauth", access: "two", refresh: "two-r", accountId: "two" },
		"openai-codex-account-3": { type: "oauth", access: "three", refresh: "three-r", accountId: "three" },
	}, current: { provider: "openai-codex-account-2", id: "gpt-5.4" },
		config: { preferredModels: { "openai-codex": ["gpt-5.5", "gpt-5.4"] }, pinnedModels: { "openai-codex": "gpt-5.4" } } });
	await finishError(t, "openai-codex-account-2", "gpt-5.4", "429 rate_limit_error");
	assert.equal(t.rec.setModels.at(-1), "openai-codex-account-3/gpt-5.4");
	await t.fire("session_shutdown");
});

test("cheap pins cannot demote frontier work but explicit cheap selection keeps that band", async () => {
	const accounts = { anthropic: { type: "oauth", access: "a", refresh: "ar" },
		"openai-codex-account-2": { type: "oauth", access: "two", refresh: "two-r", accountId: "two" },
		"openai-codex-account-3": { type: "oauth", access: "three", refresh: "three-r", accountId: "three" } };
	const config = { pinnedModels: { "openai-codex": "gpt-5.6-luna" }, preferredModels: { "openai-codex": ["gpt-5.6-sol", "gpt-5.6-luna"] } };
	const frontier = setup({ accounts, config, current: { provider: "anthropic", id: "claude-opus-4-8" }, hostCodexModels: ["gpt-5.6-sol", "gpt-5.6-luna"] });
	await finishError(frontier, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	assert.ok(frontier.rec.setModels.at(-1)?.endsWith("/gpt-5.6-sol"));
	assert.ok(!frontier.rec.setModels.some(model => model.endsWith("/gpt-5.6-luna")));
	await frontier.fire("session_shutdown");
	const cheap = setup({ accounts, config, hostCodexModels: ["gpt-5.6-sol", "gpt-5.6-luna"], current: { provider: "openai-codex-account-2", id: "gpt-5.6-luna" } });
	await finishError(cheap, "openai-codex-account-2", "gpt-5.6-luna", "429 rate_limit_error");
	assert.equal(cheap.rec.setModels.at(-1), "openai-codex-account-3/gpt-5.6-luna");
	await cheap.fire("session_shutdown");
});

test("missing and model-cooled pins stay saved without bypassing availability", async () => {
	for (const pin of ["gpt-future-sol", "gpt-5.4"]) {
		const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" }, config: { pinnedModels: { "openai-codex": pin }, preferredModels: { "openai-codex": ["gpt-5.5", "gpt-5.4"] } },
			seedState: { stateVersion: 5, exhaustedUntilByModel: { "openai-codex-account-2/gpt-5.4": Date.now() + 600_000 } } });
		await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
		assert.equal(t.rec.setModels.at(-1), "openai-codex-account-2/gpt-5.5");
		assert.equal(JSON.parse(readFileSync(CONFIG, "utf8")).pinnedModels["openai-codex"], pin);
		await t.fire("session_shutdown");
	}
});

test("a cheap model pin cannot change tier through a provider-only switch", async () => {
	const manual = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" }, hostCodexModels: ["gpt-5.6-sol", "gpt-5.6-luna"],
		config: { pinnedModels: { "openai-codex": "gpt-5.6-luna" }, preferredModels: { "openai-codex": ["gpt-5.6-sol", "gpt-5.6-luna"] } } });
	await manual.command("switch openai-codex-account-2");
	assert.equal(manual.rec.setModels.at(-1), "openai-codex-account-2/gpt-5.6-sol");
	await manual.command("switch openai-codex-account-2/gpt-5.6-luna");
	assert.equal(manual.rec.setModels.at(-1), "openai-codex-account-2/gpt-5.6-luna", "an explicit model selection owns the cheaper tier");
	await manual.fire("session_shutdown");
});

test("a cheap model pin cannot downgrade automatically routed compaction", async () => {
	const compact = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" }, hostCodexModels: ["gpt-5.6-sol", "gpt-5.6-luna"],
		config: { pinnedModels: { "openai-codex": "gpt-5.6-luna" }, preferredModels: { "openai-codex": ["gpt-5.6-sol", "gpt-5.6-luna"] } },
		seedCooldownsMsFromNow: { anthropic: 3600_000 }, compactionAuth: { ok: false } });
	await compact.fire("session_before_compact", { reason: "overflow", preparation: { messagesToSummarize: [], firstKeptEntryId: "e1", tokensBefore: 250000 }, signal: { aborted: false } });
	assert.equal(compact.rec.compactionAuthFor[0], "openai-codex-account-2/gpt-5.6-sol");
	assert.ok(!compact.rec.compactionAuthFor.some(model => model.endsWith("/gpt-5.6-luna")));
	await compact.fire("session_shutdown");
});

test("a missing pin cannot suppress a custom provider's existing catalog on provider-only switch", async () => {
	const t = setup({ accounts: { zai: { type: "api_key", key: "custom-fixture" } }, current: { provider: "anthropic", id: "claude-opus-4-8" },
		hostModelsByProvider: { zai: ["glm-5.2"] }, config: { pinnedModels: { zai: "future-model" } } });
	const find = t.ctx.modelRegistry.find;
	t.ctx.modelRegistry.find = (provider: string, id: string) => provider === "zai" && id !== "glm-5.2" ? undefined : find(provider, id);
	await t.command("switch zai");
	assert.equal(t.rec.setModels.at(-1), "zai/glm-5.2");
	assert.equal(JSON.parse(readFileSync(CONFIG, "utf8")).pinnedModels.zai, "future-model");
	await t.fire("session_shutdown");
});

test("a model pin is not paid-apex fallback consent", async () => {
	const t = setup({ accounts: { anthropic: { type: "oauth", access: "a", refresh: "ar" }, openai: { type: "api_key", key: "paid-fixture" } },
		current: { provider: "anthropic", id: "claude-fable-5-1" },
		hostModelsByProvider: { anthropic: ["claude-fable-5-1"], openai: ["gpt-6-astra"] },
		config: { pinnedModels: { openai: "gpt-6-astra" }, autoContinue: false } });
	await finishError(t, "anthropic", "claude-fable-5-1", "429 rate_limit_error");
	assert.ok(!t.rec.setModels.some(model => model.startsWith("openai/")));
	assert.equal(JSON.parse(readFileSync(CONFIG, "utf8")).pinnedModels.openai, "gpt-6-astra");
	await t.fire("session_shutdown");
});

test("failover messages are stamped with the running version so a stale (un-restarted) Pi window is obvious at a glance", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	assert.ok(
		t.rec.notifies.some((n) => /Provider failover \[v\d+\.\d+\.\d+\]:/.test(n)),
		"the switch message carries [vX.Y.Z]; its ABSENCE in a window means that window runs old code",
	);
});

test("persisted Codex catalog is registered before session_start so scoped models can resolve", () => {
	const provider = "openai-codex-account-2";
	const model = {
		id: "gpt-5.6-sol",
		name: "GPT-5.6 Sol",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 0 },
		contextWindow: 272_000,
		maxTokens: 128_000,
	};
	const t = setup({
		config: { autoDiscoverModels: true },
		seedState: {
			stateVersion: 5,
			codexModelCatalogByProvider: {
				[provider]: { fetchedAt: Date.now(), models: [model] },
			},
		},
	});

	assert.equal(
		t.ctx.modelRegistry.find(provider, model.id)?.name,
		model.name,
		"the cached alias model must exist during extension initialization, before Pi resolves enabledModels",
	);
});

test("an empty persisted Codex catalog keeps the static fallback through session_start", async () => {
	const provider = "openai-codex-account-2";
	const t = setup({
		config: { autoDiscoverModels: true },
		seedState: {
			stateVersion: 5,
			codexModelCatalogByProvider: {
				[provider]: { fetchedAt: Date.now(), models: [] },
			},
		},
	});

	await t.fire("session_start");
	assert.equal(t.ctx.modelRegistry.find(provider, "gpt-5.5")?.name, "GPT-5.5");
	await t.fire("session_shutdown");
});

test("disabled Codex discovery ignores persisted catalogs and keeps host models on aliases", async () => {
	const provider = "openai-codex-account-2";
	const t = setup({
		config: { autoDiscoverModels: false },
		hostCodexModels: ["gpt-5.7-sol"],
		seedState: {
			stateVersion: 5,
			codexModelCatalogByProvider: {
				[provider]: {
					fetchedAt: Date.now(),
					models: [{ id: "gpt-5.6-sol", name: "Cached 5.6 Sol" }],
				},
			},
		},
	});

	await t.fire("session_start");
	assert.equal(t.ctx.modelRegistry.find(provider, "gpt-5.7-sol")?.id, "gpt-5.7-sol");
	assert.equal(t.ctx.modelRegistry.find(provider, "gpt-5.6-sol"), undefined);
	await t.fire("session_shutdown");
});

test("reload disabling Codex discovery replaces cached alias models with host models", async () => {
	const provider = "openai-codex-account-2";
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { autoDiscoverModels: true },
		hostCodexModels: ["gpt-5.7-sol"],
		seedState: {
			stateVersion: 5,
			codexModelCatalogByProvider: {
				[provider]: {
					fetchedAt: Date.now(),
					models: [{ id: "gpt-5.6-sol", name: "Cached 5.6 Sol" }],
				},
			},
		},
	});
	await t.fire("session_start");
	assert.equal(t.ctx.modelRegistry.find(provider, "gpt-5.6-sol")?.name, "Cached 5.6 Sol");

	writeFileSync(CONFIG, JSON.stringify({ autoDiscoverModels: false }));
	await t.command("reload");
	assert.equal(t.ctx.modelRegistry.find(provider, "gpt-5.7-sol")?.id, "gpt-5.7-sol");
	assert.equal(t.ctx.modelRegistry.find(provider, "gpt-5.6-sol"), undefined);
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	assert.equal(t.rec.setModels.at(-1), provider + "/gpt-5.7-sol");
	await t.fire("session_shutdown");
});

test("the public Pi model registry preserves account-specific Codex availability", async () => {
	const accounts = {
		"openai-codex": { type: "oauth", access: "base", refresh: "base-r", accountId: "base" },
		"openai-codex-account-5": { type: "oauth", access: "five", refresh: "five-r", accountId: "five" },
	};
	const model = (id: string) => ({ id, name: id, reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 272000, maxTokens: 128000 });
	const t = setup({
		accounts,
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		config: { autoDiscoverModels: true, onlyActive: true },
		seedState: {
			stateVersion: 5,
			codexModelCatalogByProvider: {
				"openai-codex": { fetchedAt: Date.now(), models: [model("gpt-5.6-sol"), model("gpt-5.6-terra")] },
				"openai-codex-account-5": { fetchedAt: Date.now(), models: [model("gpt-5.6-terra"), model("gpt-5.5")] },
			},
		},
	});
	await t.fire("session_start");
	const snapshot = { models: t.ctx.modelRegistry.getAll() };
	const base = snapshot.models.filter((entry: any) => entry.provider === "openai-codex").map((entry: any) => entry.id);
	const account5 = snapshot.models.filter((entry: any) => entry.provider === "openai-codex-account-5").map((entry: any) => entry.id);
	assert.ok(base.includes("gpt-5.6-sol"));
	assert.deepEqual(account5.sort(), ["gpt-5.5", "gpt-5.6-terra"]);
});

test("Sol rotation stays frontier: next skips a Terra-only account and preserves effort", async () => {
	const accounts = {
		"openai-codex": { type: "oauth", access: "base", refresh: "base-r", accountId: "base" },
		"openai-codex-account-2": { type: "oauth", access: "two", refresh: "two-r", accountId: "two" },
		"openai-codex-account-5": { type: "oauth", access: "five", refresh: "five-r", accountId: "five" },
		anthropic: { type: "oauth", access: "anthropic", refresh: "anthropic-r" },
	};
	const model = (id: string) => ({
		id,
		name: id,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 272000,
		maxTokens: 128000,
	});
	const t = setup({
		accounts,
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		thinkingLevel: "xhigh",
		config: { autoDiscoverModels: true, preferLatestModel: false },
		seedState: {
			stateVersion: 5,
			codexModelCatalogByProvider: {
				"openai-codex": { fetchedAt: Date.now(), models: [model("gpt-5.6-sol")] },
				"openai-codex-account-2": { fetchedAt: Date.now(), models: [model("gpt-5.6-sol")] },
				"openai-codex-account-5": { fetchedAt: Date.now(), models: [model("gpt-5.6-terra")] },
			},
		},
	});
	await t.fire("agent_start");
	await t.command("next");
	assert.equal(t.rec.setModels.at(-1), "openai-codex-account-2/gpt-5.6-sol");
	assert.equal(t.thinkingLevel(), "xhigh");

	await t.command("next");
	assert.match(
		t.rec.setModels.at(-1) ?? "",
		/^anthropic\/claude-opus-/,
		"a Terra-only slot must be skipped; Opus is the cross-provider frontier peer",
	);
	assert.equal(t.thinkingLevel(), "xhigh", "manual rotation must keep the user's effort");
	assert.ok(
		!t.rec.setModels.includes("openai-codex-account-5/gpt-5.6-terra"),
		"Sol must never silently become Terra",
	);
	await t.fire("session_shutdown");
});

test("automatic failover from Sol never lands on a Terra-only account", async () => {
	const accounts = {
		"openai-codex": { type: "oauth", access: "base", refresh: "base-r", accountId: "base" },
		"openai-codex-account-5": { type: "oauth", access: "five", refresh: "five-r", accountId: "five" },
		anthropic: { type: "oauth", access: "anthropic", refresh: "anthropic-r" },
	};
	const model = (id: string) => ({ id, name: id, reasoning: true, input: ["text"] });
	const t = setup({
		accounts,
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		config: { autoDiscoverModels: true, preferLatestModel: false },
		seedState: {
			stateVersion: 5,
			codexModelCatalogByProvider: {
				"openai-codex": { fetchedAt: Date.now(), models: [model("gpt-5.6-sol")] },
				"openai-codex-account-5": { fetchedAt: Date.now(), models: [model("gpt-5.6-terra")] },
			},
		},
	});
	await finishError(t, "openai-codex", "gpt-5.6-sol", "429 usage limit");
	assert.match(t.rec.setModels.at(-1) ?? "", /^anthropic\/claude-opus-/);
	assert.ok(!t.rec.setModels.some((entry) => entry.endsWith("/gpt-5.6-terra")));
	await t.fire("session_shutdown");
});

test(
	"live OpenAI catalog adds an unseen flagship to account aliases and failover selects it at high",
	{ concurrency: false },
	async (testContext) => {
		testContext.mock.method(globalThis, "fetch", async () =>
			new Response(
				JSON.stringify({
					models: [
						{
							slug: "gpt-5.6-luna",
							display_name: "5.6 Luna",
							visibility: "list",
							priority: 30,
							supported_reasoning_levels: [{ effort: "high" }],
						},
						{
							slug: "gpt-5.6-sol",
							display_name: "5.6 Sol",
							visibility: "list",
							priority: 10,
							supported_reasoning_levels: [
								{ effort: "low" },
								{ effort: "medium" },
								{ effort: "high" },
								{ effort: "xhigh" },
							],
						},
						{
							slug: "gpt-5.6-terra",
							display_name: "5.6 Terra",
							visibility: "list",
							priority: 20,
							supported_reasoning_levels: [{ effort: "high" }],
						},
					],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			),
		);
		const t = setup({
			accounts: {
				anthropic: { type: "oauth", access: "anthropic-access", refresh: "anthropic-refresh" },
				"openai-codex-account-2": {
					type: "oauth",
					access: "codex-access",
					refresh: "codex-refresh",
					accountId: "codex-account",
				},
			},
			current: { provider: "anthropic", id: "claude-opus-4-8" },
			config: { autoDiscoverModels: true, reasoningLevel: "high" },
		});

		const registrationsBeforeStart = t.rec.registrations.length;
		await t.fire("session_start");
		const refreshedAliasRoutes = t.rec.registrations
			.slice(registrationsBeforeStart)
			.filter(
				(registration) =>
					registration.provider === "openai-codex-account-2" &&
					typeof registration.baseUrl === "string",
			);
		assert.ok(
			refreshedAliasRoutes.length > 0,
			"session startup must re-register the numbered alias after catalog refresh",
		);
		assert.ok(
			refreshedAliasRoutes.every((registration) =>
				/^http:\/\/127\.0\.0\.1:\d+\/openai-codex-account-2$/.test(
					registration.baseUrl!,
				),
			),
			"every catalog-driven alias registration must preserve the loopback route",
		);

		const alias = t.providerConfigs.get("openai-codex-account-2");
		assert.match(
			String(alias?.baseUrl),
			/^http:\/\/127\.0\.0\.1:\d+\/openai-codex-account-2$/,
			"catalog refresh must preserve the account-specific loopback route",
		);
		assert.doesNotMatch(
			String(alias?.baseUrl),
			/^https:\/\/chatgpt\.com\//,
			"the child-facing placeholder must never be sent directly to ChatGPT",
		);

		const childAuth = JSON.parse(readFileSync(AUTH, "utf8"));
		assert.equal(
			childAuth["openai-codex-account-2"]?.type,
			"api_key",
			"child-facing auth must keep the non-secret placeholder after catalog refresh",
		);
		const parentAuth = JSON.parse(readFileSync(PROXY_OAUTH_SIDECAR, "utf8"));
		assert.equal(
			parentAuth["openai-codex-account-2"]?.type,
			"oauth",
			"the parent-only sidecar must retain the real OAuth credential",
		);

		const published = [readFileSync(AUTH, "utf8"), readFileSync(MODELS, "utf8")].join(
			"\n",
		);
		assert.equal(
			published.includes("codex-access"),
			false,
			"child-facing files must not contain the OAuth access token",
		);
		assert.equal(
			published.includes("codex-refresh"),
			false,
			"child-facing files must not contain the OAuth refresh token",
		);
		await t.fire("agent_start");
		await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");

		assert.ok(
			t.rec.setModels.includes("openai-codex-account-2/gpt-5.6-sol"),
			`new flagship must be selectable without a static extension edit: ${JSON.stringify(t.rec.setModels)}`,
		);
		assert.ok(t.rec.thinkingLevels.includes("high"));
		assert.ok(
			!t.rec.thinkingLevels.includes("xhigh"),
			"xhigh is an extreme opt-in level and must never be selected by default",
		);
		await t.fire("session_shutdown");
	},
);

test(

	"numbered Codex alias never receives a public route before its loopback proxy is ready",
	{ concurrency: false },
	async () => {
		const t = setup({
			accounts: {
				anthropic: { type: "oauth", access: "anthropic-access", refresh: "anthropic-refresh" },
				"openai-codex-account-2": {
					type: "oauth",
					access: "codex-access",
					refresh: "codex-refresh",
					accountId: "codex-account",
				},
			},
			current: { provider: "anthropic", id: "claude-opus-4-8" },
		});

		const unsafeAliasRoutes = t.rec.registrations.filter(
			(registration) =>
				registration.provider === "openai-codex-account-2" &&
				/^https:\/\/chatgpt\.com\//.test(registration.baseUrl ?? ""),
		);
		assert.deepEqual(
			unsafeAliasRoutes,
			[],
			"a placeholder-backed numbered alias must not be registered to the public upstream before the proxy is ready",
		);

		await t.fire("session_start");
		const alias = t.providerConfigs.get("openai-codex-account-2");
		assert.match(
			String(alias?.baseUrl),
			/^http:\/\/127\.0\.0\.1:\d+\/openai-codex-account-2$/,
			"proxy startup must make the numbered alias available through its loopback route",
		);
		await t.fire("session_shutdown");
	},
);


test("a real failover writes a structured switch + assistant_error to the debug log", async () => {
	rmSync(DEBUG_LOG, { force: true });
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	const events = readDebugLog();
	const classified = events.find((e) => e.kind === "assistant_error");
	assert.equal(
		classified?.classified,
		"limit",
		"the error is logged and classified",
	);
	const sw = events.find((e) => e.kind === "switch");
	assert.ok(sw, "the actual account switch is recorded");
	assert.match(
		String(sw?.to),
		/openai-codex-account-2/,
		"the log captures which account it switched to",
	);
});

test("the debug log never contains token-like material (defensive redaction)", async () => {
	rmSync(DEBUG_LOG, { force: true });
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await finishError(
		t,
		"anthropic",
		"claude-opus-4-8",
		"429 rate limit; token=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payloadpayloadpayload.sigsigsig",
	);
	const raw = (() => {
		try {
			return readFileSync(DEBUG_LOG, "utf8");
		} catch {
			return "";
		}
	})();
	assert.ok(raw.length > 0, "something was logged");
	assert.ok(
		!/eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9\.payloadpayloadpayload/.test(raw),
		"the JWT-shaped blob is redacted, never written verbatim",
	);
	assert.ok(raw.includes("«redacted»"), "redaction marker is present");
});

test("/multi-account log shows recent events and reports the file path", async () => {
	rmSync(DEBUG_LOG, { force: true });
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	t.rec.notifies.length = 0;
	await t.command("log 20");
	assert.ok(
		t.rec.notifies.some(
			(n) => /debug log/i.test(n) && /switch|assistant_error/.test(n),
		),
		"the log command surfaces the recorded events to the user",
	);
});

test("/multi-account log off then on toggles recording without crashing", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.command("log off");
	rmSync(DEBUG_LOG, { force: true });
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	assert.equal(
		readDebugLog().length,
		0,
		"with logging off, no events are written",
	);
	await t.command("log on");
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	assert.ok(readDebugLog().length > 0, "with logging on again, events resume");
});

test("/multi-account rejects unknown subcommands before refreshing discovery or printing status", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" } });
	for (const input of ["statu", "help", "bogus now"]) {
		t.rec.notifies.length = 0;
		await t.command(input);
		assert.equal(t.rec.notifies.length, 1, `${input}: exactly one usage notice`);
		assert.match(t.rec.notifies[0], /unknown subcommand/i);
		assert.match(t.rec.notifies[0], /Nothing was changed/);
		assert.doesNotMatch(t.rec.notifies[0], /Rotation \(/, `${input}: status block is not printed`);
	}
});

test("/multi-account rejects surplus arguments before any mutation, and keeps aliases and bare status", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" } });
	for (const input of ["next now", "reset now", "stop now", "clear now", "status extra", "accounts refresh junk", "switch codex extra", "limits refresh junk", "limits junk", "only-active maybe", "only-active on off"]) {
		t.rec.notifies.length = 0;
		const abortsBefore = t.rec.aborts;
		await t.command(input);
		assert.equal(t.rec.notifies.length, 1, `${input}: exactly one notice`);
		assert.match(t.rec.notifies[0], /usage: \/multi-account/, input);
		assert.deepEqual(t.rec.setModels, [], `${input}: no account switch`);
		assert.equal(t.rec.aborts, abortsBefore, `${input}: no abort`);
	}
	const originalFetch = globalThis.fetch;
	let blockedFetches = 0;
	globalThis.fetch = (async () => {
		blockedFetches++;
		throw new Error("network is not allowed in this test");
	}) as typeof fetch;
	try {
		for (const input of ["", "status", "STATUS", "account", "model", "logs", "debug", "focus", "order", "live"]) {
			t.rec.notifies.length = 0;
			await t.command(input);
			assert.ok(t.rec.notifies.length > 0, `${input}: alias or bare form still answers`);
			assert.doesNotMatch(t.rec.notifies.join("\n"), /unknown subcommand/, input);
		}
		assert.equal(blockedFetches, 0, "no alias in this test may fetch");
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("/multi-account log accepts only on, off or a whole number from 1 to 200", async () => {
	rmSync(DEBUG_LOG, { force: true });
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" } });
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	for (const input of ["log banana", "log 0", "log -5", "log 1.5", "log 40abc", "log 201", "log 99999999999999999999", "log 20 30", "log ON"]) {
		t.rec.notifies.length = 0;
		await t.command(input);
		assert.equal(t.rec.notifies.length, 1, `${input}: one notice`);
		assert.match(t.rec.notifies[0], /usage: \/multi-account log \[N\|on\|off\] \(N is a whole number from 1 to 200\)/, input);
	}
	for (const [input, shown] of [["log", 40], ["log 1", 1], ["log 200", 200]] as const) {
		t.rec.notifies.length = 0;
		await t.command(input);
		assert.match(t.rec.notifies.join("\n"), new RegExp(`debug log \\(last ${shown} events\\)`), input);
	}
});

test("/multi-account models states explicitly when no account is in the rotation", async () => {
	const t = setup({ accounts: {} });
	await t.command("models");
	const text = t.rec.notifies.join("\n");
	assert.match(text, /no accounts in rotation/);
	assert.match(text, /\/login/);
	assert.match(text, /Live Codex discovery/);

	const populated = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" } });
	await populated.command("models");
	assert.doesNotMatch(populated.rec.notifies.join("\n"), /no accounts in rotation/);
});


test("api_key provider: repeated same-key 401s eventually invalidate (no infinite loop)", async () => {
	const accounts = {
		ollama: { type: "api_key", key: "dead-key" },
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
	};
	const t = setup({
		accounts,
		current: { provider: "ollama", id: "glm-5.2:cloud" },
		config: {
			autoContinue: false,
			autoDiscover: true,
			fallbacks: ["ollama", "anthropic"],
		},
	});
	t.setCurrent("ollama", "glm-5.2:cloud");
	await t.fire("agent_start");
	await finishError(t, "ollama", "glm-5.2:cloud", "401 Unauthorized");
	assert.ok(
		!t.readState().invalidatedByProvider?.ollama,
		"first 401 must not invalidate an api_key provider",
	);
	t.setCurrent("ollama", "glm-5.2:cloud");
	await t.fire("agent_start");
	await finishError(t, "ollama", "glm-5.2:cloud", "401 Unauthorized");
	assert.ok(
		!t.readState().invalidatedByProvider?.ollama,
		"second 401 must not invalidate yet",
	);
	t.setCurrent("ollama", "glm-5.2:cloud");
	await t.fire("agent_start");
	await finishError(t, "ollama", "glm-5.2:cloud", "401 Unauthorized");
	assert.ok(
		t.readState().invalidatedByProvider?.ollama,
		"after 3 consecutive same-key 401s, an api_key provider must be invalidated to break the loop",
	);
});

test("oauth provider: repeated same-token 401s do NOT invalidate (refresh-fault tolerant)", async () => {
	const accounts = {
		anthropic: { type: "oauth", access: "static-tok", refresh: "static-ref" },
		"openai-codex-account-2": {
			type: "oauth",
			access: "c",
			refresh: "cr",
			accountId: "c2",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: {
			autoContinue: false,
			fallbacks: ["anthropic", "openai-codex-account-2"],
		},
	});
	for (let i = 0; i < 10; i++) {
		t.setCurrent("anthropic", "claude-opus-4-8");
		await t.fire("agent_start");
		await finishError(t, "anthropic", "claude-opus-4-8", "401 Unauthorized");
	}
	assert.ok(
		!t.readState().invalidatedByProvider?.anthropic,
		"same-hash 401s on an OAuth provider must not invalidate (refresh-fault, not revoked)",
	);
});

test("re-login with new credentials clears stale authFailures for transient-cooldown accounts", async () => {
	const accounts = {
		ollama: { type: "api_key", key: "old-key" },
		anthropic: { type: "oauth", access: "a", refresh: "ar" },
	};
	const t = setup({
		accounts,
		current: { provider: "ollama", id: "glm-5.2:cloud" },
		config: {
			autoContinue: false,
			autoDiscover: true,
			fallbacks: ["ollama", "anthropic"],
		},
	});
	for (let i = 0; i < 2; i++) {
		t.setCurrent("ollama", "glm-5.2:cloud");
		await t.fire("agent_start");
		await finishError(t, "ollama", "glm-5.2:cloud", "401 Unauthorized");
	}
	assert.ok(!t.readState().invalidatedByProvider?.ollama);
	writeFileSync(
		AUTH,
		JSON.stringify({
			ollama: { type: "api_key", key: "new-valid-key" },
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
		}),
	);
	await t.fire("session_start", { reason: "startup" });
	t.setCurrent("ollama", "glm-5.2:cloud");
	await t.fire("agent_start");
	await finishError(t, "ollama", "glm-5.2:cloud", "401 Unauthorized");
	assert.ok(
		!t.readState().invalidatedByProvider?.ollama,
		"after re-login, a single 401 must not invalidate — stale same-key counter was cleared",
	);
});


test("the turn that triggered the failover survives into the account that takes over", async () => {
	const t = setup({
		current: { provider: "openai-codex", id: "gpt-5.5" },
		config: { autoDiscover: true, fallbacks: ["ollama"] },
	});
	await t.fire("agent_start");
	const interrupted = {
		role: "assistant",
		provider: "openai-codex",
		model: "gpt-5.5",
		stopReason: "error",
		errorMessage: "Codex error: The usage limit has been reached",
		timestamp: messageTimestamp++,
		content: [
			{ type: "thinking", thinking: "Schema first, then the seed." },
			{ type: "text", text: "Applied migration 0042." },
			{
				type: "toolCall",
				id: "call_seed",
				name: "bash",
				arguments: { command: "npm run db:seed" },
			},
		],
	};
	await t.fire("message_end", { message: interrupted });
	t.setIdle(true);
	await t.fire("agent_end", { messages: [interrupted] });
	assert.ok(t.rec.setModels.length > 0, "the account must actually have switched");

	const result = await t.fire("context", {
		messages: [
			{ role: "user", content: [{ type: "text", text: "migrate + seed" }], timestamp: 1 },
			interrupted,
		],
	});
	assert.ok(result?.messages, "the hook must rewrite the transcript");
	assert.equal(
		result.messages.some((m: any) => m.role === "assistant"),
		false,
		"nothing may be left for pi-ai to drop",
	);
	const handoff = JSON.stringify(result.messages);
	assert.ok(handoff.includes("Schema first, then the seed."), "reasoning survives");
	assert.ok(handoff.includes("Applied migration 0042."), "output survives");
	assert.ok(handoff.includes("npm run db:seed"), "the unfinished tool call survives");
	assert.ok(
		handoff.includes("result: NONE"),
		"the account taking over must be told which call never returned",
	);
});

test("preserveInterruptedContext: false restores the old drop-everything behaviour", async () => {
	const t = setup({
		current: { provider: "openai-codex", id: "gpt-5.5" },
		config: { autoDiscover: true, preserveInterruptedContext: false },
	});
	const result = await t.fire("context", {
		messages: [
			{
				role: "assistant",
				provider: "openai-codex",
				model: "gpt-5.5",
				stopReason: "error",
				content: [{ type: "text", text: "work" }],
				timestamp: messageTimestamp++,
			},
		],
	});
	assert.equal(result, undefined, "opted out: the transcript must pass through untouched");
});


test("pending same-account resume shares its recovery lease with nested provider failures", async () => {
	let markContinueStarted!: () => void;
	let releaseContinue!: () => void;
	const continueStarted = new Promise<void>((resolve) => {
		markContinueStarted = resolve;
	});
	const blockedContinue = new Promise<void>((resolve) => {
		releaseContinue = resolve;
	});
	let t!: ReturnType<typeof setup>;
	t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { transientCooldownMs: 500, pendingPollMs: 200 },
		continueBlocks: async () => {
			t.setIdle(false);
			markContinueStarted();
			await blockedContinue;
			t.setIdle(true);
		},
	});
	try {
		await t.fire("session_start");
		await finishError(
			t,
			"anthropic",
			"claude-opus-4-8",
			"Server error 503: overloaded",
		);
		await Promise.race([
			continueStarted,
			wait(3000).then(() => assert.fail("pending resume did not start")),
		]);
		const pendingResumeRoot = [...t.rec.recoveryEvents]
			.reverse()
			.find((event: any) => event.phase === "started");
		assert.ok(pendingResumeRoot, "the pending resume must own a recovery root");

		await t.fire("message_end", {
			message: assistantError(
				"anthropic",
				"claude-opus-4-8",
				"429 rate limit",
			),
		});
		assert.ok(
			t.rec.setModels.includes("openai-codex-account-2/gpt-5.5"),
			"a nested quota failure during pending resume must reach the next ready account",
		);
		const nestedQuotaEvent = [...t.rec.recoveryEvents]
			.reverse()
			.find((event: any) => event.category === "quota");
		assert.ok(nestedQuotaEvent, "the nested failure must emit quota recovery metadata");
		assert.equal(
			nestedQuotaEvent.incidentId,
			pendingResumeRoot.incidentId,
			"nested recovery must reuse the pending-resume root incident",
		);
	} finally {
		releaseContinue();
		await t.fire("session_shutdown");
	}
});

fakeClockTest("a same-account pending resume auto-continues on a host without pi.continueAgent", async () => {
	const accounts: Account = {
		"openai-codex-account-2": {
			type: "oauth",
			access: "b",
			refresh: "br",
			accountId: "codex-2",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		config: { transientCooldownMs: 500, pendingPollMs: 200 },
		omitContinueAgent: true,
	});
	await t.fire("session_start");
	await finishError(
		t,
		"openai-codex-account-2",
		"gpt-5.5",
		"Codex err: Our servers are currently overloaded. Please try again later.",
	);
	assert.ok(
		t.readState().pendingFrom && t.readState().pendingReason,
		"pending retry must be armed",
	);
	await wait(1300);
	assert.equal(
		t.rec.setModels.length,
		0,
		"a transient overload must still not rotate accounts",
	);
	assert.equal(
		t.rec.sent.length,
		1,
		"without continueAgent the continuation prompt MUST be injected instead of stalling",
	);
	assert.equal(
		t.rec.sent[0].options?.deliverAs,
		"followUp",
		"the injection must queue behind the current turn, never be rejected as 'already processing'",
	);
	assert.match(String(t.rec.sent[0].prompt), /retrying .*no account or model switch occurred/i);
	assert.doesNotMatch(String(t.rec.sent[0].prompt), /switched to .* after .*\/gpt-5\.5/i);
});

fakeClockTest("one Pi window never resumes another window's pending task", async () => {
	const provider = "openai-codex-account-2";
	const t = setup({
		accounts: {
			[provider]: {
				type: "oauth",
				access: "b",
				refresh: "br",
				accountId: "codex-2",
			},
		},
		current: { provider, id: "gpt-5.5" },
		config: { transientCooldownMs: 500, pendingPollMs: 200 },
		omitContinueAgent: true,
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			invalidatedByProvider: {},
			lastProbeAtByProvider: {},
			pendingFrom: "anthropic/claude-opus-5",
			pendingReason: "another window's task",
			pendingSince: Date.now(),
			pendingOwner: "some-other-live-session",
		},
	});
	await t.fire("session_start");
	await finishError(t, provider, "gpt-5.5", "500 server error");
	await wait(1300);

	assert.equal(t.rec.sent.length, 1, "this session's own retry must still run");
	assert.match(String(t.rec.sent[0].prompt), new RegExp(provider));
	assert.doesNotMatch(String(t.rec.sent[0].prompt), /another window|anthropic/);
	assert.equal(
		t.readState().pendingOwner,
		"some-other-live-session",
		"the shared diagnostic marker remains owned by the other window",
	);
	await t.fire("session_shutdown");
});

test("repeated 500s on an automatic same-model retry slow down at the breaker and then resume by themselves", async () => {
	const provider = "openai-codex-account-2";
	const error = "500 server error";
	const t = setup({
		accounts: {
			[provider]: {
				type: "oauth",
				access: "b",
				refresh: "br",
				accountId: "codex-2",
			},
		},
		current: { provider, id: "gpt-5.5" },
		config: { transientCooldownMs: 25, pendingPollMs: 25, breakerCooldownMs: 2_500 },
		omitContinueAgent: true,
	});
	await onFakeClock(async (tick) => {
		await t.fire("session_start");
		await finishError(t, provider, "gpt-5.5", error);

		for (let attempt = 0; attempt < 3; attempt++) {
			await tick(1100);
			assert.equal(t.rec.sent.length, attempt + 1, "one extension retry per recovery attempt");
			await t.fire("before_agent_start", {});
			await finishError(t, provider, "gpt-5.5", error);
		}

		assert.ok(
			t.rec.notifies.some((message) => /safe mode|pausing auto-continue/i.test(message)),
			"three failed retries visibly slow automatic continuation down",
		);
		assert.equal(t.readState().pendingFrom, `${provider}/gpt-5.5`, "the breaker keeps the wake armed");
		assert.deepEqual(t.rec.setModels, [], "a temporary failure never changes the route");
		await tick(1100);
		assert.equal(t.rec.sent.length, 3, "nothing is sent while the breaker is open");
		await tick(2_000);
		assert.equal(t.rec.sent.length, 4, "the retry resumes by itself once the breaker closes");
		await t.fire("session_shutdown");
	});
});

for (const provider of ["openai-codex", "openai-codex-account-2"]) {
	for (const omitContinueAgent of [false, true]) {
		fakeClockTest(`Codex model-access verification resumes ${provider} without user input (${omitContinueAgent ? "follow-up" : "native continue"})`, async () => {
			const model = "gpt-6.1-sol";
			const error = "Codex error: Unable to verify model access right now. Please retry.";
			const t = setup({
				accounts: { [provider]: { type: "oauth", access: "b", refresh: "br", accountId: "codex-2" } },
				current: { provider, id: model },
				config: { transientCooldownMs: 25, pendingPollMs: 25 },
				omitContinueAgent,
			});
			await t.fire("session_start");
			await t.fire("agent_start");
			try {
				await finishError(t, provider, model, error);
				assert.equal(t.readState().pendingFrom, `${provider}/${model}`, "the observed error must arm recovery");
				await wait(1100);
				assert.equal(t.rec.continueCalls.length + t.rec.sent.length, 1, "resume without a new user message");
				if (omitContinueAgent) {
					assert.match(String(t.rec.sent[0].prompt), /do not restart|instead of redoing/i);
				}

				await t.fire("before_agent_start", {});
				await finishError(t, provider, model, error);
				assert.equal(t.readState().pendingFrom, `${provider}/${model}`, "another failure must not leave the task idle");
				assert.deepEqual(t.rec.setModels, [], "access verification is not permission to switch routes");
				assert.equal(t.readState().exhaustedUntilByProvider?.[provider], undefined);
				assert.equal(t.readState().invalidatedByProvider?.[provider], undefined);

				await t.fire("after_provider_response", { status: 200, headers: {} });
				await wait(1100);
				assert.equal(t.rec.continueCalls.length + t.rec.sent.length, 1, "success cancels the duplicate wake");
				assert.equal(t.readState().pendingFrom, undefined);
			} finally {
				await t.fire("session_shutdown");
			}
		});
	}
}

fakeClockTest("Codex model-access recovery stops when the operator cancels", async () => {
	const provider = "openai-codex";
	const model = "gpt-6.1-sol";
	const t = setup({
		accounts: { [provider]: { type: "oauth", access: "b", refresh: "br", accountId: "codex-2" } },
		current: { provider, id: model },
		config: { transientCooldownMs: 25, pendingPollMs: 25 },
		omitContinueAgent: true,
	});
	await t.fire("session_start");
	try {
		await finishError(t, provider, model, "Codex error: Unable to verify model access right now. Please retry.");
		assert.equal(t.readState().pendingFrom, `${provider}/${model}`);
		await t.command("stop");
		await wait(1100);
		assert.equal(t.readState().pendingFrom, undefined);
		assert.equal(t.rec.sent.length, 0, "cancellation must prevent automatic recovery");
		assert.equal(t.rec.continueCalls.length, 0);
	} finally {
		await t.fire("session_shutdown");
	}
});

test("a permanent model-access denial is not a temporary verification failure", async () => {
	const provider = "openai-codex";
	const model = "gpt-6.1-sol";
	const t = setup({
		accounts: { [provider]: { type: "oauth", access: "b", refresh: "br", accountId: "codex-2" } },
		current: { provider, id: model },
	});
	await t.fire("session_start");
	try {
		await finishError(t, provider, model, "Your account does not have access to model gpt-6.1-sol.");
		assert.ok(t.readState().exhaustedUntilByModel?.[`${provider}/${model}`], "a denial must retain model-unavailable handling");
		assert.doesNotMatch(t.readState().pendingReason ?? "", /^temporary provider failure:/);
	} finally {
		await t.fire("session_shutdown");
	}
});

for (const errorText of ["Connection error.", "terminated"]) {
	fakeClockTest(`"${errorText}" is a temporary failure retried on the same route`, async () => {
		const provider = "openai-codex-account-2";
		const t = setup({
			accounts: { [provider]: { type: "oauth", access: "b", refresh: "br", accountId: "codex-2" } },
			current: { provider, id: "gpt-5.5" },
			config: { transientCooldownMs: 25, pendingPollMs: 25 },
			omitContinueAgent: true,
		});
		await t.fire("session_start");
		await t.fire("agent_start");
		await finishError(t, provider, "gpt-5.5", errorText);
		assert.equal(t.readState().pendingFrom, `${provider}/gpt-5.5`);
		await wait(1100);
		assert.equal(t.rec.sent.length, 1, "the same route is retried without a user message");
		assert.deepEqual(t.rec.setModels, []);
		await t.fire("session_shutdown");
	});
}

test("a long outage keeps retrying past the auto-continue budget instead of cancelling the wake", async () => {
	const provider = "openai-codex-account-2";
	const error = "503 service unavailable";
	const t = setup({
		accounts: { [provider]: { type: "oauth", access: "b", refresh: "br", accountId: "codex-2" } },
		current: { provider, id: "gpt-5.5" },
		config: { transientCooldownMs: 25, pendingPollMs: 25, breakerCooldownMs: 1_200, maxAutoContinuesPerPrompt: 2 },
		omitContinueAgent: true,
	});
	await onFakeClock(async (tick) => {
		await t.fire("session_start");
		await finishError(t, provider, "gpt-5.5", error);
		for (let attempt = 0; attempt < 2; attempt++) {
			await tick(1100);
			assert.equal(t.rec.sent.length, attempt + 1);
			await t.fire("before_agent_start", {});
			await finishError(t, provider, "gpt-5.5", error);
		}
		assert.equal(t.readState().pendingFrom, `${provider}/gpt-5.5`, "a spent budget parks the wake, it does not cancel it");
		await tick(3_000);
		assert.equal(t.rec.sent.length, 3, "after the parking delay the work resumes without a user message");
		await t.fire("session_shutdown");
	});
});

fakeClockTest("a blocked continuation records why, instead of failing silently", async () => {
	const accounts: Account = {
		"openai-codex-account-2": {
			type: "oauth",
			access: "b",
			refresh: "br",
			accountId: "codex-2",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		config: {
			transientCooldownMs: 500,
			pendingPollMs: 200,
			autoContinue: false,
		},
		omitContinueAgent: true,
	});
	await t.fire("session_start");
	await finishError(
		t,
		"openai-codex-account-2",
		"gpt-5.5",
		"Codex err: Our servers are currently overloaded. Please try again later.",
	);
	await wait(1300);
	assert.equal(t.rec.sent.length, 0, "autoContinue: false must not inject");
	const log = readFileSync(join(AGENT_DIR, "provider-failover-debug.log"), "utf8");
	assert.ok(
		!log.includes("continuation_injection_blocked") ||
			/"reason":"autoContinue disabled"/.test(log),
		"if a refusal is logged at all it must name the real reason, never a generic failure",
	);
});


fakeClockTest("a month-long quota forecast cannot park an account past the recheck ceiling", async () => {
	const now = Date.now();
	const accounts: Account = {
		"openai-codex-account-2": {
			type: "oauth",
			access: "b",
			refresh: "br",
			accountId: "codex-2",
		},
		"openai-codex-account-6": {
			type: "oauth",
			access: "f",
			refresh: "fr",
			accountId: "codex-6",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		config: { maxRecheckIntervalMs: 700, pendingPollMs: 150 },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				"openai-codex-account-6": {
					provider: "openai-codex-account-6",
					family: "codex",
					fetchedAt: now,
					primary: {
						usedPercent: 100,
						resetAt: now + 29 * 24 * 60 * 60 * 1000,
					},
				},
			},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	await finishError(
		t,
		"openai-codex-account-2",
		"gpt-5.5",
		"You have hit your ChatGPT usage limit (free plan). Try again in ~41762 min.",
	);
	await wait(1500);
	assert.ok(
		t.rec.setModels.some((target: string) =>
			target.startsWith("openai-codex-account-6/"),
		),
		`a forecast must not park an account past the ceiling; switches were ${JSON.stringify(t.rec.setModels)}`,
	);
});

fakeClockTest("once the recheck ceiling elapses, an untried account still outranks one that refused", async () => {
	const accounts: Account = {
		"openai-codex-account-2": {
			type: "oauth",
			access: "b",
			refresh: "br",
			accountId: "codex-2",
		},
		"openai-codex-account-6": {
			type: "oauth",
			access: "f",
			refresh: "fr",
			accountId: "codex-6",
		},
		"openai-codex-account-7": {
			type: "oauth",
			access: "g",
			refresh: "gr",
			accountId: "codex-7",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "openai-codex-account-7", id: "gpt-5.5" },
		config: { autoDiscover: true, maxRecheckIntervalMs: 300 },
	});
	await t.fire("session_start");
	await finishError(
		t,
		"openai-codex-account-2",
		"gpt-5.5",
		"You have hit your ChatGPT usage limit (free plan). Try again in ~41762 min.",
	);
	await wait(600);
	const before = t.rec.setModels.length;
	t.setCurrent("openai-codex-account-7", "gpt-5.5");
	await finishError(
		t,
		"openai-codex-account-7",
		"gpt-5.5",
		"You have hit your ChatGPT usage limit (free plan). Try again in ~43190 min.",
	);
	const landed = t.rec.setModels.slice(before);
	assert.ok(landed.length > 0, "the refusal must move us somewhere");
	assert.ok(
		landed[0].startsWith("openai-codex-account-6/"),
		`the never-tried account must win over the one that refused moments ago (went to ${landed[0]})`,
	);
});

test("reasoningLevel: max is honoured instead of being silently dropped to auto", async () => {
	const t = setup({
		accounts: THINKING_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		thinkingLevel: "low",
		config: { reasoningLevel: "max" },
	});

	await t.fire("session_start");
	await t.fire("agent_start");

	assert.equal(
		t.thinkingLevel(),
		"max",
		"an explicitly configured max must be applied, not discarded as unknown",
	);
});

test("max survives a switch through a weaker model, exactly like every other level", async () => {
	const t = setup({
		accounts: THINKING_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		thinkingLevel: "max",
		thinkingCaps: { "openai-codex-account-2": "high" },
	});

	await t.fire("session_start");
	await t.fire("agent_start");
	assert.equal(t.thinkingLevel(), "max");

	await t.command("next");
	assert.equal(t.thinkingLevel(), "high", "the host clamp is expected here");

	await t.fire("agent_start");
	await t.command("next");
	assert.equal(
		t.thinkingLevel(),
		"max",
		`max must return once a capable model is back: ${JSON.stringify(t.rec.thinkingLevels)}`,
	);
	assert.ok(
		!t.rec.thinkingLevels.includes("high"),
		`the extension must never ASK for the clamped level: ${JSON.stringify(t.rec.thinkingLevels)}`,
	);
});

test("a startup model switch must not adopt the host's clamped level as the user's intent", async () => {
	const t = setup({
		accounts: THINKING_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		thinkingLevel: "low",
		seedState: {
			stateVersion: 5,
			lastUserThinkingLevel: "max",
			lastSwitches: [],
		},
	});

	await t.fire("session_start");
	await t.fire("agent_start");

	assert.equal(
		t.thinkingLevel(),
		"max",
		"the remembered user intent must be restored, not replaced by the host's clamp",
	);
	assert.ok(
		!t.rec.thinkingLevels.includes("low"),
		`the extension must never ASK for the clamped level: ${JSON.stringify(t.rec.thinkingLevels)}`,
	);
});



test("the FIRST refusal already benches an account whose usage meter claims headroom", async () => {
	const now = Date.now();
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { pendingPollMs: 40 },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				anthropic: {
					provider: "anthropic",
					family: "anthropic",
					fetchedAt: now,
					primary: { usedPercent: 98, resetAt: now + 5 * 60 * 60 * 1000 },
				},
			},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");

	await finishError(
		t,
		"anthropic",
		"claude-opus-4-8",
		"You have hit your ChatGPT usage limit (free plan). Try again in ~41615 min.",
	);
	await wait(260);

	const until = t.readState().exhaustedUntilByProvider?.anthropic;
	assert.ok(
		typeof until === "number" && until > Date.now() + 60_000,
		`one refusal must bench the account for a real interval, got ${JSON.stringify(until)}`,
	);
});

test("a distrusted usage meter survives a restart instead of re-opening the loop", async () => {
	const now = Date.now();
	const seedState = {
		stateVersion: 5,
		exhaustedUntilByProvider: {},
		exhaustedUntilByModel: {},
		lastProbeAtByProvider: {},
		invalidatedByProvider: {},
		usageByProvider: {
			anthropic: {
				provider: "anthropic",
				family: "anthropic",
				fetchedAt: now,
				primary: { usedPercent: 98, resetAt: now + 5 * 60 * 60 * 1000 },
			},
		},
		lastSwitches: [],
	};

	const first = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { pendingPollMs: 40 },
		seedState,
	});
	await first.fire("session_start");
	await finishError(
		first,
		"anthropic",
		"claude-opus-4-8",
		"You have hit your ChatGPT usage limit (free plan). Try again in ~41615 min.",
	);
	await wait(120);

	const carried = first.readState();
	assert.ok(
		carried.usageUntrustedUntilByProvider?.anthropic > Date.now(),
		"the proof that this account's meter lies must be written down, not held in memory",
	);

	const second = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { pendingPollMs: 40 },
		seedState: carried,
	});
	await second.fire("session_start");
	await wait(260);

	const until = second.readState().exhaustedUntilByProvider?.anthropic;
	assert.ok(
		typeof until === "number" && until > Date.now() + 60_000,
		`a restart must not re-trust a meter already proven wrong, got ${JSON.stringify(until)}`,
	);
});

test("a real success re-trusts the meter and clears the bench", async () => {
	const now = Date.now();
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { pendingPollMs: 40 },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageUntrustedUntilByProvider: { anthropic: now + 30 * 60 * 1000 },
			usageByProvider: {
				anthropic: {
					provider: "anthropic",
					family: "anthropic",
					fetchedAt: now,
					primary: { usedPercent: 98, resetAt: now + 5 * 60 * 60 * 1000 },
				},
			},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	const ok = {
		role: "assistant",
		content: [{ type: "text", text: "done" }],
		provider: "anthropic",
		model: "claude-opus-4-8",
		stopReason: "end_turn",
		timestamp: messageTimestamp++,
	};
	await t.fire("message_end", { message: ok });
	t.setIdle(true);
	await t.fire("agent_end", { messages: [ok] });
	await wait(80);

	const state = t.readState();
	assert.ok(
		!(state.usageUntrustedUntilByProvider?.anthropic > Date.now()),
		"a successful response proves the account works and must restore trust",
	);
	assert.ok(
		state.exhaustedUntilByProvider?.anthropic === undefined,
		"and it must not stay benched",
	);
});

test("a bare throttle with no stated horizon still defers to the usage meter", async () => {
	const now = Date.now();
	const t = setup({
		accounts: ONE_ACCOUNT,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { pendingPollMs: 40 },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				anthropic: {
					provider: "anthropic",
					family: "anthropic",
					fetchedAt: now,
					primary: { usedPercent: 0, resetAt: now - 1_000 },
				},
			},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate limit");
	await wait(120);

	assert.ok(
		!(t.readState().usageUntrustedUntilByProvider?.anthropic > Date.now()),
		"a horizon-free throttle is not evidence that the meter is lying",
	);
});


test("a manually chosen account survives the preflight for one attempt", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedCooldownsMsFromNow: { "openai-codex-account-2": 60 * 60 * 1000 },
	});
	await t.command("switch openai-codex-account-2");
	assert.deepEqual(t.rec.setModels, ["openai-codex-account-2/gpt-5.5"]);

	const before = t.rec.setModels.length;
	await t.input("do the thing");

	assert.equal(
		t.rec.setModels.length,
		before,
		`the preflight must not undo an explicit choice; it moved to ${t.rec.setModels.slice(before).join(", ")}`,
	);
});

test("the manual reprieve is spent after one attempt", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.command("switch openai-codex-account-2");
	await t.input("first");
	await finishError(t, "openai-codex-account-2", "gpt-5.5", "429 rate_limit_error");
	await t.input("second");

	assert.notEqual(
		t.ctx.model.provider,
		"openai-codex-account-2",
		"after the attempt is refused, the second message must not go back to the refusing account",
	);
});

test("next says where it landed and whether that account is believed spent", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedCooldownsMsFromNow: { "openai-codex-account-2": 60 * 60 * 1000 },
	});
	await t.command("next");

	const said = t.rec.notifies.join("\n");
	assert.match(said, /openai-codex-account-2/, "it must name the account it chose");
	assert.match(
		said,
		/spent|cooling|cooldown/i,
		`and admit that account is believed spent; said: ${said}`,
	);
});

test("status shows how to switch to a specific account, not just next", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" } });
	await t.command("status");

	const said = t.rec.notifies.join("\n");
	assert.match(
		said,
		/switch <provider>.*openai-codex-account-2|switch openai-codex-account-2/,
		`status must show a usable switch example; said: ${said}`,
	);
});

test("accounts lists provider identity, quota and routing state without credentials", async () => {
	const now = Date.now();
	const accounts: Account = {
		anthropic: { type: "oauth", access: "anthropic-secret", refresh: "anthropic-refresh" },
		"openai-codex-account-2": {
			type: "oauth",
			access: "codex-secret",
			refresh: "codex-refresh",
			accountId: "workspace-safe-id",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {
				"openai-codex-account-2": now + 30 * 60_000,
			},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				"openai-codex-account-2": {
					provider: "openai-codex-account-2",
					family: "codex",
					fetchedAt: now,
					account: "alice@example.com",
					plan: "plus",
					serviceable: false,
					primary: {
						usedPercent: 20,
						resetAt: now + 60 * 60_000,
						windowSeconds: 18_000,
					},
					secondary: {
						usedPercent: 50,
						resetAt: now + 2 * 86_400_000,
						windowSeconds: 604_800,
					},
				},
			},
			lastSwitches: [],
		},
	});

	await t.command("accounts");
	const table = t.rec.notifies.at(-1) ?? "";
	assert.match(table, /Slot\s+Auth\s+Alias\s+Account\s+Plan\s+Primary\s+Secondary\s+Tertiary\s+Status/);
	assert.match(table, /openai-codex-account-2\s+oauth\s+alice\s+alice@example\.com\s+plus/);
	assert.match(table, /5h 80%/);
	assert.match(table, /7d 50%/);
	assert.match(table, /cooldown \d+m/);
	assert.match(table, /\banthropic\b[\s\S]*\bready\b/);
	assert.doesNotMatch(table, /anthropic-secret|anthropic-refresh|codex-secret|codex-refresh|workspace-safe-id/);
});

test("accounts shows when a spent account's window resets, not only the short recheck timer", async () => {
	const now = Date.now();
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex-account-2": { type: "oauth", access: "c", refresh: "cr", accountId: "w" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: { "openai-codex-account-2": now + 8 * 60_000 },
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				"openai-codex-account-2": {
					provider: "openai-codex-account-2",
					family: "codex",
					fetchedAt: now,
					account: "lucas@example.com",
					plan: "team",
					serviceable: false,
					primary: { usedPercent: 100, resetAt: now + (3 * 60 + 35) * 60_000, windowSeconds: 18_000 },
					secondary: { usedPercent: 63, resetAt: now + 5 * 86_400_000, windowSeconds: 604_800 },
				},
			},
			lastSwitches: [],
		},
	});

	await t.command("accounts");
	const row = (t.rec.notifies.at(-1) ?? "").split("\n").find((line) => line.startsWith("openai-codex-account-2")) ?? "";
	assert.match(row, /spent · resets 3h3[45]m · recheck \d+m$/);
});

test("Anthropic login offers an API-key spare alongside the existing OAuth account", async () => {
	const t = setup({
		accounts: { anthropic: { type: "oauth", access: "fixture-oauth", refresh: "fixture-refresh", expires: Date.now() + 3_600_000 } },
		config: { showUsage: false },
	});
	const spare = t.providerDefinitions.get("anthropic-account-2");
	assert.equal(typeof spare?.auth.apiKey?.login, "function", "the API-key login menu needs a separate free slot");
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async () => { throw new Error("login regression must stay offline"); };
	try {
		const runtime = await ModelRuntime.create({ authPath: AUTH, modelsPath: null, refreshOnCreate: false });
		for (const id of ["anthropic", "anthropic-account-2"]) {
			const definition = t.providerDefinitions.get(id);
			runtime.registerNativeProvider(definition);
			for (const model of definition.getModels()) {
				assert.equal(runtime.getModel(id, model.id)?.provider, id, "the real runtime must retain the registered slot identity");
			}
		}
		const interaction = { signal: new AbortController().signal, prompt: async () => "fixture-api-key", notify: () => {} };
		await assert.rejects(runtime.login("anthropic", "api_key", interaction), /It was not replaced/);
		const key = await runtime.login("anthropic-account-2", "api_key", interaction);
		assert.equal(key.type, "api_key");
		const auth = JSON.parse(readFileSync(AUTH, "utf8"));
		assert.equal(auth.anthropic.type, "oauth");
		assert.equal(auth["anthropic-account-2"].type, "api_key");
		await assert.rejects(runtime.login("anthropic-account-2", "oauth", interaction), /It was not replaced/);
		await t.command("accounts");
		assert.match(t.rec.notifies.at(-1) ?? "", /anthropic-account-2/);
	} finally { globalThis.fetch = originalFetch; }
});

test("accounts refresh identifies Anthropic API keys and explains promotional balance without network", async () => {
	const originalFetch = globalThis.fetch;
	let calls = 0;
	globalThis.fetch = (async () => { calls++; throw new Error("no provider requests allowed"); }) as typeof fetch;
	try {
		const t = setup({
			accounts: { anthropic: { type: "api_key", key: "fake-anthropic-key" } },
			current: { provider: "anthropic", id: "claude-opus-4-8" },
			config: { showUsage: false },
		});
		await t.command("accounts refresh");
		const table = t.rec.notifies.at(-1) ?? "";
		assert.match(table, /anthropic\s+api_key\s+—\s+—\s+api-key\s+—\s+—\s+—\s+ready/);
		assert.match(table, /promotional.*balance.*not.*exposed/i);
		assert.match(table, /https:\/\/platform\.claude\.com\/settings\/billing/);
		assert.doesNotMatch(table, /usage unavailable|fake-anthropic-key|Max|\$100/);
		await t.command("limits");
		const details = t.rec.notifies.at(-1) ?? "";
		assert.match(details, /api-key/);
		assert.match(details, /Promotional credits/);
		assert.equal(calls, 0);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("accounts refresh explicitly loads every supported account while the footer is disabled", async () => {
	const originalFetch = globalThis.fetch;
	let authorization = "";
	globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
		authorization = new Headers(init?.headers).get("Authorization") ?? "";
		return new Response(
			JSON.stringify({
				plan_type: "plus",
				email: "bob@example.com",
				rate_limit: {
					allowed: true,
					primary_window: {
						used_percent: 25,
						limit_window_seconds: 18_000,
						reset_at: Math.floor(Date.now() / 1000) + 3600,
					},
				},
			}),
			{ status: 200 },
		);
	}) as typeof fetch;
	try {
		const t = setup({
			accounts: {
				"openai-codex": {
					type: "oauth",
					access: "refresh-only-secret",
					refresh: "refresh-only-token",
					accountId: "workspace-id",
				},
			},
			current: { provider: "openai-codex", id: "gpt-5.5" },
			config: { showUsage: false },
		});
		await t.command("accounts refresh");
		const table = t.rec.notifies.at(-1) ?? "";
		assert.equal(authorization, "Bearer refresh-only-secret");
		assert.match(table, /bob\s+bob@example\.com\s+plus/);
		assert.match(table, /5h 75%/);
		assert.doesNotMatch(table, /refresh-only-secret|refresh-only-token|workspace-id/);
	} finally {
		globalThis.fetch = originalFetch;
	}
});


const MIXED_ACCOUNTS: Account = {
	anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
	zai: { type: "api_key", key: "zai-key" },
	"kimi-coding": { type: "api_key", key: "kimi-key" },
};

test("a provider outside the known families still joins the rotation", async () => {
	const t = setup({
		accounts: MIXED_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	await finishError(
		t,
		"anthropic",
		"claude-opus-4-8",
		"You have hit your usage limit. Try again in ~600 min.",
	);

	assert.ok(
		t.rec.setModels.some((target: string) => target.startsWith("zai/") || target.startsWith("kimi-coding/")),
		`an unmanaged account must be a usable destination; switches were ${JSON.stringify(t.rec.setModels)}`,
	);
});

test("an unmanaged provider can be selected by name", async () => {
	const t = setup({
		accounts: MIXED_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	await t.command("switch zai");

	assert.ok(
		t.rec.setModels.some((target: string) => target.startsWith("zai/")),
		`switch must reach an unmanaged provider; switches were ${JSON.stringify(t.rec.setModels)}`,
	);
});

test("status names the unmanaged providers instead of hiding them", async () => {
	const t = setup({
		accounts: MIXED_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	await t.command("status");

	const said = t.rec.notifies.join("\n");
	assert.match(said, /zai/, `status must list unmanaged rotation members; said: ${said}`);
	assert.match(
		said,
		/no quota tracking|without quota|no usage/i,
		`and be honest that their quota is not tracked; said: ${said}`,
	);
});

test("unmanaged providers can be switched off", async () => {
	const t = setup({
		accounts: MIXED_ACCOUNTS,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { includeOtherProviders: false },
	});
	await t.fire("session_start");
	await finishError(
		t,
		"anthropic",
		"claude-opus-4-8",
		"You have hit your usage limit. Try again in ~600 min.",
	);

	assert.ok(
		!t.rec.setModels.some((target: string) => target.startsWith("zai/")),
		`opting out must keep unmanaged accounts unused; switches were ${JSON.stringify(t.rec.setModels)}`,
	);
});

test("a specially-managed family is still preferred over an unmanaged provider", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
			zai: { type: "api_key", key: "zai-key" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "c-tok-2",
				refresh: "c-ref-2",
				accountId: "codex-2",
			},
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	await finishError(
		t,
		"anthropic",
		"claude-opus-4-8",
		"You have hit your usage limit. Try again in ~600 min.",
	);

	assert.ok(
		t.rec.setModels[0]?.startsWith("openai-codex-account-2/"),
		`a measurable account must win; went to ${t.rec.setModels[0]}`,
	);
});

test("registering the Ollama base provider must not narrow the user's own model list", async () => {
	writeFileSync(
		join(AGENT_DIR, "models.json"),
		JSON.stringify({
			providers: {
				ollama: {
					api: "openai-completions",
					models: [
						{ id: "glm-5.2:cloud" },
						{ id: "qwen3.5:cloud" },
						{ id: "deepseek-v4-flash:cloud" },
						{ id: "image-gen", type: "image", api: "openai-images", marker: "keep-image" },
						{ id: "content-safety", type: "classifier", api: "openai-classifier", marker: "keep-classifier" },
					],
				},
			},
		}),
		{ mode: 0o600 },
	);
	try {
		const t = setup({
			accounts: {
				anthropic: { type: "oauth", access: "a", refresh: "r" },
				ollama: { type: "api_key", key: "ollama-base-key" },
			},
			config: { includeOllama: true },
		});
		await t.fire("session_start");

		const models = t.ctx.modelRegistry
			.getAll()
			.filter((model: any) => model.provider === "ollama")
			.map((model: any) => model.id);
		for (const expected of ["glm-5.2:cloud", "qwen3.5:cloud", "deepseek-v4-flash:cloud"]) {
			assert.ok(
				models.includes(expected),
				`a configured model must survive registration; got ${JSON.stringify(models)}`,
			);
		}
		const registered = t.providerConfigs.get("ollama")?.models ?? [];
		assert.equal(
			registered.find((model: any) => model.id === "image-gen")?.marker,
			"keep-image",
			"Pi 0.99 image model definitions must remain operation-typed",
		);
		assert.equal(
			registered.find((model: any) => model.id === "content-safety")?.marker,
			"keep-classifier",
			"Pi 0.99 classifier model definitions must remain operation-typed",
		);
	} finally {
		rmSync(join(AGENT_DIR, "models.json"), { force: true });
	}
});

test("a catalog sync remains public with only-active enabled, so an immediate switch shows fresh models", async () => {
	writeFileSync(
		join(AGENT_DIR, "models.json"),
		JSON.stringify({
			providers: {
				ollama: {
					api: "openai-completions",
					models: [{ id: "glm-5.2:cloud" },
						{ id: "image-gen", type: "image", api: "openai-images", marker: "keep-image" }],
				},
			},
		}),
		{ mode: 0o600 },
	);
	const originalFetch = globalThis.fetch;
	globalThis.fetch = (async (input: any) => {
		const url = String(input);
		if (url.startsWith("https://ollama.com/v1/models")) {
			return new Response(
				JSON.stringify({
					object: "list",
					data: [{ id: "kimi-k3" }, { id: "glm-5.2" }],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		return new Response(JSON.stringify({}), {
			status: 404,
			headers: { "content-type": "application/json" },
		});
	}) as typeof fetch;
	try {
		const t = setup({
			accounts: {
				anthropic: { type: "oauth", access: "a", refresh: "r" },
				ollama: { type: "api_key", key: "ollama-base-key" },
			},
			current: { provider: "anthropic", id: "claude-opus-4-8" },
			config: { includeOllama: true, autoDiscoverModels: true, onlyActive: true },
		});
		await t.fire("session_start");
		await t.command("switch ollama");
		const ids = t.ctx.modelRegistry
			.getAll()
			.filter((model: any) => model.provider === "ollama")
			.map((model: any) => model.id);
		assert.ok(
			ids.includes("kimi-k3"),
			`the synced catalog must survive the immediate switch; got ${JSON.stringify(ids)}`,
		);
		assert.ok(
			ids.includes("glm-5.2:cloud"),
			`configured ids must survive too; got ${JSON.stringify(ids)}`,
		);
		assert.equal(t.providerConfigs.get("ollama")?.models?.find(
			(model: any) => model.id === "image-gen",
		)?.marker, "keep-image", "catalog sync must preserve non-chat definitions too");
		await t.fire("session_shutdown");
	} finally {
		globalThis.fetch = originalFetch;
		rmSync(join(AGENT_DIR, "models.json"), { force: true });
	}
});

test("a provider Pi has no models for is marked unconfigured instead of looking healthy", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "r" },
			zai: { type: "api_key", key: "z" },
		},
		unknownProviders: ["zai"],
	});
	await t.fire("session_start");
	await t.command("status");

	const said = t.rec.notifies.join("\n");
	assert.match(
		said,
		/needs? (a )?model|unconfigured|no models/i,
		`an unusable account must say why; said: ${said}`,
	);
	assert.match(said, /zai/, "and name it");
});


const OPENROUTER_402 =
	'402: {"message":"Prompt tokens limit exceeded: 38075 > 16958. To increase, visit ' +
	"https://openrouter.ai/settings/credits and upgrade to a paid account\",\"code\":402," +
	'"metadata":{"limit_source":"openrouter_credits","remedy_hint":"Add credits at ' +
	"https://openrouter.ai/settings/credits, or lower max_tokens / prompt size to fit your " +
	'remaining balance.","provider_name":null}}';

test("a 402 'out of credits' refusal is actionable, not unhandled", async () => {
	rmSync(DEBUG_LOG, { force: true });
	const t = setup({
		current: { provider: "openrouter", id: "ai21/jamba-large-1.7" },
	});
	const before = t.rec.setModels.length;
	await finishError(t, "openrouter", "ai21/jamba-large-1.7", OPENROUTER_402);

	const classified = readDebugLog()
		.filter(
			(entry) =>
				entry.kind === "assistant_error" && entry.provider === "openrouter",
		)
		.at(-1)?.classified;
	assert.equal(
		classified,
		"limit",
		"a provider stating it cannot serve the request must be understood, not shrugged at",
	);
	assert.ok(
		t.rec.setModels.length > before,
		`must move off a provider that refuses every request, got: ${t.rec.setModels.slice(before).join(", ") || "none"}`,
	);
});

test("a provider that is out of credits is benched, so failover cannot land back on it", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
			openrouter: { type: "api_key", key: "or-key" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "c-tok-2",
				refresh: "c-ref-2",
				accountId: "codex-2",
			},
		},
		current: { provider: "openrouter", id: "ai21/jamba-large-1.7" },
	});
	await t.fire("session_start");
	await finishError(t, "openrouter", "ai21/jamba-large-1.7", OPENROUTER_402);

	const cooldown = t.readState().exhaustedUntilByProvider?.openrouter ?? 0;
	assert.ok(
		cooldown > Date.now(),
		"the refusing account must be benched so the rotation stops returning to it",
	);
	assert.ok(
		!t.rec.setModels.some((target: string) => target.startsWith("openrouter/")),
		`and must never be chosen as the failover target; switches were ${JSON.stringify(t.rec.setModels)}`,
	);
});

test("a manually chosen account survives BOTH preflights of the same message", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedCooldownsMsFromNow: { "openai-codex-account-2": 60 * 60 * 1000 },
	});
	await t.command("switch openai-codex-account-2");
	assert.deepEqual(t.rec.setModels, ["openai-codex-account-2/gpt-5.5"]);

	const before = t.rec.setModels.length;
	await t.input("do the thing");
	await t.fire("before_agent_start", {});

	assert.equal(
		t.rec.setModels.length,
		before,
		`the explicit choice must reach the provider; it was moved to ${t.rec.setModels.slice(before).join(", ")}`,
	);
	assert.equal(
		t.ctx.model.provider,
		"openai-codex-account-2",
		"the user must still be on the account they chose",
	);
});

test("the reprieve is still spent after that one attempt", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.command("switch openai-codex-account-2");
	await t.input("first");
	await finishError(t, "openai-codex-account-2", "gpt-5.5", "429 rate_limit_error");
	await t.fire("before_agent_start", {});
	await t.input("second");

	assert.notEqual(
		t.ctx.model.provider,
		"openai-codex-account-2",
		"the second message must not go back to the refusing account",
	);
});

test("'no account' is only said when there is no account — otherwise it says what is wrong", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	await finishError(t, "anthropic", "claude-opus-4-8", "invalid_grant");
	await finishError(t, "openai-codex-account-2", "gpt-5.5", "invalid_grant");
	assert.ok(
		t.readState().invalidatedByProvider?.anthropic &&
			t.readState().invalidatedByProvider?.["openai-codex-account-2"],
		"precondition: both accounts are logged in but no longer authorized",
	);

	t.rec.notifies.length = 0;
	await t.input("continue please");

	const said = t.rec.notifies.join("\n");
	assert.doesNotMatch(
		said,
		/no usable authenticated account exists/,
		`two logged-in accounts must not be reported as none; said: ${said}`,
	);
	assert.match(
		said,
		/anthropic/,
		`the accounts that need attention must be named; said: ${said}`,
	);
	assert.match(
		said,
		/openai-codex-account-2/,
		`including the one the user never switched to; said: ${said}`,
	);
	assert.match(
		said,
		/log ?in|re-?login|authoriz/i,
		`and the message must say what to do about them; said: ${said}`,
	);
});

test("a month-long 'believed spent' notice admits it is a forecast, not a month-long lockout", async () => {
	const now = Date.now();
	const provider = "openai-codex-account-2";
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				[provider]: {
					provider,
					family: "codex",
					fetchedAt: now,
					plan: "free",
					primary: {
						usedPercent: 100,
						resetAt: now + 28 * 24 * 60 * 60 * 1000,
						windowSeconds: 2592000,
					},
				},
			},
			lastSwitches: [],
		},
	});
	await t.command("switch openai-codex-account-2");

	const said = t.rec.notifies.join("\n");
	assert.match(said, new RegExp(provider), "it must still name the account");
	assert.match(
		said,
		/forecast|re-?check|re-?tr(y|ied)/i,
		`and must not present a quota forecast as a settled lockout; said: ${said}`,
	);
});

test("header quota refresh preserves identity without reviving an old availability verdict", async () => {
	const now = Date.now();
	const provider = "openai-codex-account-2";
	const hash = createHash("sha256").update("c-tok-2").digest("hex").slice(0, 12);
	const t = setup({ config: { showUsage: false, childProxy: false }, seedState: {
		stateVersion: 5, usageByProvider: { [provider]: {
			provider, family: "codex", credentialHash: hash, fetchedAt: now - 3600000,
			account: "fixture@example.com", plan: "pro", serviceable: true,
			primary: { usedPercent: 10, resetAt: now + 3600000 },
		} },
	} });
	await t.fire("after_provider_response", { request: { kind: "background", model: { provider, id: "gpt-5.5" } }, status: 429,
		headers: { "x-codex-primary-used-percent": "100", "x-codex-primary-reset-at": String((now + 3600000) / 1000) } });
	const snapshot = t.readState().usageByProvider[provider];
	assert.equal(snapshot.account, "fixture@example.com");
	assert.equal(snapshot.serviceable, undefined);
	assert.equal(snapshot.primary.usedPercent, 100);
	await finishError(t, "anthropic", "claude-opus-4-8", "429 usage limit reached");
	assert.ok(!t.rec.setModels.some(target => target.startsWith(`${provider}/`)), "100% account must not be selected");
	await t.fire("session_shutdown");
});


const CODEX_ACTIVE = "openai-codex-account-2";
const CODEX_SIBLING = "openai-codex-account-3";
type CodexReading = { primary: number; primaryResetAt: number; secondary: number; secondaryResetAt: number };

function codexUsageHeaders(reading: CodexReading) {
	return {
		"x-codex-plan-type": "pro",
		"x-codex-primary-used-percent": String(reading.primary),
		"x-codex-primary-window-minutes": "300",
		"x-codex-primary-reset-at": String(reading.primaryResetAt / 1000),
		"x-codex-secondary-used-percent": String(reading.secondary),
		"x-codex-secondary-window-minutes": "10080",
		"x-codex-secondary-reset-at": String(reading.secondaryResetAt / 1000),
	};
}

async function codexUsageFixture(
	context: TestContext,
	opts: (start: number) => Parameters<typeof setup>[0] = () => ({}),
	mockedTimers: Array<"setInterval"> = [],
) {
	await shutDownLiveFixtures();
	const start = Math.floor(Date.now() / 1000) * 1000;
	context.mock.timers.enable({ apis: ["Date", ...mockedTimers], now: start });
	const t = setup({
		accounts: {
			[CODEX_ACTIVE]: { type: "oauth", access: codexAccessToken("ws-2", "user-2"), refresh: "codex-refresh-2", accountId: "ws-2" },
			[CODEX_SIBLING]: { type: "oauth", access: codexAccessToken("ws-3", "user-3"), refresh: "codex-refresh-3", accountId: "ws-3" },
		},
		current: { provider: CODEX_ACTIVE, id: "gpt-5.5" },
		idle: false,
		...opts(start),
	});
	const readings: Record<string, CodexReading> = {
		[CODEX_ACTIVE]: { primary: 25, primaryResetAt: start + 1_800_000, secondary: 40, secondaryResetAt: start + 86_400_000 },
		[CODEX_SIBLING]: { primary: 70, primaryResetAt: start + 900_000, secondary: 15, secondaryResetAt: start + 172_800_000 },
	};
	const respond = (provider: string, change: Partial<CodexReading> = {}, status = 200) => {
		readings[provider] = { ...readings[provider], ...change };
		return t.fire("after_provider_response", {
			...(provider === CODEX_ACTIVE ? {} : { request: { kind: "background", model: { provider, id: "gpt-5.5" } } }),
			status,
			headers: codexUsageHeaders(readings[provider]),
		});
	};
	const at = (seconds: number) => {
		context.mock.timers.setTime(start + seconds * 1000);
		return start + seconds * 1000;
	};
	const saved = (provider: string) => {
		const usage = t.readState().usageByProvider?.[provider];
		return { fetchedAt: usage?.fetchedAt, primary: usage?.primary?.usedPercent, secondary: usage?.secondary?.usedPercent };
	};
	return { t, start, respond, at, saved };
}

async function withoutNetwork(body: () => Promise<void>) {
	const originalFetch = globalThis.fetch;
	const attempted: string[] = [];
	globalThis.fetch = (async (input: string | URL | Request) => {
		attempted.push(String(input instanceof Request ? input.url : input));
		throw new Error("this test must stay offline");
	}) as typeof fetch;
	try {
		await body();
	} finally {
		globalThis.fetch = originalFetch;
	}
	assert.deepEqual(attempted, [], "the test attempted an outbound request");
}

async function countAccountFileIo(run: () => Promise<unknown>) {
	const realRename = fs.renameSync;
	const realRead = fs.readFileSync;
	const counts = { stateWrites: 0, authReads: 0, sidecarReads: 0 };
	fs.renameSync = function (this: unknown, from: any, to: any) {
		if (String(to) === STATE) counts.stateWrites++;
		return (realRename as any).call(this, from, to);
	} as typeof fs.renameSync;
	fs.readFileSync = function (this: unknown, path: any, ...rest: any[]) {
		if (String(path) === AUTH) counts.authReads++;
		else if (String(path) === PROXY_OAUTH_SIDECAR) counts.sidecarReads++;
		return (realRead as any).call(this, path, ...rest);
	} as typeof fs.readFileSync;
	syncBuiltinESMExports();
	try {
		await run();
		return counts;
	} finally {
		fs.renameSync = realRename;
		fs.readFileSync = realRead;
		syncBuiltinESMExports();
	}
}

test("Codex usage headers that repeat the previous reading do not rewrite the shared state file", async (context) => {
	const { t, start, respond, at, saved } = await codexUsageFixture(context, () => ({ config: { showUsage: true } }));
	await withoutNetwork(async () => {
		await respond(CODEX_ACTIVE);
		await respond(CODEX_SIBLING);
		assert.deepEqual(saved(CODEX_ACTIVE), { fetchedAt: start, primary: 25, secondary: 40 });
		assert.deepEqual(saved(CODEX_SIBLING), { fetchedAt: start, primary: 70, secondary: 15 });

		const io = await countAccountFileIo(async () => {
			for (let second = 1; second <= 20; second++) {
				at(second);
				await respond(CODEX_ACTIVE);
				if (second % 5 === 0) await respond(CODEX_SIBLING);
			}
		});
		assert.deepEqual(
			io,
			{ stateWrites: 0, authReads: 24, sidecarReads: 24 },
			"24 responses repeating a reading: no state write, and the credential files read once per response",
		);
		assert.deepEqual(t.rec.usageSnapshots.at(-1), {
			provider: CODEX_ACTIVE,
			family: "codex",
			fetchedAt: start + 20_000,
			primary: { usedPercent: 25, resetAt: start + 1_800_000 },
			secondary: { usedPercent: 40, resetAt: start + 86_400_000 },
		});
		assert.deepEqual(saved(CODEX_ACTIVE), { fetchedAt: start, primary: 25, secondary: 40 });

		t.setIdle(true);
		const end = await countAccountFileIo(() => t.fire("agent_end", { messages: [okAssistant(CODEX_ACTIVE, "gpt-5.5")] }));
		assert.equal(end.stateWrites, 1);
		assert.deepEqual(saved(CODEX_ACTIVE), { fetchedAt: start + 20_000, primary: 25, secondary: 40 });
		assert.deepEqual(saved(CODEX_SIBLING), { fetchedAt: start + 20_000, primary: 70, secondary: 15 });
	});
	await t.fire("session_shutdown");
});

test("a Codex usage reading that changes what another reader decides is written to the shared state at once", async (context) => {
	const { t, start, respond, at, saved } = await codexUsageFixture(context);
	await withoutNetwork(async () => {
		await respond(CODEX_ACTIVE);
		await respond(CODEX_SIBLING);
		await respond(CODEX_ACTIVE, { primary: 61 });
		assert.deepEqual(saved(CODEX_ACTIVE), { fetchedAt: start, primary: 61, secondary: 40 });
		at(1);
		await respond(CODEX_ACTIVE, { secondary: 50 });
		assert.deepEqual(saved(CODEX_ACTIVE), { fetchedAt: start + 1000, primary: 61, secondary: 50 });
		at(2);
		await respond(CODEX_ACTIVE, { primary: 90 });
		assert.deepEqual(saved(CODEX_ACTIVE), { fetchedAt: start + 2000, primary: 90, secondary: 50 });

		const refusedAt = at(3);
		await respond(CODEX_ACTIVE, { primary: 100 }, 429);
		assert.deepEqual(saved(CODEX_ACTIVE), { fetchedAt: refusedAt, primary: 100, secondary: 50 });
		assert.ok(t.readState().exhaustedUntilByProvider?.[CODEX_ACTIVE] > refusedAt, "the cooldown is on disk");
		const freedAt = at(4);
		await respond(CODEX_ACTIVE, { primary: 3, primaryResetAt: start + 18_000_000 });
		assert.deepEqual(saved(CODEX_ACTIVE), { fetchedAt: freedAt, primary: 3, secondary: 50 });
		assert.equal(t.readState().exhaustedUntilByProvider?.[CODEX_ACTIVE], undefined, "the cooldown is gone from disk");

		assert.deepEqual(saved(CODEX_SIBLING), { fetchedAt: start, primary: 70, secondary: 15 }, "the sibling's reading is untouched");
		assert.equal(t.readState().exhaustedUntilByProvider?.[CODEX_SIBLING], undefined);
	});
	await t.fire("session_shutdown");
});

test("a Codex usage reading that retires the provider's own availability verdict is written to the shared state at once", async (context) => {
	const credentialHash = createHash("sha256").update(codexAccessToken("ws-2", "user-2")).digest("hex").slice(0, 12);
	const { t, start, respond, saved } = await codexUsageFixture(context, (start) => ({
		seedState: {
			stateVersion: 5,
			usageByProvider: {
				[CODEX_ACTIVE]: {
					provider: CODEX_ACTIVE, family: "codex", fetchedAt: start - 60_000, credentialHash,
					plan: "pro", account: "fixture@example.com", serviceable: true,
					primary: { usedPercent: 25, resetAt: start + 1_800_000, windowSeconds: 18_000 },
					secondary: { usedPercent: 40, resetAt: start + 86_400_000, windowSeconds: 604_800 },
				},
			},
		},
	}));
	await withoutNetwork(async () => {
		await respond(CODEX_ACTIVE);
		const usage = t.readState().usageByProvider[CODEX_ACTIVE];
		assert.equal(usage.serviceable, undefined, "headers state no verdict, so the old one must not stay on disk");
		assert.equal(usage.account, "fixture@example.com");
		assert.deepEqual(saved(CODEX_ACTIVE), { fetchedAt: start, primary: 25, secondary: 40 });
	});
	await t.fire("session_shutdown");
});

test("a subagent child's latest Codex reading is on disk for other processes when its run ends", async (context) => {
	const { t, start, respond, at } = await codexUsageFixture(context, () => ({ subagentChild: true }));
	await withoutNetwork(async () => {
		await respond(CODEX_ACTIVE);
		await respond(CODEX_SIBLING);
		at(30);
		await respond(CODEX_ACTIVE);
		at(31);
		await respond(CODEX_SIBLING);
		t.setIdle(true);
		await t.fire("agent_end", { messages: [okAssistant(CODEX_ACTIVE, "gpt-5.5")] });
	});
	const reader = spawnSync(process.execPath, [
		"-e",
		"process.stdout.write(JSON.stringify(JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8')).usageByProvider))",
		STATE,
	], { encoding: "utf8" });
	assert.equal(reader.status, 0, reader.stderr);
	const seen = JSON.parse(reader.stdout);
	assert.deepEqual(
		[seen[CODEX_ACTIVE]?.fetchedAt, seen[CODEX_ACTIVE]?.primary?.usedPercent],
		[start + 30_000, 25],
	);
	assert.deepEqual(
		[seen[CODEX_SIBLING]?.fetchedAt, seen[CODEX_SIBLING]?.primary?.usedPercent],
		[start + 31_000, 70],
	);
	await t.fire("session_shutdown");
});

test("a subagent child's latest Codex reading is on disk after the session shuts down", async (context) => {
	const { t, start, respond, at, saved } = await codexUsageFixture(context, () => ({ subagentChild: true }));
	await withoutNetwork(async () => {
		await respond(CODEX_ACTIVE);
		await respond(CODEX_SIBLING);
		at(45);
		await respond(CODEX_ACTIVE);
		await t.fire("session_shutdown");
	});
	assert.deepEqual(saved(CODEX_ACTIVE), { fetchedAt: start + 45_000, primary: 25, secondary: 40 });
	assert.deepEqual(saved(CODEX_SIBLING), { fetchedAt: start, primary: 70, secondary: 15 });
});

test("the periodic status tick puts the latest Codex reading of a long run on disk", async (context) => {
	const { t, start, respond, saved } = await codexUsageFixture(
		context,
		() => ({ config: { showUsage: true, usageStatusRefreshMs: 60_000 } }),
		["setInterval"],
	);
	await withoutNetwork(async () => {
		await t.fire("agent_start", {});
		await respond(CODEX_ACTIVE);
		await respond(CODEX_SIBLING);
		context.mock.timers.tick(59_000);
		await respond(CODEX_ACTIVE);
		context.mock.timers.tick(1_000);
		for (let turn = 0; turn < 5; turn++) await new Promise<void>((resolve) => setImmediate(resolve));
	});
	assert.deepEqual(saved(CODEX_ACTIVE), { fetchedAt: start + 59_000, primary: 25, secondary: 40 });
	assert.deepEqual(saved(CODEX_SIBLING), { fetchedAt: start, primary: 70, secondary: 15 });
	await t.fire("session_shutdown");
});

test("an account the provider says is usable right now is used, whatever our bookkeeping predicted", async () => {
	const now = Date.now();
	const revived = "openai-codex-account-2";
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: { [revived]: now + 6 * 60 * 60 * 1000 },
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageUntrustedUntilByProvider: { [revived]: now + 6 * 60 * 60 * 1000 },
			usageByProvider: {
				[revived]: {
					provider: revived,
					family: "codex",
					fetchedAt: now,
					plan: "free",
					serviceable: true,
					primary: {
						usedPercent: 98,
						resetAt: now + 27 * 24 * 60 * 60 * 1000,
						windowSeconds: 2592000,
					},
				},
			},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	await finishError(
		t,
		"anthropic",
		"claude-opus-4-8",
		"429 usage limit reached",
	);

	assert.ok(
		t.rec.setModels.some((target: string) => target.startsWith(`${revived}/`)),
		`the recovered account must be picked up; switches were ${JSON.stringify(t.rec.setModels)}`,
	);
});

test("an account the provider says is blocked is not tried, even while its meter shows headroom", async () => {
	const now = Date.now();
	const blocked = "openai-codex-account-2";
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
			[blocked]: {
				type: "oauth",
				access: "c-tok-2",
				refresh: "c-ref-2",
				accountId: "codex-2",
			},
			"openai-codex-account-3": {
				type: "oauth",
				access: "c-tok-3",
				refresh: "c-ref-3",
				accountId: "codex-3",
			},
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				[blocked]: {
					provider: blocked,
					family: "codex",
					fetchedAt: now,
					plan: "free",
					serviceable: false,
					primary: {
						usedPercent: 40,
						resetAt: now + 27 * 24 * 60 * 60 * 1000,
						windowSeconds: 2592000,
					},
				},
			},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	await finishError(
		t,
		"anthropic",
		"claude-opus-4-8",
		"429 usage limit reached",
	);

	assert.ok(
		!t.rec.setModels.some((target: string) => target.startsWith(`${blocked}/`)),
		`an account that already said no must be skipped; switches were ${JSON.stringify(t.rec.setModels)}`,
	);
	assert.ok(
		t.rec.setModels.some((target: string) =>
			target.startsWith("openai-codex-account-3/"),
		),
		`and the turn must land on an account that has not; switches were ${JSON.stringify(t.rec.setModels)}`,
	);
});

test("a provider verdict of 'usable' clears the recorded bench, it does not merely bypass it", async () => {
	const now = Date.now();
	const revived = "openai-codex-account-2";
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { showUsage: false },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: { [revived]: now + 6 * 60 * 60 * 1000 },
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageUntrustedUntilByProvider: { [revived]: now + 6 * 60 * 60 * 1000 },
			usageByProvider: {
				[revived]: {
					provider: revived,
					family: "codex",
					fetchedAt: now,
					plan: "free",
					serviceable: true,
					primary: {
						usedPercent: 98,
						resetAt: now + 27 * 24 * 60 * 60 * 1000,
						windowSeconds: 2592000,
					},
				},
			},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	await t.command("status");

	const state = t.readState();
	assert.ok(
		!(state.exhaustedUntilByProvider?.[revived] > Date.now()),
		`the bench must be lifted, not just ignored; state was ${JSON.stringify(state.exhaustedUntilByProvider)}`,
	);
	assert.ok(
		!(state.usageUntrustedUntilByProvider?.[revived] > Date.now()),
		`and the meter regains trust once the account itself confirms it; state was ${JSON.stringify(state.usageUntrustedUntilByProvider)}`,
	);
});


test("a managed family missing from a saved providerOrder still joins the rotation", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
			"kimi-coding": { type: "api_key", key: "kimi-key" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: {
			providerOrder: ["anthropic", "openai-codex", "cursor", "qwen", "ollama"],
		},
	});
	await t.fire("session_start");
	await t.command("status");

	const said = t.rec.notifies.join("\n");
	const rotation = /Rotation \(\d+\): ([^\n]*)/.exec(said)?.[1] ?? "";
	assert.match(
		rotation,
		/kimi-coding/,
		`a managed account must never be dropped by an older saved order; rotation was: ${rotation}`,
	);
	assert.match(
		rotation,
		/anthropic/,
		"and the user's own ordering is still respected",
	);
});

test("an account of a family missing from providerOrder is reachable by failover", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
			"kimi-coding": { type: "api_key", key: "kimi-key" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: {
			providerOrder: ["anthropic", "openai-codex", "cursor", "qwen", "ollama"],
		},
	});
	await t.fire("session_start");
	await finishError(
		t,
		"anthropic",
		"claude-opus-4-8",
		"429 usage limit reached",
	);

	assert.ok(
		t.rec.setModels.some((target: string) => target.startsWith("kimi-coding/")),
		`the work must reach it; switches were ${JSON.stringify(t.rec.setModels)}`,
	);
});

test("the footer says how many other accounts are ready, so 'switch to what?' has an answer", async () => {
	const now = Date.now();
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "c-tok-2",
				refresh: "c-ref-2",
				accountId: "codex-2",
			},
			"openai-codex-account-3": {
				type: "oauth",
				access: "c-tok-3",
				refresh: "c-ref-3",
				accountId: "codex-3",
			},
		},
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		config: { showUsage: true },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				"openai-codex-account-2": {
					provider: "openai-codex-account-2",
					family: "codex",
					fetchedAt: now,
					plan: "free",
					account: "someone@example.com",
					primary: { usedPercent: 40, resetAt: now + 3_600_000 },
				},
			},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");

	const footer = t.rec.statuses.at(-1)?.value ?? "";
	assert.match(footer, /someone/, `the footer must name the account in use; got: ${footer}`);
	assert.match(
		footer,
		/\+\d+ ready|\d+ ready|no spare/i,
		`and say whether anywhere else can take over; got: ${footer}`,
	);
});


const { refreshWithDiskRetry, refreshAndPersistWithStorageLock } = (await import("../index.ts")) as {
	refreshWithDiskRetry: (opts: {
		credentials: any;
		refresh: (credentials: any) => Promise<any>;
		storedRefresh: () => string | undefined;
	}) => Promise<any>;
	refreshAndPersistWithStorageLock: (opts: {
		provider: string;
		credentials: any;
		authStorage: any;
		readLatest: () => any;
		refresh: (credentials: any) => Promise<any>;
		isShadowed?: (stored: any) => boolean;
		persistShadowed?: (credential: any) => void;
		signal?: AbortSignal;
	}) => Promise<any>;
};

test("an invalid_grant is retried with the token another process just wrote", async () => {
	// external: Anthropic rotates refresh tokens and immediately invalidates the old one.
	const attempts: string[] = [];
	const result = await refreshWithDiskRetry({
		credentials: { type: "oauth", access: "old-access", refresh: "stale-refresh" },
		refresh: async (credentials: any) => {
			attempts.push(credentials.refresh);
			if (credentials.refresh === "stale-refresh")
				throw new Error(
					'HTTP request failed. status=400; body={"error": "invalid_grant", "error_description": "Refresh token not found or invalid"}',
				);
			return { access: "new-access", refresh: "newer-refresh", expires: 123 };
		},
		storedRefresh: () => "fresh-refresh-from-disk",
	});

	assert.deepEqual(
		attempts,
		["stale-refresh", "fresh-refresh-from-disk"],
		"the retry must use what is on disk now, not the credential it was handed",
	);
	assert.equal(result.access, "new-access", "and the refreshed token is what comes back");
});

test("Codex refresh_token_reused adopts the token another process just wrote", async () => {
	const attempts: string[] = [];
	const result = await refreshWithDiskRetry({
		credentials: { type: "oauth", access: "old-access", refresh: "stale-refresh" },
		refresh: async (credentials: any) => {
			attempts.push(credentials.refresh);
			if (credentials.refresh === "stale-refresh")
				throw new Error(
					'OpenAI Codex token refresh failed (401): {"error":{"code":"refresh_token_reused"}}',
				);
			return { access: "new-access", refresh: "newer-refresh", expires: 123 };
		},
		storedRefresh: () => "fresh-refresh-from-disk",
	});

	assert.deepEqual(attempts, ["stale-refresh", "fresh-refresh-from-disk"]);
	assert.equal(result.access, "new-access");
});

test("two storage instances serialize Codex refresh and make one network exchange", async () => {
	const { AuthStorage } = await import(new URL(
		"../node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js", import.meta.url).href);
	const root = mkdtempSync(join(tmpdir(), "codex-refresh-lock-"));
	const path = join(root, "auth.json");
	const provider = "openai-codex-account-3";
	const oldCredential = {
		type: "oauth",
		access: "old-access",
		refresh: "old-refresh",
		expires: 1,
		accountId: "account-3",
	};
	writeFileSync(path, JSON.stringify({ [provider]: oldCredential }));
	const firstStorage = AuthStorage.create(path);
	const secondStorage = AuthStorage.create(path);
	let exchanges = 0;
	let releaseFirst!: () => void;
	const firstEntered = new Promise<void>((resolve) => { releaseFirst = resolve; });
	let allowFirst!: () => void;
	const firstGate = new Promise<void>((resolve) => { allowFirst = resolve; });
	const refresh = async () => {
		exchanges++;
		if (exchanges === 1) {
			releaseFirst();
			await firstGate;
		}
		return {
			type: "oauth",
			access: "new-access",
			refresh: "new-refresh",
			expires: Date.now() + 86_400_000,
			accountId: "account-3",
		};
	};
	const readLatest = () => JSON.parse(readFileSync(path, "utf8"))[provider];

	try {
		const first = refreshAndPersistWithStorageLock({
			provider,
			credentials: oldCredential,
			authStorage: firstStorage,
			readLatest,
			refresh,
		});
		await firstEntered;
		const second = refreshAndPersistWithStorageLock({
			provider,
			credentials: oldCredential,
			authStorage: secondStorage,
			readLatest,
			refresh,
		});
		allowFirst();
		const [a, b] = await Promise.all([first, second]);

		assert.equal(exchanges, 1, "the second process must adopt the first process's result");
		assert.equal(a.refresh, "new-refresh");
		assert.equal(b.refresh, "new-refresh");
		assert.equal(readLatest().refresh, "new-refresh");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("two OS processes serialize a shadowed Codex refresh through the production sidecar", async () => {
	const root = mkdtempSync(join(tmpdir(), "codex-refresh-processes-"));
	const authPath = join(root, "auth.json");
	const sidecarPath = join(root, "pi-multi-account-proxy-oauth.json");
	const callsPath = join(root, "refresh-calls.log");
	const provider = "openai-codex-account-3";
	const placeholder = childFacingAuthEntryForSlot(provider)!;
	const oldCredential = {
		type: "oauth", access: "old-access", refresh: "old-refresh", expires: 1,
	};
	writeFileSync(authPath, JSON.stringify({
		[provider]: placeholder,
		unrelated: { type: "api_key", key: "keep" },
	}));
	writeFileSync(sidecarPath, JSON.stringify({ [provider]: oldCredential }));
	const indexUrl = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "../index.ts")).href;
	const authStorageUrl = pathToFileURL(join(
		dirname(fileURLToPath(import.meta.url)),
		"../node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js",
	)).href;
	const slotAuthUrl = pathToFileURL(join(
		dirname(fileURLToPath(import.meta.url)), "../slot-proxy-auth.ts",
	)).href;
	const script = `
		import { appendFileSync } from "node:fs";
		import { setTimeout as sleep } from "node:timers/promises";
		import { AuthStorage } from ${JSON.stringify(authStorageUrl)};
		import {
			readProxyOAuthSidecar,
			refreshAndPersistWithStorageLock,
			writeProxyOAuthSidecar,
		} from ${JSON.stringify(indexUrl)};
		import { isChildFacingPlaceholderForSlot } from ${JSON.stringify(slotAuthUrl)};
		const provider = ${JSON.stringify(provider)};
		const original = ${JSON.stringify(oldCredential)};
		const result = await refreshAndPersistWithStorageLock({
			provider,
			credentials: original,
			authStorage: AuthStorage.create(${JSON.stringify(authPath)}),
			readLatest: () => readProxyOAuthSidecar()[provider],
			refresh: async (current) => {
				appendFileSync(${JSON.stringify(callsPath)}, "exchange\\n");
				await sleep(150);
				return { ...current, access: "new-access", refresh: "new-refresh", expires: 4102444800000 };
			},
			isShadowed: (stored) => isChildFacingPlaceholderForSlot(stored, provider),
			persistShadowed: (credential) => writeProxyOAuthSidecar({
				...readProxyOAuthSidecar(), [provider]: credential,
			}),
		});
		if (result.refresh !== "new-refresh") process.exitCode = 2;
	`;
	const runChild = () =>
		new Promise<void>((resolve, reject) => {
			const child = spawn(process.execPath, ["--input-type=module", "--eval", script], {
				cwd: dirname(fileURLToPath(import.meta.url)),
				env: { ...process.env, PI_CODING_AGENT_DIR: root },
				stdio: ["ignore", "pipe", "pipe"],
			});
			let stderr = "";
			child.stderr.on("data", (chunk) => { stderr += String(chunk); });
			child.on("error", reject);
			child.on("exit", (code) =>
				code === 0 ? resolve() : reject(new Error(`refresh child exited ${code}: ${stderr}`)),
			);
		});

	try {
		await Promise.all([runChild(), runChild()]);
		const calls = readFileSync(callsPath, "utf8").trim().split("\n").filter(Boolean);
		assert.equal(calls.length, 1, "only one process may exchange the one-use token");
		const auth = JSON.parse(readFileSync(authPath, "utf8"));
		const sidecar = JSON.parse(readFileSync(sidecarPath, "utf8"));
		assert.deepEqual(auth[provider], placeholder, "OAuth must remain hidden from children");
		assert.equal(auth.unrelated.key, "keep");
		assert.equal(sidecar[provider].refresh, "new-refresh");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a shadowed Codex slot updates the sidecar without exposing OAuth in auth.json", async () => {
	const { AuthStorage } = await import(new URL(
		"../node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js", import.meta.url).href);
	const root = mkdtempSync(join(tmpdir(), "codex-shadow-refresh-"));
	const authPath = join(root, "auth.json");
	const sidecarPath = join(root, "sidecar.json");
	const provider = "openai-codex-account-3";
	const placeholder = { type: "api_key", key: "placeholder" };
	const oldCredential = {
		type: "oauth", access: "old-access", refresh: "old-refresh", expires: 1,
	};
	writeFileSync(authPath, JSON.stringify({ [provider]: placeholder, unrelated: { type: "api_key", key: "keep" } }));
	writeFileSync(sidecarPath, JSON.stringify({ [provider]: oldCredential }));
	const storage = AuthStorage.create(authPath);

	try {
		const result = await refreshAndPersistWithStorageLock({
			provider,
			credentials: oldCredential,
			authStorage: storage,
			readLatest: () => JSON.parse(readFileSync(sidecarPath, "utf8"))[provider],
			refresh: async () => ({
				type: "oauth", access: "new-access", refresh: "new-refresh", expires: Date.now() + 86_400_000,
			}),
			isShadowed: (stored) => stored?.type === "api_key",
			persistShadowed: (credential) => {
				const sidecar = JSON.parse(readFileSync(sidecarPath, "utf8"));
				writeFileSync(sidecarPath, JSON.stringify({ ...sidecar, [provider]: credential }));
			},
		});

		const auth = JSON.parse(readFileSync(authPath, "utf8"));
		const sidecar = JSON.parse(readFileSync(sidecarPath, "utf8"));
		assert.deepEqual(auth[provider], placeholder);
		assert.equal(auth.unrelated.key, "keep");
		assert.equal(sidecar[provider].refresh, "new-refresh");
		assert.equal(result.refresh, "new-refresh");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a genuinely revoked token is not retried in a loop", async () => {
	let calls = 0;
	await assert.rejects(
		refreshWithDiskRetry({
			credentials: { type: "oauth", access: "a", refresh: "same-refresh" },
			refresh: async () => {
				calls++;
				throw new Error('status=400; body={"error": "invalid_grant"}');
			},
			storedRefresh: () => "same-refresh",
		}),
		/invalid_grant/,
	);
	assert.equal(calls, 1, "one attempt, because a second would send the identical token");
});

test("a network failure is not mistaken for a revoked token", async () => {
	let calls = 0;
	await assert.rejects(
		refreshWithDiskRetry({
			credentials: { type: "oauth", access: "a", refresh: "r" },
			refresh: async () => {
				calls++;
				throw new Error("fetch failed: ETIMEDOUT");
			},
			storedRefresh: () => "different-token-on-disk",
		}),
		/ETIMEDOUT/,
	);
	assert.equal(calls, 1, "a transient error is not a reason to burn the disk token");
});

test("a revoked Claude login explains what revoked it, not just 'run /login'", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	await finishError(
		t,
		"anthropic",
		"claude-opus-4-8",
		'OAuth refresh failed: status=400; body={"error": "invalid_grant", "error_description": "Refresh token not found or invalid"}',
	);

	const said = t.rec.notifies.join("\n");
	assert.match(said, /anthropic/, "it must name the slot");
	assert.match(
		said,
		/same account|another (tool|app|client)|signed in|elsewhere/i,
		`and name the cause, so re-logging in is not the only idea on offer; said: ${said}`,
	);
});

test("'best' switches straight to an account that can work right now", async () => {
	const now = Date.now();
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "c-tok-2",
				refresh: "c-ref-2",
				accountId: "codex-2",
			},
			"kimi-coding": { type: "api_key", key: "kimi-key" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {
				anthropic: now + 6 * 60 * 60 * 1000,
				"openai-codex-account-2": now + 6 * 60 * 60 * 1000,
			},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				"openai-codex-account-2": {
					provider: "openai-codex-account-2",
					family: "codex",
					fetchedAt: now,
					plan: "free",
					serviceable: false,
					primary: { usedPercent: 100, resetAt: now + 27 * 86_400_000 },
				},
			},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	t.setCurrent("anthropic", "claude-opus-4-8");
	t.rec.setModels.length = 0;
	await t.command("best");

	assert.equal(
		t.rec.setModels.length,
		1,
		`one decisive switch, not a walk through the ring; switches: ${JSON.stringify(t.rec.setModels)}`,
	);
	assert.ok(
		t.rec.setModels[0].startsWith("kimi-coding/"),
		`it must land on the one account that can serve work; switches: ${JSON.stringify(t.rec.setModels)}`,
	);
	assert.equal(t.ctx.model.provider, "kimi-coding");
});

test("'best' says so plainly when nothing can work", async () => {
	const now = Date.now();
	const t = setup({
		accounts: { anthropic: { type: "oauth", access: "a", refresh: "r" } },
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: { anthropic: now + 6 * 60 * 60 * 1000 },
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	t.rec.notifies.length = 0;
	await t.command("best");

	const said = t.rec.notifies.join("\n");
	assert.match(
		said,
		/pi-multi-account:.*(no account|nothing|none)/i,
		`it must answer rather than do nothing silently; said: ${said}`,
	);
	assert.doesNotMatch(
		said,
		/unknown command|usage:/i,
		`and the command must exist; said: ${said}`,
	);
});

test("an account we cannot cheaply re-probe is not re-tried every ten minutes", async () => {
	const t = setup({
		accounts: {
			"kimi-coding": { type: "api_key", key: "kimi-key" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "c-tok-2",
				refresh: "c-ref-2",
				accountId: "codex-2",
			},
		},
		current: { provider: "kimi-coding", id: "k3" },
		config: { maxRecheckIntervalMs: 600_000, cooldownMs: 21_600_000 },
	});
	await t.fire("session_start");
	await finishError(
		t,
		"kimi-coding",
		"k3",
		'403 {"error":{"message":"You\'ve reached your usage limit for this billing cycle. Your quota will be refreshed in the next cycle.","type":"access_terminated_error"}}',
	);

	const until = t.readState().exhaustedUntilByProvider?.["kimi-coding"] ?? 0;
	const minutes = Math.round((until - Date.now()) / 60_000);
	assert.ok(
		minutes > 30,
		`an account that can only be re-probed by spending a user turn must rest longer than the ceiling; got ${minutes}m`,
	);
});

test("an account with a usage endpoint still honours the recheck ceiling", async () => {
	const t = setup({
		accounts: {
			"openai-codex-account-2": {
				type: "oauth",
				access: "c-tok-2",
				refresh: "c-ref-2",
				accountId: "codex-2",
			},
			"openai-codex-account-3": {
				type: "oauth",
				access: "c-tok-3",
				refresh: "c-ref-3",
				accountId: "codex-3",
			},
		},
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		config: { maxRecheckIntervalMs: 600_000, cooldownMs: 21_600_000 },
	});
	await t.fire("session_start");
	await finishError(
		t,
		"openai-codex-account-2",
		"gpt-5.5",
		"You have hit your ChatGPT usage limit. Try again in ~40000 min.",
	);

	const until = t.readState().exhaustedUntilByProvider?.["openai-codex-account-2"] ?? 0;
	const minutes = Math.round((until - Date.now()) / 60_000);
	assert.ok(
		minutes <= 11,
		`a cheaply re-probed account must still come back at the ceiling; got ${minutes}m`,
	);
});

test("an account whose usage probe was already contradicted rests for the stated horizon, not the recheck ceiling", async () => {
	const now = Date.now();
	const t = setup({
		accounts: {
			"openai-codex-account-2": { type: "oauth", access: "c-tok-2", refresh: "c-ref-2", accountId: "codex-2" },
			"openai-codex-account-3": { type: "oauth", access: "c-tok-3", refresh: "c-ref-3", accountId: "codex-3" },
		},
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		config: { maxRecheckIntervalMs: 600_000, cooldownMs: 21_600_000 },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageUntrustedUntilByProvider: { "openai-codex-account-2": now + 60 * 60_000 },
		},
	});
	await t.fire("session_start");
	await finishError(
		t,
		"openai-codex-account-2",
		"gpt-5.5",
		"You have hit your ChatGPT usage limit. Try again in ~40000 min.",
	);

	const until = t.readState().exhaustedUntilByProvider?.["openai-codex-account-2"] ?? 0;
	const minutes = Math.round((until - Date.now()) / 60_000);
	assert.ok(
		minutes > 30,
		`a probe the server already contradicted cannot bring the account back every 10 min; got ${minutes}m`,
	);
});

test("accounts refresh fetches GLM CN API-key quota even with the footer disabled", async () => {
	const t = setup({ accounts: { "zai-coding-cn": { type: "api_key", key: "cn-fixture-key" } },
		current: { provider: "zai-coding-cn", id: "glm-test" }, config: { showUsage: false } });
	const originalFetch = globalThis.fetch;
	let calls = 0;
	globalThis.fetch = (async (url: any, options: any) => {
		assert.equal(String(url), ZAI_CODING_CN_USAGE_URL);
		assert.equal(new Headers(options.headers).get("Authorization"), "cn-fixture-key");
		calls++;
		return Response.json({ data: { level: "pro", limits: [
			{ type: "CREDIT_LIMIT", unit: 3, number: 5, percentage: 25, nextResetTime: Date.now() + 3_600_000 },
		] } });
	}) as typeof fetch;
	try {
		await t.fire("session_start");
		await t.command("accounts refresh");
		assert.ok(calls > 0);
		assert.ok(t.rec.notifies.some((text) => text.includes("75%")), t.rec.notifies.join("\n"));
		assert.deepEqual(t.rec.setModels, []);
	} finally { await t.fire("session_shutdown"); globalThis.fetch = originalFetch; }
});

test("xAI cooldowns honour the cheap usage-probe recheck ceiling", async () => {
	const t = setup({
		accounts: {
			xai: {
				type: "oauth",
				access: xaiAccessToken("xai-user-123"),
				refresh: "xai-refresh",
			},
			anthropic: { type: "oauth", access: "a", refresh: "r" },
		},
		current: { provider: "xai", id: "grok-4.6" },
		config: { maxRecheckIntervalMs: 600_000, cooldownMs: 21_600_000 },
	});
	await t.fire("session_start");
	await finishError(
		t,
		"xai",
		"grok-4.6",
		"You have reached your usage limit. Try again in ~40000 min.",
	);

	const until = t.readState().exhaustedUntilByProvider?.xai ?? 0;
	const minutes = Math.round((until - Date.now()) / 60_000);
	assert.ok(
		minutes <= 11,
		`xAI can be re-probed without spending a user turn; got ${minutes}m`,
	);
});

test("an xAI API key is not treated as a cheap subscription usage probe", async () => {
	const t = setup({
		accounts: {
			xai: { type: "api_key", key: "xai-test-key" },
			anthropic: { type: "oauth", access: "a", refresh: "r" },
		},
		current: { provider: "xai", id: "grok-4.6" },
		config: { maxRecheckIntervalMs: 600_000, cooldownMs: 21_600_000 },
	});
	await t.fire("session_start");
	await finishError(
		t,
		"xai",
		"grok-4.6",
		"You have reached your usage limit. Try again in ~40000 min.",
	);

	const until = t.readState().exhaustedUntilByProvider?.xai ?? 0;
	const minutes = Math.round((until - Date.now()) / 60_000);
	assert.ok(
		minutes > 30,
		`an xAI API key cannot be re-probed without spending a user turn; got ${minutes}m`,
	);
});

test("switch accepts the name people actually type", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "r" },
			"kimi-coding": { type: "api_key", key: "kimi-key" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	t.rec.setModels.length = 0;
	await t.command("switch kimi");

	assert.ok(
		t.rec.setModels.some((target: string) => target.startsWith("kimi-coding/")),
		`a short name must resolve; switches: ${JSON.stringify(t.rec.setModels)}, said: ${t.rec.notifies.join(" | ")}`,
	);
});

test("an ambiguous short name is refused with the options, not guessed", async () => {
	const t = setup({
		accounts: {
			"openai-codex-account-2": {
				type: "oauth",
				access: "c2",
				refresh: "r2",
				accountId: "codex-2",
			},
			"openai-codex-account-3": {
				type: "oauth",
				access: "c3",
				refresh: "r3",
				accountId: "codex-3",
			},
		},
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
	});
	await t.fire("session_start");
	t.rec.notifies.length = 0;
	await t.command("switch codex");

	const said = t.rec.notifies.join("\n");
	assert.match(said, /openai-codex-account-2/, `it must list the candidates; said: ${said}`);
	assert.match(said, /openai-codex-account-3/, `both of them; said: ${said}`);
});

test("an exact id still wins over any prefix match", async () => {
	const t = setup({
		accounts: {
			ollama: { type: "api_key", key: "k1" },
			"ollama-account-2": { type: "api_key", key: "k2" },
			anthropic: { type: "oauth", access: "a", refresh: "r" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	t.rec.setModels.length = 0;
	await t.command("switch ollama");

	assert.ok(
		t.rec.setModels.some((target: string) => target.startsWith("ollama/")),
		`the exact id must win; switches: ${JSON.stringify(t.rec.setModels)}`,
	);
});

test("a confirmed-available account outranks one whose state is merely unknown", async () => {
	const now = Date.now();
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "r" },
			"kimi-coding": { type: "api_key", key: "kimi-key" },
			"openai-codex-account-7": {
				type: "oauth",
				access: "c7",
				refresh: "r7",
				accountId: "codex-7",
			},
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { providerOrder: ["anthropic", "kimi-coding", "openai-codex"] },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				"openai-codex-account-7": {
					provider: "openai-codex-account-7",
					family: "codex",
					fetchedAt: now,
					plan: "free",
					serviceable: true,
					primary: { usedPercent: 90, resetAt: now + 86_400_000 },
				},
			},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	t.setCurrent("anthropic", "claude-opus-4-8");
	t.rec.setModels.length = 0;
	await t.command("best");

	assert.ok(
		t.rec.setModels.some((m: string) => m.startsWith("openai-codex-account-7/")),
		`the confirmed account must win; switches: ${JSON.stringify(t.rec.setModels)}`,
	);
});

test("when nothing is confirmed, best says the choice is a guess", async () => {
	const now = Date.now();
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "r" },
			"kimi-coding": { type: "api_key", key: "kimi-key" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: { anthropic: now + 3_600_000 },
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			lastSwitches: [],
		},
	});
	await t.fire("session_start");
	t.setCurrent("anthropic", "claude-opus-4-8");
	t.rec.notifies.length = 0;
	await t.command("best");

	const said = t.rec.notifies.join("\n");
	assert.match(
		said,
		/not confirmed|cannot be checked|unverified|no quota/i,
		`it must not present a guess as a verified choice; said: ${said}`,
	);
});


test("a refreshed credential is persisted through pi 0.84's AuthStorage, which has no set()", async () => {
	installCursorProvider();
	const t = setup({
		accounts: {
			cursor: { type: "oauth", access: "stale", refresh: "live-refresh" },
			anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
		},
		config: { includeCursor: true },
		current: { provider: "cursor", id: "cursor-grok-4.6" },
		hostAuthStorage: "pi-0.84",
	});
	await t.fire("session_start");
	await finishError(
		t,
		"cursor",
		"cursor-grok-4.6",
		"Your authentication token has been invalidated. Please try signing in again.",
	);

	const childFacing = JSON.parse(readFileSync(AUTH, "utf8")).cursor;
	assert.equal(childFacing.type, "api_key");
	assert.equal(childFacing.key, "cursor-proxy");
	const sidecar = JSON.parse(
		readFileSync(join(AGENT_DIR, "pi-multi-account-proxy-oauth.json"), "utf8"),
	).cursor;
	assert.equal(
		sidecar.refresh,
		"rotated-refresh:live-refresh",
		"the rotated refresh token must reach the parent sidecar — the old one is already dead server-side",
	);
	assert.equal(sidecar.access, "rotated-access:live-refresh");
	assert.ok(
		!t.readState().invalidatedByProvider?.cursor,
		"a successful refresh is not a dead account",
	);
	assert.deepEqual(
		t.rec.setModels,
		[],
		"and a successful refresh stays on the same account",
	);
	uninstallCursorProvider();
});

test("with nowhere to persist, the token is never rotated in the first place", async () => {
	assert.equal(
		canPersistRefreshedCredentials({ read: async () => undefined }, () => false),
		false,
		"read-only storage plus an unwritable auth.json means no refresh may be attempted",
	);
	assert.equal(
		canPersistRefreshedCredentials({ modify: async () => {} }, () => false),
		true,
		"pi 0.84's modify() is a persistence path",
	);
	assert.equal(
		canPersistRefreshedCredentials({ set: () => {} }, () => false),
		true,
		"and so is the older set()",
	);
	assert.equal(
		canPersistRefreshedCredentials(undefined, () => true),
		true,
		"no AuthStorage at all still leaves our own writable auth.json",
	);
});

test("persistence falls through modify -> set -> auth.json instead of dropping the token", async () => {
	const credential = { type: "oauth", access: "new", refresh: "new-refresh" };

	const modified: any[] = [];
	assert.equal(
		await persistRefreshedCredentials(
			{
				modify: async (provider: string, fn: (current: any) => any) => {
					modified.push({ provider, next: await fn(undefined) });
				},
				set: () => assert.fail("modify succeeded; set must not be called"),
			},
			"anthropic",
			credential,
		),
		true,
	);
	assert.deepEqual(modified, [{ provider: "anthropic", next: credential }]);

	const setCalls: any[] = [];
	assert.equal(
		await persistRefreshedCredentials(
			{
				modify: async () => {
					throw new Error("Read-only credential storage cannot modify auth.json");
				},
				set: (provider: string, value: any) => setCalls.push({ provider, value }),
			},
			"anthropic",
			credential,
		),
		true,
	);
	assert.deepEqual(setCalls, [{ provider: "anthropic", value: credential }]);

	let written: any;
	assert.equal(
		await persistRefreshedCredentials({ reload: () => {} }, "anthropic", credential, {
			read: () => ({ "openai-codex": { type: "oauth", access: "keep" } }),
			write: (data) => {
				written = data;
			},
		}),
		true,
	);
	assert.deepEqual(written, {
		"openai-codex": { type: "oauth", access: "keep" },
		anthropic: credential,
	});

	assert.equal(
		await persistRefreshedCredentials({}, "anthropic", credential, {
			read: () => ({}),
			write: () => {
				throw new Error("EROFS");
			},
		}),
		false,
	);
});

test("a forced Cursor refresh loads the vendored provider, not the retired clone path", async () => {
	installCursorProvider();
	const t = setup({
		accounts: {
			cursor: { type: "oauth", access: "stale", refresh: "cursor-refresh-token" },
			anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
		},
		config: { includeCursor: true },
		current: { provider: "cursor", id: "cursor-grok-4.6" },
		hostAuthStorage: "pi-0.84",
	});
	await t.fire("session_start");
	await finishError(
		t,
		"cursor",
		"cursor-grok-4.6",
		"Your authentication token has been invalidated. Please try signing in again.",
	);
	assert.deepEqual(
		cursorRefreshCalls(),
		["cursor-refresh-token"],
		"the refresh must actually reach the vendored provider's auth module",
	);
	uninstallCursorProvider();
});


test("only-active never makes a model Pi knows on its own unresolvable", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "c2",
				refresh: "cr2",
				accountId: "codex-2",
			},
			zai: { type: "api_key", key: "sk-zai" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	await t.command("only-active on");

	const resolvable = (provider: string) =>
		t.ctx.modelRegistry
			.getAll()
			.some((model: { provider: string }) => model.provider === provider);

	assert.ok(
		resolvable("zai"),
		"a pinned zai/* model must still resolve while /model is narrowed",
	);
	assert.ok(
		resolvable("anthropic"),
		"and so must Pi's own anthropic provider, even though it is not the active one",
	);
	assert.ok(
		resolvable("openai-codex-account-2"),
		"account aliases also remain in the public Pi catalog",
	);
});

test("only-active never empties a public provider, including account aliases", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex-account-2": {
				type: "oauth",
				access: "c2",
				refresh: "cr2",
				accountId: "codex-2",
			},
			zai: { type: "api_key", key: "sk-zai" },
			openrouter: { type: "api_key", key: "sk-or" },
			ollama: { type: "api_key", key: "sk-ollama" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	await t.command("only-active on");
	const emptied = [
		...new Set(
			[...t.rec.registrations]
				.filter((r) => r.models === 0)
				.map((r) => r.provider),
		),
	];
	assert.deepEqual(
		emptied,
		[],
		`only-active emptied registered providers: ${emptied.join(", ")}`,
	);
});

test("a slot published into models.json is usable by a bare child, not just resolvable", async () => {
	installCursorProvider();
	const t = setup({
		accounts: { cursor: { type: "oauth", access: "c", refresh: "cr" } },
		config: { includeCursor: true },
	});
	await t.fire("session_start");
	await wait(20);
	const slot = JSON.parse(readFileSync(MODELS, "utf8")).providers?.cursor;
	assert.ok(slot, "the cursor slot must be provisioned into models.json");
	assert.equal(
		slot.apiKey,
		"cursor-proxy",
		"without a key Pi refuses the provider it can otherwise resolve",
	);
	assert.match(slot.baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
	uninstallCursorProvider();
});

test("the published placeholder is the one the vendored proxy actually accepts", async () => {
	const shared = readFileSync(
		join(dirname(fileURLToPath(import.meta.url)), "..", "cursor", "cursor-shared.ts"),
		"utf8",
	);
	assert.match(
		shared,
		/token === "cursor-proxy"/,
		"the vendored proxy must still recognise the placeholder we publish",
	);
});


function bigConversation(turns: number) {
	const messages: any[] = [
		{ role: "user", content: [{ type: "text", text: "продовжуй" }], timestamp: 1 },
	];
	for (let i = 0; i < turns; i++) {
		messages.push({
			role: "assistant",
			provider: "openai-codex",
			model: "gpt-5.6-sol",
			stopReason: "toolUse",
			timestamp: 1000 + i,
			content: [{ type: "toolCall", id: `call-${i}`, name: "read", arguments: { path: `f${i}.ts` } }],
		});
		messages.push({
			role: "toolResult",
			toolCallId: `call-${i}`,
			toolName: "read",
			isError: false,
			timestamp: 2000 + i,
			content: [{ type: "text", text: "x".repeat(20_000) }],
		});
	}
	return messages;
}

test("the context guard measures the request a context-owning extension actually sends", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-5-5" } });
	t.ctx.model.contextWindow = 1_000_000;
	const notices: string[] = [];
	t.ctx.ui.notify = (message: string) => notices.push(message);
	if (!piHasContextWithSystem(PI_HOST_VERSION)) {
		// external: Pi before 0.87 has no request-time phase after context.
		assert.ok(t.hasHandler("context"), `on Pi ${PI_HOST_VERSION} the guard must run in context`);
		assert.equal(t.hasHandler("context_with_system"), false, "no handler for a phase this host never emits");
		return;
	}
	assert.ok(t.hasHandler("context_with_system"), "on Pi 0.87+ the guard must run in context_with_system");
	const projected = [{ role: "system", content: "prompt" }, ...bigConversation(5)];
	t.prependHandler("context_with_system", () => ({ messages: projected }));

	const result = await t.fire("context", { messages: bigConversation(70) });

	assert.equal(result?.messages, projected, "the projected request goes out untouched");
	assert.deepEqual(notices.filter((n) => n.includes("context reached")), []);
});

test("the context guard trims a mid-run request instead of letting it overflow", async () => {
	const t = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" } });
	t.ctx.model.contextWindow = 272_000;
	t.ctx.getSystemPrompt = () => "s".repeat(24_000);

	const messages = bigConversation(50);
	const result = await t.fire("context", { messages });

	assert.ok(result?.messages, "the guard must rewrite the outgoing request");
	assert.equal(result.messages.length, messages.length, "no message may be dropped");
	const stubbed = result.messages.filter(
		(m: any) =>
			m.role === "toolResult" && String(m.content?.[0]?.text ?? "").includes("context-guard"),
	);
	assert.ok(stubbed.length > 0, "old tool output must be left out of the request");
	const last = result.messages[result.messages.length - 1];
	assert.equal(String(last.content[0].text).includes("context-guard"), false);
	assert.equal(messages[2].content[0].text.length, 20_000);
});

test("context guard preserves the serialized prefix until the outgoing request crosses the soft line again", async () => {
	const t = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" } });
	t.ctx.model.contextWindow = 272_000;
	t.ctx.getSystemPrompt = () => "s".repeat(24_000);
	const initial = bigConversation(50);
	const first = await t.fire("context", { messages: initial });
	assert.ok(first?.messages);
	for (let turns = 51; turns <= 54; turns++) {
		const result = await t.fire("context", { messages: bigConversation(turns) });
		assert.equal(JSON.stringify(result.messages.slice(0, initial.length)), JSON.stringify(first.messages),
			"small tool turns must not progressively rewrite the cached conversation prefix");
	}
	const grown = await t.fire("context", { messages: bigConversation(65) });
	assert.notEqual(JSON.stringify(grown.messages.slice(0, initial.length)), JSON.stringify(first.messages),
		"a genuinely full outgoing request still receives another bounded batch");
});

test("the context guard asks for a real summary only once the agent has settled", async () => {
	const t = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" } });
	t.ctx.model.contextWindow = 272_000;
	t.ctx.getSystemPrompt = () => "";

	await t.fire("context", { messages: bigConversation(50) });
	t.setIdle(false);
	await t.fire("agent_settled", {});
	assert.equal(t.rec.compacts.length, 0, "compaction must never be triggered mid-run");

	t.setIdle(true);
	await t.fire("agent_settled", {});
	assert.equal(t.rec.compacts.length, 1, "a settled boundary is where the summary belongs");

	await t.fire("session_compact", {});
	const afterCompaction = await t.fire("context", { messages: bigConversation(20) });
	assert.equal(afterCompaction, undefined, "stale elisions must not survive a summary");
	t.setIdle(true);
	await t.fire("agent_settled", {});
	assert.equal(t.rec.compacts.length, 1, "and it must not immediately ask again");
});

test("a context-guard compaction continues only after its completion callback", async () => {
	const t = setup({
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		compactSilent: true,
	});
	t.ctx.model.contextWindow = 272_000;
	t.ctx.getSystemPrompt = () => "";

	await t.fire("context", { messages: bigConversation(50) });
	t.setIdle(true);
	await t.fire("agent_settled", {});
	assert.equal(t.rec.compacts.length, 1);
	assert.equal(
		t.rec.sent.length,
		0,
		"a guard compaction must not start a new turn while the summary is still in flight",
	);

	const onComplete = t.rec.compacts[0].onComplete as
		| ((result: unknown) => void)
		| undefined;
	onComplete?.({ summary: "test summary" });
	assert.equal(t.rec.sent.length, 1, "the completion callback must wake the unfinished task");
	assert.equal(t.rec.sent[0].options?.deliverAs, "followUp");
	assert.match(t.rec.sent[0].prompt, /compacted automatically/i);
});

test("a context-guard continuation rejection is caught and releases recovery", async () => {
	const t = setup({
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		compactSilent: true,
		sendUserMessageRejects: 1,
	});
	t.ctx.model.contextWindow = 272_000;
	t.ctx.getSystemPrompt = () => "";

	await t.fire("context", { messages: bigConversation(50) });
	t.setIdle(true);
	await t.fire("agent_settled", {});
	const onComplete = t.rec.compacts[0].onComplete as (result: unknown) => void;
	const logStart = readDebugLog().length;
	onComplete({ summary: "test summary" });
	await wait(0);

	const dispatchLog = readDebugLog().slice(logStart);
	assert.ok(dispatchLog.some((event) => event.kind === "compaction_continue_failed"),
		"an asynchronously rejected dispatch must reach the failure handler");
	assert.ok(!dispatchLog.some((event) => event.kind === "compaction_continue"),
		"a rejected continuation must not be reported as queued");
	assert.ok(t.rec.notifies.some((notice) => /could not resume.*compaction/i.test(notice)),
		"the operator must see that the task did not resume");

	const failure = assistantError("openai-codex", "gpt-5.6-sol", "429 rate limit exceeded");
	await t.fire("message_end", { message: failure });
	assert.ok(t.rec.setModels.length > 0,
		"the failed compaction continuation must release its lease for later recovery");
});

test("a context-guard continuation cannot revive recovery after its turn ends", async () => {
	let releaseDispatch!: () => void;
	const dispatched = new Promise<void>((resolve) => { releaseDispatch = resolve; });
	const t = setup({
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		compactSilent: true,
		sendUserMessageBlocks: () => dispatched,
	});
	t.ctx.model.contextWindow = 272_000;
	t.ctx.getSystemPrompt = () => "";
	await t.fire("context", { messages: bigConversation(50) });
	t.setIdle(true);
	await t.fire("agent_settled", {});
	const onComplete = t.rec.compacts[0].onComplete as (result: unknown) => void;
	onComplete({ summary: "test summary" });
	assert.equal(t.rec.sent.length, 1);

	await t.fire("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
	releaseDispatch();
	await wait(0);
	await t.fire("message_end", {
		message: assistantError("openai-codex", "gpt-5.6-sol", "429 rate limit exceeded"),
	});
	assert.ok(t.rec.setModels.length > 0,
		"a settled dispatch must not retain a stale lease that blocks the next recovery");
});

test("a context-guard policy refusal cannot auto-continue or start another compaction", async () => {
	const t = setup({
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		compactSilent: true,
	});
	t.ctx.model.contextWindow = 272_000;
	t.ctx.getSystemPrompt = () => "";

	await t.fire("context", { messages: bigConversation(50) });
	t.setIdle(true);
	await t.fire("agent_settled", {});
	const onError = t.rec.compacts[0].onError as
		| ((error: Error) => void)
		| undefined;
	assert.ok(onError, "the context guard must expose its compaction failure callback");
	onError(new Error("Request rejected by the provider's content safety policy"));
	await wait(0);

	assert.equal(
		t.rec.sent.length,
		0,
		"a policy refusal must not queue the context-guard continuation",
	);
	const stoppedRecovery = t.rec.recoveryEvents.find((event: any) => event.phase === "stopped");
	assert.ok(stoppedRecovery, "the registered compaction handler must emit a stopped recovery event");
	assert.match(
		stoppedRecovery.incidentId,
		/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
	);
	assert.equal(stoppedRecovery.category, "policy_refusal");
	assert.equal(stoppedRecovery.sessionId, "test-session");
	assert.ok(t.rec.recoveryEvents.every((event: any) => event.incidentId === stoppedRecovery.incidentId));
	const automaticCompaction = await t.fire("session_before_compact", {
		reason: "threshold",
		preparation: {
			messagesToSummarize: [],
			firstKeptEntryId: "e1",
			tokensBefore: 250_000,
		},
		signal: { aborted: false },
	});
	assert.equal(automaticCompaction?.cancel, true, "the refusal must stop automatic compaction");

	const manualCompaction = await t.fire("session_before_compact", {
		reason: "manual",
		preparation: {
			messagesToSummarize: [],
			firstKeptEntryId: "e1",
			tokensBefore: 250_000,
		},
		signal: { aborted: false },
	});
	assert.equal(manualCompaction, undefined, "a deliberate manual compaction remains available");
});

test("nested provider failure during awaited failover continuation retains its root lease", async () => {
	let releaseContinuation!: () => void;
	let markContinuationStarted!: () => void;
	const continuationGate = new Promise<void>((resolve) => {
		releaseContinuation = resolve;
	});
	const continuationStarted = new Promise<void>((resolve) => {
		markContinuationStarted = resolve;
	});
	const t = setup({
		accounts: {
			...TWO_ACCOUNTS,
			"anthropic-account-2": { type: "oauth", access: "a-tok-3", refresh: "a-ref-3" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		continueBlocks: async () => {
			markContinuationStarted();
			await continuationGate;
		},
	});
	const firstFailure = assistantError("anthropic", "claude-opus-4-8", "429 rate limit exceeded");
	await t.fire("after_provider_response", { status: 429, headers: {} });
	await t.fire("message_end", { message: firstFailure });
	const incidentId = t.rec.recoveryEvents[0]?.incidentId;
	assert.ok(incidentId, "the initial failover must own a root incident");
	assert.notEqual(t.ctx.model.provider, "anthropic");

	t.setIdle(true);
	const agentEnding = t.fire("agent_end", { messages: [firstFailure] });
	await continuationStarted;
	const providerB = t.ctx.model.provider;
	const modelB = t.ctx.model.id;
	const secondFailure = assistantError(providerB, modelB, "429 rate limit exceeded");
	await t.fire("after_provider_response", { status: 429, headers: {} });
	await t.fire("message_end", { message: secondFailure });

	assert.notEqual(
		t.ctx.model.provider,
		providerB,
		"the nested quota must still route to a third ready account while continuation is awaited",
	);
	assert.ok(
		t.rec.recoveryEvents.some(
			(event: any) => event.incidentId === incidentId && event.provider === providerB,
		),
		"the nested provider failure must join the still-active root instead of being suppressed",
	);
	assert.deepEqual(
		t.rec.recoveryEvents.filter((event: any) => event.phase === "started").map((event: any) => event.incidentId),
		[incidentId],
		"nested failover must not start a competing root",
	);

	releaseContinuation();
	await agentEnding;
});

test("provider policy refusal stops failover until genuine user input", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" } });
	const refusal = assistantError(
		"anthropic",
		"claude-opus-4-8",
		"Request rejected by the provider's content safety policy",
	);
	await t.fire("message_end", { message: refusal });
	assert.equal(t.rec.aborts, 1, "the policy refusal must abort Pi's native retry signal");
	assert.equal(t.ctx.signal.aborted, true, "the host-visible turn signal must be disarmed");
	assert.deepEqual(t.rec.setModels, [], "a provider policy refusal must not route to a ready account");
	assert.equal(t.rec.recoveryEvents.at(-1)?.category, "policy_refusal");
	assert.equal(t.rec.recoveryEvents.at(-1)?.sessionId, "test-session");

	await t.fire("input", { type: "input", text: "synthetic recovery", source: "extension" });
	const quotaError = assistantError(
		"anthropic",
		"claude-opus-4-8",
		"429 rate limit exceeded",
	);
	await t.fire("message_end", { message: quotaError });
	assert.deepEqual(t.rec.setModels, [], "extension-owned input must not reset the refusal latch");

	await t.input("Retry the request");
	t.ctx.signal.aborted = false;
	await t.fire("message_end", {
		message: assistantError("anthropic", "claude-opus-4-8", "429 rate limit exceeded"),
	});
	assert.ok(t.rec.setModels.length > 0, "genuine user input must re-enable automatic recovery");
});

test("continueAfterCompaction also opts out of context-guard wake", async () => {
	const t = setup({
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		compactSilent: true,
		config: { continueAfterCompaction: false },
	});
	t.ctx.model.contextWindow = 272_000;
	t.ctx.getSystemPrompt = () => "";

	await t.fire("context", { messages: bigConversation(50) });
	t.setIdle(true);
	await t.fire("agent_settled", {});
	const onComplete = t.rec.compacts[0].onComplete as
		| ((result: unknown) => void)
		| undefined;
	onComplete?.({ summary: "test summary" });
	assert.equal(t.rec.sent.length, 0, "explicit opt-out must not start a new turn");
});

test("the context guard stands down when the model's window is unknown", async () => {
	const t = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" } });
	const messages = bigConversation(50);
	const result = await t.fire("context", { messages });
	assert.equal(result, undefined, "no window ⇒ no opinion, never a guess");
	t.setIdle(true);
	await t.fire("agent_settled", {});
	assert.equal(t.rec.compacts.length, 0);
});

test("the context guard leaves an ordinary conversation completely alone", async () => {
	const t = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" } });
	t.ctx.model.contextWindow = 272_000;
	t.ctx.getSystemPrompt = () => "s".repeat(24_000);
	const result = await t.fire("context", { messages: bigConversation(2) });
	assert.equal(result, undefined);
	t.setIdle(true);
	await t.fire("agent_settled", {});
	assert.equal(t.rec.compacts.length, 0);
});


test("the context guard reports itself when the host stops calling the pre-request hook", async () => {
	const t = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" } });
	t.ctx.model.contextWindow = 272_000;
	const usage = { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110 };
	for (let i = 0; i < 6; i++) {
		await t.fire("message_end", {
			message: {
				role: "assistant",
				provider: "openai-codex",
				model: "gpt-5.6-sol",
				stopReason: "stop",
				timestamp: 5000 + i,
				content: [{ type: "text", text: "ok" }],
				usage,
			},
		});
	}
	const warning = t.rec.notifies.find((n: string) => n.includes("context guard is NOT running"));
	assert.ok(warning, `expected a warning, got: ${JSON.stringify(t.rec.notifies)}`);
	assert.equal(
		t.rec.notifies.filter((n: string) => n.includes("context guard is NOT running")).length,
		1,
	);
});

test("the context guard says so when it has no window to measure against", async () => {
	const t = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" } });
	const usage = { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110 };
	for (let i = 0; i < 6; i++) {
		await t.fire("context", { messages: bigConversation(1) });
		await t.fire("message_end", {
			message: {
				role: "assistant",
				provider: "openai-codex",
				model: "gpt-5.6-sol",
				stopReason: "stop",
				timestamp: 6000 + i,
				content: [{ type: "text", text: "ok" }],
				usage,
			},
		});
	}
	assert.ok(
		t.rec.notifies.some((n: string) => n.includes("standing down")),
		`expected a stand-down warning, got: ${JSON.stringify(t.rec.notifies)}`,
	);
	assert.equal(
		t.rec.notifies.some((n: string) => n.includes("context guard is NOT running")),
		false,
		"the hook is alive here — only the window is missing",
	);
});

test("a healthy guarded session says nothing at all", async () => {
	const t = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" } });
	t.ctx.model.contextWindow = 272_000;
	t.ctx.getSystemPrompt = () => "";
	const usage = { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110 };
	for (let i = 0; i < 6; i++) {
		await t.fire("context", { messages: bigConversation(1) });
		await t.fire("message_end", {
			message: {
				role: "assistant",
				provider: "openai-codex",
				model: "gpt-5.6-sol",
				stopReason: "stop",
				timestamp: 7000 + i,
				content: [{ type: "text", text: "ok" }],
				usage,
			},
		});
	}
	assert.equal(
		t.rec.notifies.some((n: string) => n.includes("context guard")),
		false,
		`a working guard must be silent; got: ${JSON.stringify(t.rec.notifies)}`,
	);
});


// external: Pi emits session_compact during a live run loop.
async function fireCompact(t: ReturnType<typeof setup>, over: Record<string, unknown> = {}) {
	t.setIdle(false);
	return t.fire("session_compact", {
		compactionEntry: { type: "compaction", summary: "s", firstKeptEntryId: "e1" },
		fromExtension: false,
		reason: "threshold",
		willRetry: false,
		...over,
	});
}

const continuations = (t: ReturnType<typeof setup>) =>
	t.rec.customMessages.filter(
		(m) => m.message?.customType === "multi-account:continue-after-compaction",
	);

test("an automatic compaction carries the task on when explicitly enabled", async () => {
	const t = setup({
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		config: { continueAfterCompaction: true },
	});
	await t.fire("agent_start");
	await fireCompact(t);

	const queued = continuations(t);
	assert.equal(queued.length, 1, "exactly one follow-up may be queued");
	assert.equal(queued[0].options?.deliverAs, "followUp");
	assert.equal(queued[0].message.display, true, "the user must be able to see why it carried on");
	const text = String(queued[0].message.content);
	assert.match(text, /compacted/i);
	assert.match(text, /really is finished/i);
	assert.match(text, /[Dd]o not restart/);
});

test("an automatic compaction continuation stays inside the current recovery chain", async () => {
	const t = setup({
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		config: { maxAutoContinuesPerPrompt: 1, continueAfterCompaction: true },
	});
	await t.fire("agent_start");
	await fireCompact(t);
	assert.equal(continuations(t).length, 1);

	// external: Pi starts queued custom follow-up without an input event.
	await t.fire("before_agent_start", {});
	await fireCompact(t);
	assert.equal(
		continuations(t).length,
		1,
		"the first continuation spent the one-hop budget; compaction must not reset it",
	);
});

test("it stays out of the way when Pi is already continuing the turn itself", async () => {
	const t = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" } });
	await t.fire("agent_start");
	// external: Pi continues automatically after overflow compaction.
	await fireCompact(t, { reason: "overflow", willRetry: true });
	assert.equal(continuations(t).length, 0, "a second queued message would double the turn");
});

test("a manual /compact is a deliberate pause and is never resumed", async () => {
	const t = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" } });
	await t.fire("agent_start");
	await fireCompact(t, { reason: "manual" });
	assert.equal(continuations(t).length, 0);
});

test("nothing is queued once the session is idle", async () => {
	const t = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" } });
	await t.fire("agent_start");
	t.setIdle(true);
	await t.fire("session_compact", {
		compactionEntry: { type: "compaction", summary: "s", firstKeptEntryId: "e1" },
		reason: "threshold",
		willRetry: false,
	});
	assert.equal(continuations(t).length, 0);
});

test("pressing Esc stops the work; a compaction must not undo that", async () => {
	const t = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" } });
	await t.fire("agent_start");
	const aborted = {
		role: "assistant",
		provider: "openai-codex",
		model: "gpt-5.6-sol",
		stopReason: "aborted",
		timestamp: messageTimestamp++,
		content: [{ type: "text", text: "half a thought" }],
	};
	t.setIdle(true);
	await t.fire("agent_end", { messages: [aborted] });
	await fireCompact(t);
	assert.equal(continuations(t).length, 0, "the user cancelled — carrying on would override them");
});

test("the auto-continue budget is shared with failover, not doubled", async () => {
	const t = setup({
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		config: { maxAutoContinuesPerPrompt: 2, continueAfterCompaction: true },
	});
	await t.fire("agent_start");
	await fireCompact(t);
	await fireCompact(t);
	assert.equal(continuations(t).length, 2, "within budget");
	await fireCompact(t);
	assert.equal(continuations(t).length, 2, "a task must not be able to keep itself alive forever");
});

test("a mixed context, quota, and continuation chain ends at the shared global recovery budget", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { maxAutoContinuesPerPrompt: 100, continueAfterCompaction: true },
	});
	t.ctx.model.contextWindow = 272_000;
	t.ctx.getSystemPrompt = () => "";
	await t.fire("after_provider_response", { status: 200, headers: {} });
	await t.fire("context", { messages: bigConversation(50) });
	t.setIdle(true);
	await t.fire("agent_settled", {});
	await wait(0);
	assert.equal(t.rec.sent.length, 1, "context recovery starts one injected continuation");

	await t.fire("before_agent_start", {});
	const quotaFailure = assistantError("anthropic", "claude-opus-4-8", "429 rate limit exceeded");
	await t.fire("after_provider_response", { status: 429, headers: {} });
	await t.fire("message_end", { message: quotaFailure });
	assert.notEqual(t.ctx.model.provider, "anthropic", "quota failover routes to the ready account");
	t.setIdle(true);
	await t.fire("agent_end", { messages: [quotaFailure] });
	assert.equal(t.rec.continueCalls.length, 1, "the quota hop resumes the interrupted task");

	const initialChain = t.rec.recoveryEvents.slice();
	const rootIds = new Set(initialChain.map((event: any) => event.incidentId));
	assert.equal(rootIds.size, 1, "context, quota, and the first resume share one recovery root");
	assert.ok(initialChain.some((event: any) => event.category === "context_limit"));
	assert.ok(initialChain.some((event: any) => event.category === "quota"));

	for (let attempt = 0; attempt < 50; attempt++) {
		await t.fire("after_provider_response", { status: 429, headers: {} });
		await fireCompact(t);
		if (t.rec.notifies.some((message: string) => /automatic failover has STOPPED itself/.test(message))) break;
		await t.fire("before_agent_start", {});
		await t.fire("agent_end", {
			messages: [{ role: "assistant", stopReason: "stop" }],
		});
	}

	const stopped = t.rec.notifies.find((message: string) => /automatic failover has STOPPED itself/.test(message));
	assert.ok(stopped, "repeated fresh roots must eventually hit the global no-success budget");
	assert.match(stopped, /40 automatic steps without one provider answering successfully/);
	assert.ok(
		continuations(t).length < 50,
		"the continuation loop must terminate even when per-prompt compaction budget is larger",
	);
	assert.ok(
		new Set(t.rec.recoveryEvents.filter((event: any) => event.phase === "started").map((event: any) => event.incidentId)).size > 1,
		"the mixed chain must cross into fresh roots while the session-wide governor still bounds total work",
	);
});

test("contextGuard and continueAfterCompaction can each be turned off alone", async () => {
	const defaultOn = setup({
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
	});
	await defaultOn.fire("agent_start");
	await fireCompact(defaultOn);
	assert.equal(
		continuations(defaultOn).length,
		1,
		"post-compaction continuation is enabled by default for run-to-completion",
	);

	const off = setup({
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		config: { continueAfterCompaction: false },
	});
	await off.fire("agent_start");
	await fireCompact(off);
	assert.equal(continuations(off).length, 0);

	const on = setup({
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		config: { continueAfterCompaction: true },
	});
	await on.fire("agent_start");
	await fireCompact(on);
	assert.equal(continuations(on).length, 1, "explicit opt-in is on");
});


const LADDER_ACCOUNTS = {
	anthropic: { type: "oauth" as const, access: "a", refresh: "ar" },
	"kimi-coding-account-2": { type: "oauth" as const, access: "k", refresh: "kr", accountId: "k2" },
	cursor: { type: "oauth" as const, access: "c", refresh: "cr", accountId: "cur" },
	openrouter: { type: "api_key" as const, key: "or-key" },
};

test("the ladder decides the hop the telemetry cannot", async () => {
	const t = setup({
		accounts: { ...LADDER_ACCOUNTS, "openai-codex": { type: "oauth", access: "o", refresh: "or2" } },
		current: { provider: "openai-codex", id: "gpt-5.5" },
		config: { providerPriority: ["cursor", "kimi-coding", "anthropic"] },
	});
	await finishError(t, "openai-codex", "gpt-5.5", "429 rate limit");
	assert.ok(
		t.rec.setModels[0]?.startsWith("cursor/"),
		`the ladder's first rung must win; got ${JSON.stringify(t.rec.setModels)}`,
	);
});

test("reordering the ladder reorders the hop", async () => {
	const t = setup({
		accounts: { ...LADDER_ACCOUNTS, "openai-codex": { type: "oauth", access: "o", refresh: "or2" } },
		current: { provider: "openai-codex", id: "gpt-5.5" },
		config: { providerPriority: ["anthropic", "cursor", "kimi-coding"] },
	});
	await finishError(t, "openai-codex", "gpt-5.5", "429 rate limit");
	assert.ok(
		t.rec.setModels[0]?.startsWith("anthropic/"),
		`got ${JSON.stringify(t.rec.setModels)}`,
	);
});

test("a per-token account is not spent while a flat-rate one is free", async () => {
	const t = setup({
		accounts: { ...LADDER_ACCOUNTS, "openai-codex": { type: "oauth", access: "o", refresh: "or2" } },
		current: { provider: "openai-codex", id: "gpt-5.5" },
	});
	await finishError(t, "openai-codex", "gpt-5.5", "429 rate limit");
	assert.ok(t.rec.setModels.length > 0, "something must have been chosen");
	assert.equal(
		t.rec.setModels[0]?.startsWith("openrouter/"),
		false,
		`a subscription account was free; got ${JSON.stringify(t.rec.setModels)}`,
	);
});

test("naming a per-token provider first is honoured — it is the user's money", async () => {
	const t = setup({
		accounts: { ...LADDER_ACCOUNTS, "openai-codex": { type: "oauth", access: "o", refresh: "or2" } },
		current: { provider: "openai-codex", id: "gpt-5.5" },
		config: { providerPriority: ["openrouter", "anthropic"] },
	});
	await finishError(t, "openai-codex", "gpt-5.5", "429 rate limit");
	assert.ok(
		t.rec.setModels[0]?.startsWith("openrouter/"),
		`got ${JSON.stringify(t.rec.setModels)}`,
	);
});

test("the ladder never pulls work off the current family while a sibling is free", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex": { type: "oauth", access: "o", refresh: "or2", accountId: "c1" },
			"openai-codex-account-2": { type: "oauth", access: "o2", refresh: "or3", accountId: "c2" },
		},
		current: { provider: "openai-codex", id: "gpt-5.5" },
		config: { providerPriority: ["anthropic", "openai-codex"] },
	});
	await finishError(t, "openai-codex", "gpt-5.5", "429 rate limit");
	assert.ok(
		t.rec.setModels[0]?.startsWith("openai-codex-account-2/"),
		`same-family failover outranks the ladder; got ${JSON.stringify(t.rec.setModels)}`,
	);
});

test("the ladder never sends work to an account the provider says is spent", async () => {
	const now = Date.now();
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "a", refresh: "ar" },
			"openai-codex-account-3": { type: "oauth", access: "c3", refresh: "r3", accountId: "codex-3" },
			alibaba: { type: "api_key", key: "qwen-key" },
		},
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { providerPriority: ["openai-codex", "qwen"] },
		seedState: {
			stateVersion: 5,
			exhaustedUntilByProvider: {},
			exhaustedUntilByModel: {},
			lastProbeAtByProvider: {},
			invalidatedByProvider: {},
			usageByProvider: {
				"openai-codex-account-3": {
					provider: "openai-codex-account-3",
					family: "codex",
					fetchedAt: now - 60 * 60 * 1000,
					primary: { usedPercent: 100, resetAt: now + 14 * 24 * 60 * 60 * 1000 },
				},
			},
			lastSwitches: [],
		},
	});
	await finishError(t, "anthropic", "claude-opus-4-8", "429 rate_limit_error");
	assert.ok(
		t.rec.setModels.some((m) => m.startsWith("alibaba/")),
		`the live account must win over a higher-ranked spent one; got ${JSON.stringify(t.rec.setModels)}`,
	);
});

test("an empty ladder leaves every ordering exactly as it was", async () => {
	const t = setup({
		accounts: { ...LADDER_ACCOUNTS, "openai-codex": { type: "oauth", access: "o", refresh: "or2" } },
		current: { provider: "openai-codex", id: "gpt-5.5" },
		config: { providerPriority: [] },
	});
	await finishError(t, "openai-codex", "gpt-5.5", "429 rate limit");
	assert.ok(t.rec.setModels.length > 0, "failover must still happen with no stated preference");
});


test("/multi-account priority reports the ladder without changing it", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-5" } });
	await t.command("priority");
	const said = t.rec.notifies.join("\n");
	assert.match(said, /failover priority/i);
	assert.match(said, /1\. anthropic/);
	assert.match(said, /everything else/);
	assert.equal(
		JSON.parse(readFileSync(CONFIG, "utf8")).providerPriority,
		undefined,
		"reporting must not write",
	);
});

test("/multi-account priority sets, persists and confirms a new ladder", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-5" } });
	await t.command("priority cursor claude kimi");
	const said = t.rec.notifies.join("\n");
	assert.match(said, /1\. cursor/);
	assert.match(said, /2\. anthropic/, "nicknames are resolved before being stored");
	assert.match(said, /3\. kimi-coding/);
	const raw = JSON.parse(readFileSync(CONFIG, "utf8"));
	assert.deepEqual(raw.providerPriority, ["cursor", "anthropic", "kimi-coding"]);
});

test("/multi-account priority names providers you are not logged in to", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-5" } });
	await t.command("priority anthropic totally-made-up");
	assert.match(t.rec.notifies.join("\n"), /Not logged in.*totally-made-up/s);
});

test("/multi-account priority rejects an unreadable list instead of wiping the ladder", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-5" } });
	await t.command("priority ///");
	assert.match(t.rec.notifies.join("\n"), /could not read any provider name/i);
	assert.equal(
		JSON.parse(readFileSync(CONFIG, "utf8")).providerPriority,
		undefined,
		"a rejected list must leave the stored ladder untouched",
	);
});

test("/multi-account priority distinguishes reset from clear", async () => {
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-5" } });
	await t.command("priority none");
	assert.deepEqual(JSON.parse(readFileSync(CONFIG, "utf8")).providerPriority, []);
	assert.match(t.rec.notifies.join("\n"), /cleared/i);

	await t.command("priority reset");
	const raw = JSON.parse(readFileSync(CONFIG, "utf8"));
	assert.deepEqual(raw.providerPriority, [
		"anthropic",
		"openai-codex",
		"kimi-coding",
		"cursor",
		"qwen",
		"ollama",
	]);
});


const contractWarning = (t: ReturnType<typeof setup>) =>
	t.rec.notifies.find((message) => message.includes("no longer matches what this extension"));

test("a healthy install says nothing about the file contract", async () => {
	rmSync(MODELS, { force: true });
	const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" } });
	await t.fire("session_start");
	assert.equal(contractWarning(t), undefined, `notifies=${t.rec.notifies.join(" | ")}`);
	await t.fire("session_shutdown");
});

test("a models.json written with bare model ids is reported at session start", async () => {
	writeFileSync(
		MODELS,
		JSON.stringify({
			providers: { "my-local-thing": { api: "openai-completions", models: ["k3"] } },
		}),
	);
	try {
		const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" } });
		await t.fire("session_start");
		const warning = contractWarning(t);
		assert.ok(warning, `expected a contract warning; notifies=${t.rec.notifies.join(" | ")}`);
		assert.match(warning, /models\.json/);
		assert.match(warning, /bare string/);
		assert.match(warning, /ENTIRE file/);
		await t.fire("session_shutdown");
	} finally {
		rmSync(MODELS, { force: true });
	}
});

test("a corrupt published file is reported rather than silently ignored", async () => {
	writeFileSync(MODELS, "{ this is not json");
	try {
		const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" } });
		await t.fire("session_start");
		const warning = contractWarning(t);
		assert.ok(warning, `notifies=${t.rec.notifies.join(" | ")}`);
		assert.match(warning, /will not parse/);
		await t.fire("session_shutdown");
	} finally {
		rmSync(MODELS, { force: true });
	}
});

test("settings.json is NOT judged before a switch has happened", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		settings: { defaultProvider: "openai-codex-account-2", defaultModel: "gpt-5.5" },
	});
	await t.fire("session_start");
	assert.equal(contractWarning(t), undefined, `notifies=${t.rec.notifies.join(" | ")}`);
	await t.fire("session_shutdown");
});

test("after a switch, settings drift is diagnosed only on Pi versions that auto-persist it", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		settings: { defaultProvider: "anthropic", defaultModel: "claude-opus-4-8" },
		config: { debugLog: true },
	});
	await t.fire("session_start");
	assert.equal(contractWarning(t), undefined, "nothing to judge yet");

	t.setCurrent("openai-codex-account-2", "gpt-5.5");
	await t.fire("model_select", { model: { provider: "openai-codex-account-2", id: "gpt-5.5" } });
	await t.fire("agent_start");

	const warning = contractWarning(t);
	if (piAutoPersistsSelectedModel(PI_HOST_VERSION)) {
		assert.ok(warning, `expected a legacy stale-default warning; notifies=${t.rec.notifies.join(" | ")}`);
		assert.match(warning, /anthropic\/claude-opus-4-8/);
		assert.match(warning, /openai-codex-account-2\/gpt-5\.5/);
		assert.match(warning, /child/);
	} else {
		assert.equal(
			warning,
			undefined,
			`Pi ${PI_HOST_VERSION} intentionally keeps model selection session-scoped`,
		);
	}

	const logged = readDebugLog().filter((entry) => entry.kind === "pi_contract_checked");
	assert.ok(logged.length > 0, "the black box must record the session-start check");
	assert.equal(
		logged.at(-1)?.unpromised?.includes("settings-default-model-autowritten"),
		false,
		"documented versioned persistence must not remain on the unpromised list",
	);
	await t.fire("session_shutdown");
});

test("after a switch, settings.json naming the live model is silent", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		settings: { defaultProvider: "anthropic", defaultModel: "claude-opus-4-8" },
	});
	await t.fire("session_start");
	t.setCurrent("openai-codex-account-2", "gpt-5.5");
	writeFileSync(
		SETTINGS,
		JSON.stringify({ defaultProvider: "openai-codex-account-2", defaultModel: "gpt-5.5" }),
	);
	await t.fire("model_select", { model: { provider: "openai-codex-account-2", id: "gpt-5.5" } });
	await t.fire("agent_start");
	assert.equal(contractWarning(t), undefined, `notifies=${t.rec.notifies.join(" | ")}`);
	await t.fire("session_shutdown");
});


test("with the proxy off, status says which slots an extension-free child cannot authenticate to", async () => {
	rmSync(MODELS, { force: true });
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { childProxy: false },
		accounts: {
			anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
			"openai-codex-account-2": { type: "oauth", access: "c-tok-2", refresh: "c-ref-2" },
			zai: { type: "api_key", key: "sk-zai" },
		},
	});
	await t.fire("session_start");
	t.rec.notifies.length = 0;
	await t.command("status");
	const status = t.rec.notifies.at(-1) ?? "";
	assert.match(status, /Extension-free children: \d+\/\d+ rotation slots usable/);
	assert.match(status, /cannot authenticate: [^\n]*openai-codex-account-2/);
	assert.equal(/cannot authenticate: [^\n]*\bzai\b/.test(status), false, status);
	await t.fire("session_shutdown");
});

test("with the proxy off, status warns that the saved default a bare unpinned child inherits is unusable", async () => {
	// external: Since Pi 0.84.3 the saved global choice is not persisted on each model switch.
	rmSync(MODELS, { force: true });
	const t = setup({
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		settings: { defaultProvider: "openai-codex-account-2", defaultModel: "gpt-5.5" },
		config: { childProxy: false },
	});
	await t.fire("session_start");
	t.rec.notifies.length = 0;
	await t.command("status");
	const status = t.rec.notifies.at(-1) ?? "";
	assert.match(status, /openai-codex-account-2/);
	assert.match(status, /first-available provider/);
	await t.fire("session_shutdown");
});

test("a canonical port held by an independent process cannot hang session_start", async () => {
	// external: Some Node versions can synchronously re-enter listen after EADDRINUSE.
	process.env.PI_MULTI_ACCOUNT_SLOT_PROXY_PORT = String(takeSlotProxyPort());
	const port = currentSlotProxyPort();
	const blocker = spawn(
		process.execPath,
		[
			"-e",
			`require("node:net").createServer().listen(${port}, "127.0.0.1", () => process.stdout.write("ready\\n"))`,
		],
		{ stdio: ["ignore", "pipe", "inherit"] },
	);
	await new Promise<void>((resolve, reject) => {
		blocker.once("error", reject);
		blocker.once("exit", (code) => reject(new Error(`the port blocker exited (${code}) before listening on ${port}`)));
		blocker.stdout.once("data", () => resolve());
	});
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const t = setup({
			reuseSlotProxyPort: true,
			current: { provider: "anthropic", id: "claude-opus-4-8" },
		});
		await Promise.race([
			t.fire("session_start"),
			new Promise((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("session_start remained pending after EADDRINUSE")),
					2_000,
				);
			}),
		]);
		await t.fire("session_shutdown");
	} finally {
		if (timer) clearTimeout(timer);
		blocker.kill();
	}
});

test("a second process that cannot own the canonical port leaves the owner's files alone", async () => {
	const owner = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		accounts: {
			anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
			"openai-codex-account-2": { type: "oauth", access: "c-tok-2", refresh: "c-ref-2" },
		},
	});
	await owner.fire("session_start");
	const ownerRoute = JSON.parse(readFileSync(MODELS, "utf8")).providers[
		"openai-codex-account-2"
	]?.baseUrl;
	assert.match(
		String(ownerRoute),
		new RegExp(`^http://127\\.0\\.0\\.1:${currentSlotProxyPort()}/`),
		"precondition: the owner published its own loopback route",
	);
	assert.equal(
		JSON.parse(readFileSync(AUTH, "utf8"))["openai-codex-account-2"]?.type,
		"api_key",
		"precondition: the owner shadowed the credential a child must not see",
	);

	const second = setup({
		reuseSlotProxyPort: true,
		sessionId: "non-owner-session",
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		accounts: JSON.parse(readFileSync(AUTH, "utf8")),
	});
	await second.fire("session_start");
	assert.equal(
		JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-2"].baseUrl,
		ownerRoute,
		"a non-owner must not repoint the owner's published route at itself",
	);

	await second.fire("session_shutdown");
	const after = JSON.parse(readFileSync(MODELS, "utf8"));
	assert.equal(
		after.providers?.["openai-codex-account-2"]?.baseUrl,
		ownerRoute,
		"a non-owner must not unpublish the owner's route on its own shutdown",
	);
	assert.equal(
		JSON.parse(readFileSync(AUTH, "utf8"))["openai-codex-account-2"]?.type,
		"api_key",
		"a non-owner must not restore credentials the owner is still shadowing",
	);
	await owner.fire("session_shutdown");
});

test("a slot published against a parent-owned loopback route counts as usable", async () => {
	writeFileSync(
		MODELS,
		JSON.stringify({
			providers: {
				"openai-codex-account-2": {
					api: "openai-codex-responses",
					baseUrl: "http://127.0.0.1:41999/v1",
					apiKey: "codex-proxy",
					models: [{ id: "gpt-5.5" }],
				},
			},
		}),
	);
	try {
		const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" } });
		await t.fire("session_start");
		t.rec.notifies.length = 0;
		await t.command("status");
		const status = t.rec.notifies.at(-1) ?? "";
		assert.equal(
			/cannot authenticate: [^\n]*openai-codex-account-2/.test(status),
			false,
			status,
		);
		await t.fire("session_shutdown");
	} finally {
		rmSync(MODELS, { force: true });
	}
});

test("shutdown drains pending model publications before cleaning shared routes", async () => {
	rmSync(MODELS, { force: true });
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-5" },
		accounts: { anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" } },
	});
	let unlock: ReturnType<typeof setTimeout> | undefined;
	try {
		await t.fire("session_start");
		const provider = JSON.parse(readFileSync(MODELS, "utf8")).providers.anthropic;
		assert.match(provider.baseUrl, /^http:\/\/127\.0\.0\.1:/);
		mkdirSync(`${MODELS}.lock`);
		await t.command("rediscover");
		unlock = setTimeout(() => rmSync(`${MODELS}.lock`, { recursive: true, force: true }), 20);
		await t.fire("session_shutdown");
		const remaining = JSON.parse(readFileSync(MODELS, "utf8")).providers?.anthropic;
		assert.equal(remaining?.baseUrl, undefined, "shutdown must not leave a dead proxy behind");
	} finally {
		clearTimeout(unlock);
		rmSync(`${MODELS}.lock`, { recursive: true, force: true });
		await t.fire("session_shutdown");
		rmSync(MODELS, { force: true });
	}
});

test("a reload keeps numbered accounts published, so the rebuilt registry never falls back to the base account", async () => {
	// external: Pi reload fires session_shutdown and rebuilds its model registry before session_start.
	rmSync(MODELS, { force: true });
	const accounts: Account = {
		anthropic: { type: "api_key", key: "sk-ant-api-base-fixture" },
		"anthropic-account-2": { type: "oauth", access: "sk-ant-oat01-second", refresh: "second-refresh", expires: Date.now() + 3600_000 },
	};
	const first = setup({ accounts, current: { provider: "anthropic-account-2", id: "claude-opus-5" } });
	first.ctx.sessionManager = { getBranch: () => [] };
	let reloaded: ReturnType<typeof setup> | undefined;
	try {
		await first.fire("session_start");
		const route = JSON.parse(readFileSync(MODELS, "utf8")).providers["anthropic-account-2"]?.baseUrl;
		assert.match(route, /^http:\/\/127\.0\.0\.1:\d+\//);
		await first.fire("session_shutdown", { reason: "reload" });
		assert.equal(JSON.parse(readFileSync(MODELS, "utf8")).providers["anthropic-account-2"]?.baseUrl, route,
			"Pi rebuilds its registry from models.json between reload's shutdown and start");
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))["anthropic-account-2"].type, "api_key",
			"the child-facing placeholder stays while the same process restarts");
		const inGap = callProxy(route, "/v1/messages", {});
		reloaded = setup({ reuseSlotProxyPort: true, preserveConfig: true,
			accounts: JSON.parse(readFileSync(AUTH, "utf8")),
			current: { provider: "anthropic-account-2", id: "claude-opus-5" } });
		reloaded.ctx.sessionManager = { getBranch: () => [] };
		await reloaded.fire("session_start", { reason: "reload" });
		assert.equal((await inGap).status, 401, "the new root serves the request held during the handoff");
		assert.equal(JSON.parse(readFileSync(MODELS, "utf8")).providers["anthropic-account-2"]?.baseUrl, route);
	} finally {
		await reloaded?.fire("session_shutdown", { reason: "quit" });
		await first.fire("session_shutdown", { reason: "quit" });
	}
	assert.equal(JSON.parse(readFileSync(MODELS, "utf8")).providers?.["anthropic-account-2"]?.baseUrl, undefined,
		"quitting still removes the route of a proxy that is gone");
	rmSync(MODELS, { force: true });
});

test("a reload that never starts again still cleans the shared routes", async () => {
	rmSync(MODELS, { force: true });
	process.env.PI_MULTI_ACCOUNT_HANDOFF_MS = "50";
	const t = setup({ accounts: {
		"anthropic-account-2": { type: "oauth", access: "sk-ant-oat01-second", refresh: "second-refresh", expires: Date.now() + 3600_000 },
	} });
	try {
		await t.fire("session_start");
		const route = JSON.parse(readFileSync(MODELS, "utf8")).providers["anthropic-account-2"]?.baseUrl;
		await t.fire("session_shutdown", { reason: "reload" });
		assert.equal(JSON.parse(readFileSync(MODELS, "utf8")).providers["anthropic-account-2"]?.baseUrl, route);
		await wait(200);
		assert.equal(JSON.parse(readFileSync(MODELS, "utf8")).providers?.["anthropic-account-2"]?.baseUrl, undefined,
			"a handoff nobody takes must not leave a dead proxy published");
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))["anthropic-account-2"].type, "oauth",
			"and the hidden OAuth goes back to auth.json");
		await assert.rejects(callProxy(route, "/v1/messages", {}), "the listener closes with it");
	} finally {
		delete process.env.PI_MULTI_ACCOUNT_HANDOFF_MS;
		await t.fire("session_shutdown", { reason: "quit" });
		rmSync(MODELS, { force: true });
	}
});

test("user modelOverrides survive proxy publication, rediscovery, and shutdown cleanup", async () => {
	rmSync(MODELS, { force: true });
	const modelOverrides = {
		"claude-opus-5": { contextWindow: 466_384, maxTokens: 64_000 },
	};
	writeFileSync(
		MODELS,
		JSON.stringify({
			providers: {
				anthropic: {
					api: "anthropic-messages",
					baseUrl: "https://stale.example.invalid",
					models: [{ id: "claude-opus-5", contextWindow: 1_000_000 }],
					modelOverrides,
				},
			},
		}),
	);
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-5" },
		accounts: {
			anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
		},
	});
	try {
		await t.fire("session_start");
		let provider = JSON.parse(readFileSync(MODELS, "utf8")).providers.anthropic;
		assert.match(provider.baseUrl, /^http:\/\/127\.0\.0\.1:/);
		assert.deepEqual(provider.modelOverrides, modelOverrides);

		provider.baseUrl = "https://stale-again.example.invalid";
		provider.models = [{ id: "claude-opus-5", contextWindow: 1_000_000 }];
		writeFileSync(MODELS, JSON.stringify({ providers: { anthropic: provider } }));
		await t.command("rediscover");
		for (let attempt = 0; attempt < 200; attempt++) {
			provider = JSON.parse(readFileSync(MODELS, "utf8")).providers.anthropic;
			if (provider.baseUrl.startsWith("http://127.0.0.1:")) break;
			await new Promise<void>((resolve) => setTimeout(resolve, 10));
		}
		assert.match(provider.baseUrl, /^http:\/\/127\.0\.0\.1:/);
		assert.deepEqual(provider.modelOverrides, modelOverrides);
	} finally {
		await t.fire("session_shutdown");
	}
	assert.deepEqual(
		JSON.parse(readFileSync(MODELS, "utf8")).providers.anthropic,
		{ modelOverrides },
		"shutdown must remove the dead loopback route without deleting user model metadata",
	);
	rmSync(MODELS, { force: true });
});

test("with the proxy on, the OAuth slots a child could not use become usable", async () => {
	rmSync(MODELS, { force: true });
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		settings: { defaultProvider: "openai-codex-account-2", defaultModel: "gpt-5.5" },
		accounts: {
			anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" },
			"openai-codex-account-2": { type: "oauth", access: "c-tok-2", refresh: "c-ref-2" },
		},
	});
	try {
		await t.fire("session_start");
		t.rec.notifies.length = 0;
		await t.command("status");
		const status = t.rec.notifies.at(-1) ?? "";
		assert.equal(
			/cannot authenticate: [^\n]*openai-codex-account-2/.test(status),
			false,
			status,
		);
		assert.equal(/first-available provider/.test(status), false, status);

		const slot = JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-2"];
		assert.ok(slot, "the slot must be published for a bare child to resolve it");
		assert.equal(new URL(slot.baseUrl).hostname, "127.0.0.1");
		assert.ok(typeof slot.apiKey === "string" && slot.apiKey.length > 0);
		const published = readFileSync(MODELS, "utf8");
		assert.equal(published.includes("c-tok-2"), false, "no real token in a published file");
		assert.equal(published.includes("c-ref-2"), false);
	} finally {
		await t.fire("session_shutdown");
		rmSync(MODELS, { force: true });
	}
});

function callProxy(
	baseUrl: string,
	path: string,
	headers: Record<string, string>,
	body = "{}",
): Promise<{ status: number; body: string }> {
	const url = new URL(baseUrl + path);
	return new Promise((resolve, reject) => {
		const req = httpRequest(
			{
				hostname: url.hostname,
				port: url.port,
				path: url.pathname + url.search,
				method: "POST",
				headers: { "content-type": "application/json", ...headers },
			},
			(res) => {
				let text = "";
				res.setEncoding("utf8");
				res.on("data", (chunk) => {
					text += chunk;
				});
				res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
			},
		);
		req.on("error", reject);
		req.end(body);
	});
}

test("the proxy swaps the placeholder for the real token and never forwards the placeholder", async () => {
	rmSync(MODELS, { force: true });
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		accounts: {
			"openai-codex-account-2": {
				type: "oauth",
				access: "c-tok-2",
				refresh: "c-ref-2",
				accountId: "acct-9",
			},
		},
	});
	const realFetch = globalThis.fetch;
	const seen: Array<{ url: string; headers: Record<string, string> }> = [];
	try {
		await t.fire("session_start");
		const slot = JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-2"];
		assert.ok(slot?.baseUrl, "the slot must be published against the running proxy");

		globalThis.fetch = (async (input: any, init: any) => {
			seen.push({ url: String(input), headers: { ...(init?.headers ?? {}) } });
			return new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}) as typeof fetch;

		const response = await callProxy(slot.baseUrl, "/codex/responses", {
			authorization: `Bearer ${slot.apiKey}`,
			"chatgpt-account-id": "pi-multi-account-proxy",
		});
		assert.equal(response.status, 200);
		assert.equal(seen.length, 1, "the request must reach the upstream exactly once");
		assert.equal(seen[0].url, "https://chatgpt.com/backend-api/codex/responses");
		assert.equal(seen[0].headers.authorization, "Bearer c-tok-2");
		assert.equal(seen[0].headers["chatgpt-account-id"], "acct-9");
		assert.equal(
			JSON.stringify(seen[0].headers).includes(slot.apiKey),
			false,
			"the placeholder must never travel upstream",
		);
	} finally {
		globalThis.fetch = realFetch;
		await t.fire("session_shutdown");
		rmSync(MODELS, { force: true });
	}
});

test("the proxy refreshes an expired opaque Anthropic token before forwarding", async () => {
	// external: Anthropic OAuth access tokens are not JWTs and do not expose exp.
	rmSync(MODELS, { force: true });
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		accounts: {
			"anthropic-account-2": {
				type: "oauth",
				access: "sk-ant-oat01-opaque-expired",
				refresh: "a-ref-2",
				expires: Date.now() - 60_000,
			},
		},
	});
	const realFetch = globalThis.fetch;
	let refreshes = 0;
	let forwardedAuth: string | undefined;
	t.ctx.modelRegistry.authStorage.forceRefreshProvider = async (provider: string) => {
		if (provider === "anthropic-account-2") {
			refreshes++;
			const stored = JSON.parse(readFileSync(PROXY_OAUTH_SIDECAR, "utf8"));
			stored[provider] = { ...stored[provider], access: "sk-ant-oat01-refreshed", expires: Date.now() + 3600_000 };
			writeFileSync(PROXY_OAUTH_SIDECAR, JSON.stringify(stored));
		}
		return { status: "refreshed" };
	};
	try {
		await t.fire("session_start");
		const slot = JSON.parse(readFileSync(MODELS, "utf8")).providers["anthropic-account-2"];
		assert.ok(slot?.baseUrl, "the slot must be published against the running proxy");
		globalThis.fetch = (async (_url: any, options: any) => {
			forwardedAuth = new Headers(options.headers).get("authorization") ?? undefined;
			return new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}) as typeof fetch;

		const response = await callProxy(slot.baseUrl, "/v1/messages", {
			authorization: `Bearer ${slot.apiKey}`,
		});
		assert.equal(response.status, 200);
		assert.equal(refreshes, 1, "an opaque token past its stored expiry must be refreshed first");
		assert.equal(forwardedAuth, "Bearer sk-ant-oat01-refreshed", "the newly persisted token must actually go upstream");
	} finally {
		globalThis.fetch = realFetch;
		await t.fire("session_shutdown");
		rmSync(MODELS, { force: true });
	}
});

test("opaque Anthropic expiry accepts seconds and refreshes inside the flight slack only", async () => {
	for (const [expires, expected] of [
		[Math.floor((Date.now() - 60_000) / 1000), 1],
		[Math.floor((Date.now() + 30_000) / 1000), 1],
		[Date.now() + 30_000, 1],
		[Date.now() + 600_000, 0],
		[undefined, 0],
	] as const) {
		rmSync(MODELS, { force: true });
		const t = setup({ accounts: { "anthropic-account-2": {
			type: "oauth", access: "sk-ant-oat01-expiry-fixture", refresh: "fixture-refresh", expires,
		} } });
		const originalFetch = globalThis.fetch;
		let refreshes = 0;
		t.ctx.modelRegistry.authStorage.forceRefreshProvider = async () => { refreshes++; return { status: "refreshed" }; };
		try {
			await t.fire("session_start");
			const slot = JSON.parse(readFileSync(MODELS, "utf8")).providers["anthropic-account-2"];
			globalThis.fetch = (async () => new Response("{}", { status: 200 })) as typeof fetch;
			assert.equal((await callProxy(slot.baseUrl, "/v1/messages", { authorization: `Bearer ${slot.apiKey}` })).status, 200);
			assert.equal(refreshes, expected, `stored expiry ${expires}`);
		} finally {
			globalThis.fetch = originalFetch;
			await t.fire("session_shutdown");
			rmSync(MODELS, { force: true });
		}
	}
});

function anthropicOAuthFixtureResponse(modelId: string, tool = true): string {
	return [
		{ type: "message_start", message: { id: "oauth-fixture", type: "message", role: "assistant", model: modelId, content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
		{ type: "content_block_start", index: 0, content_block: tool ? { type: "tool_use", id: "call_oauth_fixture", name: "Read", input: {} } : { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: tool ? { type: "input_json_delta", partial_json: '{"path":"fixture.txt"}' } : { type: "text_delta", text: "DONE" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn" }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

test("numbered Anthropic parent and bare native streams preserve OAuth identity and tool roundtrips", async () => {
	rmSync(MODELS, { force: true });
	const slotId = "anthropic-account-2";
	const t = setup({ accounts: { [slotId]: {
		type: "oauth", access: "sk-ant-oat01-private-fixture", refresh: "private-fixture-refresh", expires: Date.now() + 3600_000,
	} } });
	const originalFetch = globalThis.fetch;
	try {
		await t.fire("session_start");
		const slot = JSON.parse(readFileSync(MODELS, "utf8")).providers[slotId];
		const native = (await import("@earendil-works/pi-ai/compat")).getApiProvider("anthropic-messages")!;
		assert.ok(slot.apiKey.includes("sk-ant-oat"));
		assert.equal(readFileSync(MODELS, "utf8").includes("private-fixture"), false);
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))[slotId].key, slot.apiKey);
		const model: any = { provider: slotId, api: "anthropic-messages", id: "claude-sonnet-4-6", baseUrl: slot.baseUrl,
			reasoning: false, input: ["text"], contextWindow: 200000, maxTokens: 100,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
		const tool = { name: "read", description: "fixture", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } };
		for (const streamSimple of [t.providerConfigs.get(slotId).streamSimple, native.streamSimple]) {
			const context: any = usesModernAgentContext(PI_HOST_VERSION)
				? { messages: [{ role: "system", content: "OAUTH_SYSTEM_FIXTURE", toolsAdded: [tool], timestamp: 0 }, { role: "user", content: "fixture request", timestamp: 1 }] }
				: { systemPrompt: "OAUTH_SYSTEM_FIXTURE", tools: [tool], messages: [{ role: "user", content: "fixture request", timestamp: 1 }] };
			const untouched = structuredClone(context);
			const upstream: any[] = [];
			globalThis.fetch = (async (url: any, init: any) => {
				assert.equal(new URL(String(url)).origin, "https://api.anthropic.com");
				assert.equal(new URL(String(url)).pathname, "/v1/messages");
				upstream.push({ headers: Object.fromEntries(new Headers(init.headers)), body: JSON.parse(Buffer.from(init.body).toString("utf8")) });
				return new Response(anthropicOAuthFixtureResponse(model.id, upstream.length === 1), { headers: { "content-type": "text/event-stream" } });
			}) as typeof fetch;
			const clientUrls: string[] = [];
			const options: any = { apiKey: slot.apiKey, maxRetries: 0, fetch: async (url: any, init: any) => {
				clientUrls.push(String(url));
				const requested = new URL(String(url));
				const published = new URL(slot.baseUrl);
				assert.equal(requested.origin, published.origin);
				assert.equal(requested.pathname, published.pathname + "/v1/messages");
				const response = await callProxy(slot.baseUrl, "/v1/messages" + requested.search, Object.fromEntries(new Headers(init.headers)), init.body);
				return new Response(response.body, { status: response.status, headers: { "content-type": "text/event-stream" } });
			} };
			const stream = streamSimple(model, context, options);
			assert.equal(stream instanceof Promise, false, "public stream construction remains synchronous");
			const first = await stream.result();
			assert.equal(first.stopReason, "toolUse", `${first.errorMessage ?? ""}; client URLs: ${JSON.stringify(clientUrls)}`);
			const call: any = first.content.find((block: any) => block.type === "toolCall");
			assert.equal(call?.name, "read", "native OAuth response mapping must return the actual Pi tool name");
			assert.deepEqual(call.arguments, { path: "fixture.txt" });
			assert.deepEqual(context, untouched);
			context.messages.push(first, { role: "toolResult", toolCallId: call.id, toolName: "read", content: [{ type: "text", text: "OAUTH_RESULT_FIXTURE" }], isError: false, timestamp: 2 });
			const second = streamSimple(model, context, options);
			const events: any[] = [];
			for await (const event of second) events.push(event);
			assert.equal((await second.result()).stopReason, "stop");
			assert.ok(events.some(event => event.type === "done"));
			assert.equal(upstream.length, 2);
			for (const request of upstream) {
				assert.equal(request.headers.authorization, "Bearer sk-ant-oat01-private-fixture");
				assert.equal(request.headers["x-api-key"], undefined);
				assert.equal(request.headers["x-app"], "cli");
				assert.match(JSON.stringify(request.body), /x-anthropic-billing-header:/);
				assert.match(JSON.stringify(request.body), /OAUTH_SYSTEM_FIXTURE/);
				assert.equal(request.body.tools.find((item: any) => /read/i.test(item.name))?.name, "Read");
				assert.equal(JSON.stringify(request).includes(slot.apiKey), false);
			}
			assert.match(JSON.stringify(upstream[1].body), /OAUTH_RESULT_FIXTURE/);
		}
	} finally {
		globalThis.fetch = originalFetch;
		await t.fire("session_shutdown");
		rmSync(MODELS, { force: true });
	}
});

test("numbered API-key slots retain direct native publication while OAuth siblings use the proxy", async () => {
	rmSync(MODELS, { force: true });
	const slotId = "anthropic-account-2";
	const t = setup({ accounts: { [slotId]: { type: "api_key", key: "sk-ant-api-numbered-fixture" },
		"openai-codex-account-2": { type: "oauth", access: "codex-oauth-fixture", refresh: "codex-refresh" } } });
	try {
		await t.fire("session_start");
		const providers = JSON.parse(readFileSync(MODELS, "utf8")).providers;
		assert.equal(providers[slotId].baseUrl, "https://api.anthropic.com");
		assert.equal(providers[slotId].apiKey, undefined);
		assert.equal(JSON.parse(readFileSync(AUTH, "utf8"))[slotId].key, "sk-ant-api-numbered-fixture");
		assert.equal(JSON.parse(readFileSync(PROXY_OAUTH_SIDECAR, "utf8"))[slotId], undefined);
		assert.equal(new URL(providers["openai-codex-account-2"].baseUrl).hostname, "127.0.0.1");
		assert.equal(t.providerConfigs.get(slotId).baseUrl, "https://api.anthropic.com");
	} finally { await t.fire("session_shutdown"); rmSync(MODELS, { force: true }); }
});

test("an API-key slot's stale loopback accepts only its current key and preserves API-key shaping", async () => {
	rmSync(MODELS, { force: true });
	const slotId = "anthropic-account-2";
	const t = setup({ accounts: { [slotId]: { type: "api_key", key: "sk-ant-api-current-fixture" } } });
	const originalFetch = globalThis.fetch;
	let calls = 0;
	try {
		await t.fire("session_start");
		globalThis.fetch = (async (url: any, init: any) => {
			calls++;
			assert.equal(new URL(String(url)).origin, "https://api.anthropic.com");
			const headers = new Headers(init.headers);
			assert.equal(headers.get("x-api-key"), "sk-ant-api-current-fixture");
			assert.equal(headers.get("authorization"), null);
			assert.equal(headers.get("x-app"), null);
			assert.equal(Buffer.from(init.body).toString("utf8"), "{}");
			return Response.json({ ok: true });
		}) as typeof fetch;
		const route = publishedRouteFor(currentSlotProxyPort(), slotId);
		assert.equal((await callProxy(route, "/v1/messages", { "x-api-key": "wrong-api-fixture" })).status, 401);
		assert.equal(calls, 0);
		assert.equal((await callProxy(route, "/v1/messages", { "x-api-key": "sk-ant-api-current-fixture" })).status, 200);
		assert.equal(calls, 1);
	} finally { globalThis.fetch = originalFetch; await t.fire("session_shutdown"); rmSync(MODELS, { force: true }); }
});

test("legacy set-only refresh persistence updates the private sidecar without writing public OAuth", async () => {
	rmSync(MODELS, { force: true });
	const slotId = "anthropic-account-2";
	const t = setup({ accounts: { [slotId]: { type: "oauth", access: "old-private-fixture", refresh: "old-refresh" } } });
	try {
		await t.fire("session_start");
		const before = JSON.parse(readFileSync(AUTH, "utf8"))[slotId];
		const next = { type: "oauth", access: "new-private-fixture", refresh: "new-refresh", expires: Date.now() + 3600_000 };
		assert.equal(await persistRefreshedCredentials({ set: () => assert.fail("must not expose OAuth through public AuthStorage") }, slotId, next), true);
		assert.deepEqual(JSON.parse(readFileSync(AUTH, "utf8"))[slotId], before);
		assert.deepEqual(JSON.parse(readFileSync(PROXY_OAUTH_SIDECAR, "utf8"))[slotId], next);
	} finally { await t.fire("session_shutdown"); rmSync(MODELS, { force: true }); }
});

test("production Anthropic refresh keeps a shadowed slot private throughout persistence", async () => {
	rmSync(MODELS, { force: true });
	const slotId = "anthropic-account-2";
	const t = setup({ hostAuthStorage: "pi-0.84", accounts: { [slotId]: { type: "oauth", access: "sk-ant-oat01-expired-production-fixture", refresh: "production-refresh-fixture", expires: Date.now() - 1000 } } });
	const originalFetch = globalThis.fetch;
	const snapshots: any[] = [];
	let refreshes = 0, forwarded: string | undefined;
	try {
		await t.fire("session_start");
		assert.ok(existsSync(MODELS), "the fixture must own shared publication");
		const slot = JSON.parse(readFileSync(MODELS, "utf8")).providers[slotId];
		const modify = t.ctx.modelRegistry.authStorage.modify;
		t.ctx.modelRegistry.authStorage.modify = async (...args: any[]) => {
			const result = await modify(...args);
			snapshots.push(JSON.parse(readFileSync(AUTH, "utf8"))[slotId]);
			await wait(10);
			return result;
		};
		globalThis.fetch = (async (url: any, init: any) => {
			if (new URL(String(url)).pathname.endsWith("/oauth/token")) {
				refreshes++;
				return Response.json({ access_token: "sk-ant-oat01-rotated-production-fixture", refresh_token: "rotated-production-refresh", expires_in: 3600 });
			}
			assert.equal(new URL(String(url)).origin, "https://api.anthropic.com");
			forwarded = new Headers(init.headers).get("authorization") ?? undefined;
			return Response.json({ ok: true });
		}) as typeof fetch;
		const result = await callProxy(slot.baseUrl, "/v1/messages", { authorization: `Bearer ${slot.apiKey}` });
		assert.equal(result.status, 200, result.body);
		assert.equal(refreshes, 1);
		assert.equal(forwarded, "Bearer sk-ant-oat01-rotated-production-fixture");
		assert.ok(snapshots.length > 0, "the real production AuthStorage persistence path was exercised");
		assert.ok(snapshots.every(entry => entry.type === "api_key" && entry.key === slot.apiKey), JSON.stringify(snapshots));
		assert.equal(JSON.parse(readFileSync(PROXY_OAUTH_SIDECAR, "utf8"))[slotId].access, "sk-ant-oat01-rotated-production-fixture");
	} finally {
		globalThis.fetch = originalFetch;
		await t.fire("session_shutdown");
		rmSync(MODELS, { force: true });
	}
});

test("the Anthropic wrapper preserves ordinary API-key request semantics and pre-dispatch cancellation", async () => {
	const t = setup({ accounts: { anthropic: { type: "api_key", key: "sk-ant-api-plain-fixture" } } });
	const streamSimple = t.providerConfigs.get("anthropic").streamSimple;
	const model: any = { provider: "anthropic", api: "anthropic-messages", id: "claude-sonnet-4-6", baseUrl: "https://api.anthropic.com",
		reasoning: false, input: ["text"], contextWindow: 200000, maxTokens: 100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
	const tool = { name: "read", description: "fixture", parameters: { type: "object", properties: {} } };
	const context: any = usesModernAgentContext(PI_HOST_VERSION)
		? { messages: [{ role: "system", content: "PLAIN_API_SYSTEM", toolsAdded: [tool], timestamp: 0 }, { role: "user", content: "fixture", timestamp: 1 }] }
		: { systemPrompt: "PLAIN_API_SYSTEM", tools: [tool], messages: [{ role: "user", content: "fixture", timestamp: 1 }] };
	let captured: any;
	await streamSimple(model, context, { apiKey: "sk-ant-api-plain-fixture", maxRetries: 0, fetch: async (_url: any, init: any) => {
		captured = { headers: Object.fromEntries(new Headers(init.headers)), body: JSON.parse(init.body) };
		return new Response('{"error":{"message":"fixture stop"}}', { status: 400 });
	} }).result();
	assert.ok(captured);
	assert.equal(captured.headers["x-api-key"], "sk-ant-api-plain-fixture");
	assert.equal(captured.headers.authorization, undefined);
	assert.equal(captured.headers["x-app"], undefined);
	assert.equal(captured.body.tools[0].name, "read");
	assert.equal(JSON.stringify(captured.body).includes("x-anthropic-billing-header:"), false);
	const abort = new AbortController(); abort.abort();
	let fetches = 0;
	const stopped = await streamSimple(model, context, { apiKey: "sk-ant-oat01-cancel-fixture", signal: abort.signal, maxRetries: 0,
		fetch: async () => { fetches++; throw new Error("must not dispatch an already cancelled request"); } }).result();
	assert.equal(stopped.stopReason, "aborted", stopped.errorMessage);
	assert.equal(fetches, 0);
});

test("an extension-free Pi subprocess authenticates a numbered Anthropic slot and completes a native tool roundtrip", async () => {
	rmSync(MODELS, { force: true });
	const slotId = "anthropic-account-2";
	const t = setup({ accounts: { [slotId]: { type: "oauth", access: "sk-ant-oat01-private-cli-fixture", refresh: "private-cli-refresh", expires: Date.now() + 3600_000 } } });
	const originalFetch = globalThis.fetch;
	let child: ReturnType<typeof spawn> | undefined;
	try {
		await t.fire("session_start");
		const slot = JSON.parse(readFileSync(MODELS, "utf8")).providers[slotId];
		const modelId = slot.models.find((model: any) => /sonnet/.test(model.id))?.id ?? slot.models[0].id;
		writeFileSync(join(AGENT_DIR, "fixture.txt"), "OAUTH_CLI_RESULT");
		const requests: any[] = [];
		globalThis.fetch = (async (url: any, init: any) => {
			assert.equal(new URL(String(url)).origin, "https://api.anthropic.com");
			const body = JSON.parse(Buffer.from(init.body).toString("utf8"));
			requests.push({ body, headers: Object.fromEntries(new Headers(init.headers)) });
			return new Response(anthropicOAuthFixtureResponse(modelId, requests.length === 1), { headers: { "content-type": "text/event-stream" } });
		}) as typeof fetch;
		const cli = fileURLToPath(new URL("./cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
		child = spawn(process.execPath, [cli, "-p", "--mode", "json", "--no-session", "--no-extensions", "--no-skills", "--no-prompt-templates",
			"--system-prompt", "OAUTH_CLI_SYSTEM", "--model", `${slotId}/${modelId}`, "--tools", "read", "Read fixture.txt then reply DONE"], {
			cwd: AGENT_DIR,
			env: { PATH: process.env.PATH, HOME: AGENT_DIR, PI_CODING_AGENT_DIR: AGENT_DIR, PI_OFFLINE: "1", PI_TELEMETRY: "0", TERM: "dumb", NO_COLOR: "1" },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "", stderr = "";
		child.stdout!.on("data", chunk => { stdout += chunk; });
		child.stderr!.on("data", chunk => { stderr += chunk; });
		const exit = await new Promise<number | null>((resolve, reject) => {
			const timeout = setTimeout(() => { child?.kill("SIGTERM"); reject(new Error("bare Pi OAuth fixture timed out")); }, 30_000);
			child!.once("error", error => { clearTimeout(timeout); reject(error); });
			child!.once("close", code => { clearTimeout(timeout); resolve(code); });
		});
		assert.equal(exit, 0, stderr + stdout);
		assert.match(stdout, /DONE/);
		assert.equal(requests.length, 2, stderr + stdout);
		for (const request of requests) {
			assert.equal(request.headers.authorization, "Bearer sk-ant-oat01-private-cli-fixture");
			assert.equal(request.headers["x-app"], "cli");
			assert.match(JSON.stringify(request.body), /x-anthropic-billing-header:/);
			assert.equal(request.body.tools.find((tool: any) => /read/i.test(tool.name))?.name, "Read");
			assert.equal(JSON.stringify(request).includes(slot.apiKey), false);
		}
		assert.match(JSON.stringify(requests[1].body), /OAUTH_CLI_RESULT/);
	} finally {
		child?.kill("SIGTERM");
		globalThis.fetch = originalFetch;
		await t.fire("session_shutdown");
		rmSync(MODELS, { force: true });
	}
});

test("a disconnected loopback caller aborts its upstream request without a provider failure verdict", async () => {
	rmSync(MODELS, { force: true });
	const t = setup({ accounts: { "anthropic-account-2": { type: "oauth", access: "sk-ant-oat01-cancel-fixture", refresh: "cancel-refresh" } } });
	const originalFetch = globalThis.fetch;
	let req: ReturnType<typeof httpRequest> | undefined;
	let began!: () => void, cancelled!: () => void;
	const started = new Promise<void>(resolve => { began = resolve; });
	const aborted = new Promise<void>(resolve => { cancelled = resolve; });
	try {
		await t.fire("session_start");
		const slot = JSON.parse(readFileSync(MODELS, "utf8")).providers["anthropic-account-2"];
		globalThis.fetch = ((_: any, init: any) => new Promise<Response>((_resolve, reject) => {
			assert.ok(init.signal instanceof AbortSignal);
			init.signal.addEventListener("abort", () => { cancelled(); reject(new DOMException("caller cancelled", "AbortError")); }, { once: true });
			began();
		})) as typeof fetch;
		const url = new URL(slot.baseUrl + "/v1/messages");
		req = httpRequest(url, { method: "POST", headers: { authorization: `Bearer ${slot.apiKey}` } });
		req.on("error", () => {}); req.end("{}");
		await Promise.race([started, wait(2000).then(() => { throw new Error("proxy request did not start"); })]);
		req.destroy();
		await Promise.race([aborted, wait(2000).then(() => { throw new Error("upstream cancellation did not propagate"); })]);
		assert.equal(readDebugLog().some(event => event.kind === "slot_proxy_upstream_failed" && event.reason === "caller cancelled"), false);
	} finally {
		req?.destroy();
		globalThis.fetch = originalFetch;
		await t.fire("session_shutdown");
		rmSync(MODELS, { force: true });
	}
});

test("the proxy refuses a caller that did not come from a slot we published", async () => {
	rmSync(MODELS, { force: true });
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		accounts: {
			"openai-codex-account-2": { type: "oauth", access: "c-tok-2", refresh: "c-ref-2" },
		},
	});
	const realFetch = globalThis.fetch;
	let upstreamCalls = 0;
	try {
		await t.fire("session_start");
		const slot = JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-2"];
		globalThis.fetch = (async () => {
			upstreamCalls++;
			return new Response("{}", { status: 200 });
		}) as typeof fetch;

		const noKey = await callProxy(slot.baseUrl, "/codex/responses", {});
		assert.equal(noKey.status, 401);
		const wrongKey = await callProxy(slot.baseUrl, "/codex/responses", {
			authorization: "Bearer sk-someone-elses-key",
		});
		assert.equal(wrongKey.status, 401);
		assert.equal(wrongKey.body.includes("sk-someone-elses-key"), false);

		const port = new URL(slot.baseUrl).port;
		const unknownSlot = await callProxy(`http://127.0.0.1:${port}/anthropic-account-9`, "/v1/messages", {
			authorization: `Bearer ${slot.apiKey}`,
		});
		assert.equal(unknownSlot.status, 404);

		assert.equal(upstreamCalls, 0, "no refused request may reach an upstream");
	} finally {
		globalThis.fetch = realFetch;
		await t.fire("session_shutdown");
		rmSync(MODELS, { force: true });
	}
});

test("the proxy answers a liveness probe and logs only what went wrong, not every request", async () => {
	rmSync(MODELS, { force: true });
	rmSync(DEBUG_LOG, { force: true });
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		accounts: {
			"openai-codex-account-2": { type: "oauth", access: "c-tok-2", refresh: "c-ref-2" },
		},
		config: { debugLog: true },
	});
	const realFetch = globalThis.fetch;
	try {
		await t.fire("session_start");
		const slot = JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-2"];
		let upstreamStatus = 200;
		globalThis.fetch = (async () => new Response("{}", { status: upstreamStatus })) as typeof fetch;
		const port = new URL(slot.baseUrl).port;

		const probe = await realFetch(`http://127.0.0.1:${port}/`);
		assert.equal(probe.status, 204);
		const ok = await callProxy(slot.baseUrl, "/codex/responses", { authorization: `Bearer ${slot.apiKey}` });
		assert.equal(ok.status, 200);

		const kinds = readDebugLog().map((event) => event.kind);
		assert.equal(kinds.includes("slot_proxy_refused"), false, "the watchdog probe is not a refusal");
		assert.equal(kinds.includes("slot_proxy_forwarded"), false, "a successful request is not logged");

		upstreamStatus = 429;
		const limited = await callProxy(slot.baseUrl, "/codex/responses", { authorization: `Bearer ${slot.apiKey}` });
		assert.equal(limited.status, 429);
		const loggedAfterResponseFinished = () => readDebugLog().some((event) => event.kind === "slot_proxy_forwarded" && event.status === 429);
		for (let i = 0; i < 50 && !loggedAfterResponseFinished(); i++) await wait(20);
		assert.ok(loggedAfterResponseFinished(), "an upstream error is still logged");
	} finally {
		globalThis.fetch = realFetch;
		await t.fire("session_shutdown");
		rmSync(MODELS, { force: true });
	}
});

test("the proxy refuses a WebSocket upgrade so Pi falls back to SSE without a wasted round trip", async () => {
	// external: Pi Codex transport tries WebSocket before POSTing to SSE.
	rmSync(MODELS, { force: true });
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		accounts: {
			"openai-codex-account-2": { type: "oauth", access: "c-tok-2", refresh: "c-ref-2" },
		},
	});
	const realFetch = globalThis.fetch;
	let upstreamCalls = 0;
	try {
		await t.fire("session_start");
		const slot = JSON.parse(readFileSync(MODELS, "utf8")).providers["openai-codex-account-2"];
		globalThis.fetch = (async () => {
			upstreamCalls++;
			return new Response("{}", { status: 200 });
		}) as typeof fetch;
		const response = await callProxy(slot.baseUrl, "/codex/responses", {
			authorization: `Bearer ${slot.apiKey}`,
			upgrade: "websocket",
		});
		assert.equal(response.status, 501);
		assert.equal(upstreamCalls, 0);
	} finally {
		globalThis.fetch = realFetch;
		await t.fire("session_shutdown");
		rmSync(MODELS, { force: true });
	}
});

test("the Codex slot is published with a token-shaped placeholder that carries nothing real", async () => {
	// external: Pi Codex API reads an account id from the key before sending a request.
	rmSync(MODELS, { force: true });
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		accounts: {
			"openai-codex-account-2": {
				type: "oauth",
				access: "c-tok-2",
				refresh: "c-ref-2",
				accountId: "acct-real-9",
			},
		},
	});
	try {
		await t.fire("session_start");
		const published = readFileSync(MODELS, "utf8");
		const slot = JSON.parse(published).providers["openai-codex-account-2"];
		assert.equal(slot.api, "openai-codex-responses");
		const payload = JSON.parse(
			Buffer.from(String(slot.apiKey).split(".")[1], "base64").toString("utf8"),
		);
		assert.equal(payload["https://api.openai.com/auth"].chatgpt_account_id, "pi-multi-account-proxy");
		assert.equal(published.includes("acct-real-9"), false);
		assert.equal(published.includes("c-tok-2"), false);
	} finally {
		await t.fire("session_shutdown");
		rmSync(MODELS, { force: true });
	}
});


const SPENT_CODEX_FLEET: Account = {
	"openai-codex": { type: "oauth", access: "c1", refresh: "r1", accountId: "codex-1" },
	"openai-codex-account-2": { type: "oauth", access: "c2", refresh: "r2", accountId: "codex-2" },
	"openai-codex-account-3": { type: "oauth", access: "c3", refresh: "r3", accountId: "codex-3" },
	anthropic: { type: "oauth", access: "a1", refresh: "ar1" },
};

function spentCodexUsage(provider: string, now: number) {
	return {
		provider,
		family: "codex",
		fetchedAt: now,
		serviceable: false,
		plan: "free",
		primary: { usedPercent: 100, resetAt: now + 5 * 60 * 60 * 1000 },
	};
}

function spentCodexFleetState(now: number, extra: Record<string, unknown> = {}) {
	return {
		stateVersion: 5,
		exhaustedUntilByProvider: {},
		exhaustedUntilByModel: {},
		lastProbeAtByProvider: {},
		invalidatedByProvider: {},
		usageByProvider: {
			"openai-codex": spentCodexUsage("openai-codex", now),
			"openai-codex-account-2": spentCodexUsage("openai-codex-account-2", now),
			"openai-codex-account-3": spentCodexUsage("openai-codex-account-3", now),
			...extra,
		},
		lastSwitches: [],
	};
}

fakeClockTest("two spent siblings cannot rotate onto each other for ever while a live account waits", async () => {
	const now = Date.now();
	const t = setup({
		accounts: SPENT_CODEX_FLEET,
		current: { provider: "openai-codex", id: "gpt-5.5" },
		config: { pendingPollMs: 25, providerOrder: ["openai-codex", "anthropic"] },
		seedState: spentCodexFleetState(now),
	});
	await t.fire("session_start");
	await t.fire("agent_start");

	await finishError(
		t,
		"openai-codex",
		"gpt-5.5",
		"Codex error: The usage limit has been reached",
	);
	await wait(500);

	const switches = t.rec.setModels;
	const perAccount = new Map<string, number>();
	for (const target of switches) {
		const provider = target.split("/")[0];
		perAccount.set(provider, (perAccount.get(provider) ?? 0) + 1);
	}
	for (const [provider, count] of perAccount) {
		assert.ok(
			count <= 1,
			`no account may be rotated onto twice in one chain; ${provider} was chosen ${count} times (${switches.join(", ")})`,
		);
	}
	assert.ok(
		switches.some((target) => target.startsWith("anthropic/")),
		`the live account must be reached once the family is exhausted; got: ${switches.join(", ")}`,
	);
	assert.ok(
		t.rec.continueCalls.length >= 1,
		"and the interrupted task must actually be resumed there",
	);
	assert.ok(
		switches.length <= 3,
		`the live account must be reached without walking the spent ones; got: ${switches.join(", ")}`,
	);
	await t.fire("session_shutdown");
});

test("the resume timer only rotates onto an account it could actually resume on", async () => {
	const now = Date.now();
	const t = setup({
		accounts: SPENT_CODEX_FLEET,
		current: { provider: "openai-codex-account-2", id: "gpt-5.5" },
		config: { pendingPollMs: 25 },
		seedState: spentCodexFleetState(now),
	});
	await t.fire("session_start");
	await t.fire("agent_start");
	const before = t.rec.setModels.length;

	await finishError(
		t,
		"openai-codex-account-2",
		"gpt-5.5",
		"Codex error: The usage limit has been reached",
	);
	await wait(400);

	const chosen = t.rec.setModels.slice(before);
	const spent = chosen.filter((target) => target.startsWith("openai-codex"));
	assert.ok(
		spent.length <= 1,
		`at most the one sibling that gets a real request may be tried; got: ${chosen.join(", ")}`,
	);
	assert.ok(
		t.ctx.model.provider === "anthropic" ||
			chosen.some((target) => target.startsWith("anthropic/")),
		`and the session must land somewhere it can actually work; got current ${t.ctx.model.provider}/${t.ctx.model.id}, switches: ${chosen.join(", ")}`,
	);
	await t.fire("session_shutdown");
});

fakeClockTest("a rotation that reaches nothing usable stops instead of polling for ever", async () => {
	const now = Date.now();
	const t = setup({
		accounts: SPENT_CODEX_FLEET,
		current: { provider: "openai-codex", id: "gpt-5.5" },
		config: { pendingPollMs: 25, maxAutoContinuesPerPrompt: 2 },
		seedState: spentCodexFleetState(now, {
			anthropic: {
				provider: "anthropic",
				family: "anthropic",
				fetchedAt: now,
				serviceable: false,
				primary: { usedPercent: 100, resetAt: now + 5 * 60 * 60 * 1000 },
			},
		}),
	});
	await t.fire("session_start");
	await t.input("go");
	await t.fire("agent_start");

	await finishError(
		t,
		"openai-codex",
		"gpt-5.5",
		"Codex error: The usage limit has been reached",
	);
	await wait(500);

	const settled = t.rec.setModels.length;
	assert.ok(
		settled <= 4,
		`a hopeless fleet must stop rotating, not keep switching; got ${settled} switches (${t.rec.setModels.join(", ")})`,
	);
	await wait(300);
	assert.equal(
		t.rec.setModels.length,
		settled,
		"and once stopped it must stay stopped",
	);
	assert.ok(
		t.rec.notifies.some((message) =>
			/all accounts are cooling down\. This session will retry automatically/.test(message),
		),
		`the user must be told the session is waiting, and for how long; got: ${t.rec.notifies.join(" | ")}`,
	);
	await t.fire("session_shutdown");
});

test("one /multi-account stop is enough to end a rotation", async () => {
	const now = Date.now();
	const t = setup({
		accounts: SPENT_CODEX_FLEET,
		current: { provider: "openai-codex", id: "gpt-5.5" },
		config: { pendingPollMs: 25 },
		seedState: spentCodexFleetState(now, {
			anthropic: {
				provider: "anthropic",
				family: "anthropic",
				fetchedAt: now,
				serviceable: false,
				primary: { usedPercent: 100, resetAt: now + 5 * 60 * 60 * 1000 },
			},
		}),
	});
	await t.fire("session_start");
	await t.fire("agent_start");
	await finishError(
		t,
		"openai-codex",
		"gpt-5.5",
		"Codex error: The usage limit has been reached",
	);
	await wait(80);

	await t.command("stop");
	const atStop = t.rec.setModels.length;
	await wait(300);

	assert.equal(
		t.rec.setModels.length,
		atStop,
		`stop must take on the first attempt; ${t.rec.setModels.length - atStop} further switches happened`,
	);
	assert.equal(
		t.readState().pendingFrom,
		undefined,
		"and nothing may be left armed to restart it",
	);
	await t.fire("session_shutdown");
});


test("a routed compaction asks a few accounts, not the whole fleet", async () => {
	const asked: string[] = [];
	const t = setup({
		accounts: {
			"openai-codex": { type: "oauth", access: "c1", refresh: "r1", accountId: "codex-1" },
			"openai-codex-account-2": { type: "oauth", access: "c2", refresh: "r2", accountId: "codex-2" },
			"openai-codex-account-3": { type: "oauth", access: "c3", refresh: "r3", accountId: "codex-3" },
			anthropic: { type: "oauth", access: "a1", refresh: "ar1" },
			"anthropic-account-2": { type: "oauth", access: "a2", refresh: "ar2" },
			openrouter: { type: "api_key", key: "or-key" },
			zai: { type: "api_key", key: "zai-key" },
		},
		current: { provider: "openai-codex", id: "gpt-5.5" },
		seedCooldownsMsFromNow: { "openai-codex": 60 * 60 * 1000 },
		compactionAuth: { ok: true, apiKey: "test-key" },
		config: { compactionWatchdogMs: 60 },
		compactFn: (_preparation, model) => {
			asked.push((model as any).provider);
			return Promise.reject(new Error("500 the server had an error"));
		},
	});

	const result = await t.fire("session_before_compact", {
		reason: "threshold",
		preparation: { messagesToSummarize: [], firstKeptEntryId: "e1", tokensBefore: 250000 },
		signal: { aborted: false },
	});

	assert.ok(
		asked.length <= 3,
		`a compaction must not walk seven accounts; it asked ${asked.length} (${asked.join(", ")})`,
	);
	assert.ok(asked.length > 0, "and it must genuinely try");
	assert.equal(result?.cancel, true, "with nothing to summarize on, it cancels rather than hangs");
	await t.fire("session_shutdown");
});

test("an account with no balance is not asked to summarize again five seconds later", async () => {
	const asked: string[] = [];
	const t = setup({
		accounts: {
			"openai-codex": { type: "oauth", access: "c1", refresh: "r1", accountId: "codex-1" },
			anthropic: { type: "oauth", access: "a1", refresh: "ar1" },
		},
		current: { provider: "openai-codex", id: "gpt-5.5" },
		seedCooldownsMsFromNow: { "openai-codex": 60 * 60 * 1000 },
		compactionAuth: { ok: true, apiKey: "test-key" },
		config: { compactionWatchdogMs: 60 },
		compactFn: (_preparation, model) => {
			asked.push((model as any).provider);
			return Promise.reject(
				new Error('401: {"type":"CreditsError","message":"Insufficient balance."}'),
			);
		},
	});
	const preparation = {
		messagesToSummarize: [],
		firstKeptEntryId: "e1",
		tokensBefore: 250000,
	};

	await t.fire("session_before_compact", {
		reason: "threshold",
		preparation,
		signal: { aborted: false },
	});
	const firstPass = [...asked];
	assert.ok(
		firstPass.includes("anthropic"),
		`the first pass must have tried it; got: ${firstPass.join(", ")}`,
	);

	asked.length = 0;
	await t.fire("session_before_compact", {
		reason: "threshold",
		preparation,
		signal: { aborted: false },
	});
	assert.equal(
		asked.includes("anthropic"),
		false,
		`an empty wallet does not refill in seconds; it was asked again: ${asked.join(", ")}`,
	);
	await t.fire("session_shutdown");
});

test("compaction recovery subscribes to Pi's public failure event, not its internal event", () => {
	const t = setup({ current: { provider: "openai-codex", id: "gpt-5.6-sol" } });
	assert.equal(t.hasHandler("session_compact_failed"), true);
	assert.equal(t.hasHandler("compaction_end"), false);
});

test("a compaction that answers through neither callback does not switch the guard off", async () => {
	// external: Pi can report cancelled compaction through session_compact_failed without invoking callbacks.
	const t = setup({
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		config: { compactionWatchdogMs: 30 },
		compactSilent: true,
	});
	t.ctx.model.contextWindow = 272_000;
	t.ctx.getSystemPrompt = () => "";

	await t.fire("context", { messages: bigConversation(50) });
	t.setIdle(true);
	await t.fire("agent_settled", {});
	assert.equal(t.rec.compacts.length, 1, "the guard asked for a summary");

	await wait(200);
	assert.ok(
		readDebugLog().some((entry) => entry.kind === "context_guard_compaction_unanswered"),
		"an unanswered compaction must be written off rather than blocking every later one",
	);
	assert.equal(
		t.rec.sent.length,
		1,
		"an unanswered compaction must still resume the interrupted task",
	);
	await t.fire("session_shutdown");
});

test("a failed guard compaction clears demand and backs off before retrying", async () => {
	const t = setup({
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		config: { compactionWatchdogMs: 30 },
		compactSilent: true,
	});
	t.ctx.model.contextWindow = 272_000;
	t.ctx.getSystemPrompt = () => "";

	await t.fire("context", { messages: bigConversation(50) });
	t.setIdle(true);
	await t.fire("agent_settled", {});
	assert.equal(t.rec.compacts.length, 1, "the guard asks once");

	await t.fire("session_compact_failed", {
		reason: "manual",
		aborted: true,
		willRetry: false,
		fromExtension: false,
	});
	await wait(0);
	assert.equal(
		t.rec.sent.length,
		1,
		"a cancelled guard compaction must still resume the interrupted task",
	);
	await t.fire("context", { messages: bigConversation(50) });
	await t.fire("agent_settled", {});
	assert.equal(
		t.rec.compacts.length,
		1,
		"the next settled boundary must not immediately repeat a failed compaction",
	);
	await t.fire("session_shutdown");
});

test("a summarizer answering after its request was written off cannot settle the next compaction", async () => {
	const realNow = Date.now;
	let clockOffsetMs = 0;
	mock.method(Date, "now", () => realNow() + clockOffsetMs);
	try {
		const t = setup({
			current: { provider: "openai-codex", id: "gpt-5.6-sol" },
			config: { compactionWatchdogMs: 600_000 },
			compactSilent: true,
		});
		t.ctx.model.contextWindow = 272_000;
		t.ctx.getSystemPrompt = () => "";

		await t.fire("context", { messages: bigConversation(50) });
		t.setIdle(true);
		await t.fire("agent_settled", {});
		assert.equal(t.rec.compacts.length, 1, "the guard asked for a summary");

		await t.fire("session_compact_failed", {
			reason: "manual",
			aborted: true,
			willRetry: false,
			fromExtension: false,
		});
		await wait(0);
		const sentAfterFirstWriteOff = t.rec.sent.length;
		await t.fire("agent_end", {
			messages: [{ role: "assistant", stopReason: "stop", content: [] }],
		});

		clockOffsetMs = 10 * 60_000;
		await t.fire("context", { messages: bigConversation(50) });
		await t.fire("agent_settled", {});
		assert.equal(t.rec.compacts.length, 2, "after the backoff the guard asks again");

		const lateAnswerFromFirstRequest = t.rec.compacts[0].onComplete as (r: unknown) => void;
		lateAnswerFromFirstRequest({ summary: "late summary" });
		await wait(0);
		assert.equal(
			t.rec.sent.length,
			sentAfterFirstWriteOff,
			"a late answer from the written-off request must not dispatch the running compaction's continuation",
		);
		await t.fire("agent_settled", {});
		assert.equal(
			t.rec.compacts.length,
			2,
			"a late answer from the written-off request must not free the guard to start a third compaction",
		);
		assert.ok(
			readDebugLog().some((entry) => entry.kind === "context_guard_stale_callback"),
			"the ignored answer is recorded",
		);
		await t.fire("session_shutdown");
	} finally {
		mock.restoreAll();
	}
});

test("an unanswered guard compaction still resumes the interrupted task", async () => {
	const t = setup({
		current: { provider: "openai-codex", id: "gpt-5.6-sol" },
		config: { compactionWatchdogMs: 30 },
		compactSilent: true,
	});
	t.ctx.model.contextWindow = 272_000;
	t.ctx.getSystemPrompt = () => "";

	await t.fire("context", { messages: bigConversation(50) });
	t.setIdle(true);
	await t.fire("agent_settled", {});
	assert.equal(t.rec.compacts.length, 1, "the guard asked for a summary");

	await wait(200);
	assert.ok(
		readDebugLog().some((entry) => entry.kind === "context_guard_compaction_unanswered"),
		"an unanswered compaction must be written off rather than blocking every later one",
	);
	assert.equal(
		t.rec.sent.length,
		1,
		"a hung summarizer must not leave the session parked in Working",
	);
	await t.fire("session_shutdown");
});


const WIDE_FLEET: Account = {
	anthropic: { type: "oauth", access: "a1", refresh: "r1" },
	"anthropic-account-2": { type: "oauth", access: "a2", refresh: "r2" },
	"openai-codex": { type: "oauth", access: "c1", refresh: "r3", accountId: "codex-1" },
	"openai-codex-account-2": { type: "oauth", access: "c2", refresh: "r4", accountId: "codex-2" },
	"openai-codex-account-3": { type: "oauth", access: "c3", refresh: "r5", accountId: "codex-3" },
	"openai-codex-account-4": { type: "oauth", access: "c4", refresh: "r7", accountId: "codex-4" },
	"openai-codex-account-5": { type: "oauth", access: "c5", refresh: "r8", accountId: "codex-5" },
	"openai-codex-account-6": { type: "oauth", access: "c6", refresh: "r9", accountId: "codex-6" },
	"openai-codex-account-7": { type: "oauth", access: "c7", refresh: "r10", accountId: "codex-7" },
	"kimi-coding": { type: "api_key", key: "k1" },
	"kimi-coding-account-2": { type: "oauth", access: "k2", refresh: "r6" },
	cursor: { type: "oauth", access: "cu", refresh: "r11" },
	openrouter: { type: "api_key", key: "or" },
	zai: { type: "api_key", key: "z" },
	minimax: { type: "api_key", key: "m" },
};

test("a session that acts and acts without a single request reaching a provider stops itself", async () => {
	const t = setup({
		accounts: WIDE_FLEET,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { pendingPollMs: 25, cooldownMs: 1, maxAutoContinuesPerPrompt: 99 },
	});
	await t.fire("session_start");
	t.beforeReq({ messages: [] });

	for (let i = 0; i < 20; i++) {
		await t.fire("agent_start");
		await finishError(
			t,
			t.ctx.model.provider,
			t.ctx.model.id,
			"You have hit your usage limit. Try again later.",
		);
		if (t.rec.notifies.some((message) => /has STOPPED itself/.test(message))) break;
	}

	assert.ok(
		t.rec.notifies.some((message) => /has STOPPED itself/.test(message)),
		`the session must stop itself rather than keep acting; got: ${t.rec.notifies.slice(-3).join(" | ")}`,
	);
	const stopped = readDebugLog().filter((entry) => entry.kind === "governor_stopped");
	assert.ok(stopped.length > 0, "and it must be recorded, not only shown");

	const settled = t.rec.setModels.length;
	await wait(250);
	assert.equal(
		t.rec.setModels.length,
		settled,
		"nothing may keep switching after the governor has stopped the session",
	);
	assert.equal(t.readState().pendingFrom, undefined, "and nothing may be left armed");
	await t.fire("session_shutdown");
});

test("stopping never eats the words the user typed", async () => {
	const cooling: Record<string, number> = {};
	for (const provider of Object.keys(WIDE_FLEET)) cooling[provider] = 10 * 60 * 1000;
	const t = setup({
		accounts: WIDE_FLEET,
		current: { provider: "openrouter", id: "glm-5.1" },
		config: { pendingPollMs: 25, maxAutoContinuesPerPrompt: 99 },
		seedCooldownsMsFromNow: cooling,
	});
	await t.fire("session_start");

	const input = await t.input("this sentence stays in Pi's transcript");
	assert.equal(input?.action, "continue", "Pi, not the extension, must own the message");
	assert.equal(t.rec.sent.length, 0, "the extension must not make a private copy");

	await t.command("stop");
	const stop = t.rec.notifies.at(-1) ?? "";
	assert.doesNotMatch(stop, /held .*not sent/i);
	await t.fire("session_shutdown");
});

test("a working session is never stopped by the governor", async () => {
	const t = setup({
		accounts: WIDE_FLEET,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { pendingPollMs: 25, cooldownMs: 1, maxAutoContinuesPerPrompt: 99 },
	});
	await t.fire("session_start");
	await t.fire("agent_start");

	for (let i = 0; i < 20; i++) {
		await t.fire("agent_start");
		t.beforeReq({ messages: [] });
		await finishError(
			t,
			t.ctx.model.provider,
			t.ctx.model.id,
			"You have hit your usage limit. Try again later.",
		);
	}

	assert.equal(
		t.rec.notifies.some((message) => /has STOPPED itself/.test(message)),
		false,
		`a session whose requests are reaching providers must never be stopped: ${t.rec.notifies.slice(-2).join(" | ")}`,
	);
	await t.fire("session_shutdown");
});

test("the governor stays dormant on a host that never reports requests", async () => {
	const t = setup({
		accounts: WIDE_FLEET,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { pendingPollMs: 25, cooldownMs: 1, maxAutoContinuesPerPrompt: 99 },
	});
	await t.fire("session_start");

	for (let i = 0; i < 20; i++) {
		await t.fire("agent_start");
		await finishError(
			t,
			t.ctx.model.provider,
			t.ctx.model.id,
			"You have hit your usage limit. Try again later.",
		);
	}

	assert.equal(
		t.rec.notifies.some((message) => /has STOPPED itself/.test(message)),
		false,
		"an invariant that cannot see its own signal must not act on it",
	);
	await t.fire("session_shutdown");
});

test("a user message re-enables everything the governor stopped", async () => {
	const t = setup({
		accounts: WIDE_FLEET,
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: { pendingPollMs: 25, cooldownMs: 1, maxAutoContinuesPerPrompt: 99 },
	});
	await t.fire("session_start");
	t.beforeReq({ messages: [] });
	for (let i = 0; i < 20; i++) {
		await t.fire("agent_start");
		await finishError(
			t,
			t.ctx.model.provider,
			t.ctx.model.id,
			"You have hit your usage limit. Try again later.",
		);
		if (t.rec.notifies.some((message) => /has STOPPED itself/.test(message))) break;
	}
	assert.ok(t.rec.notifies.some((message) => /has STOPPED itself/.test(message)));

	await t.command("status");
	assert.ok(
		t.rec.notifies.at(-1)?.includes("Governor: STOPPED"),
		`status must be able to say the session stopped itself; got: ${t.rec.notifies.at(-1)}`,
	);

	await t.input("carry on then");
	await t.command("status");
	assert.ok(
		t.rec.notifies.at(-1)?.includes("Governor: running"),
		`a user message must re-enable the machinery; got: ${t.rec.notifies.at(-1)}`,
	);
	await t.fire("session_shutdown");
});

test("session_start does not inject a private controller contract into Pi context", async () => {
 const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" } });
 await t.fire("session_start");
 assert.equal(t.ctx.controllerProvider, undefined);
 assert.equal(t.rec.catalogSnapshots.length, 0, "no private catalog channel to another extension");
 await t.fire("session_shutdown");
});

test("an OAuth failure resolving after manual selection cannot revive the old continuation", async () => {
 const t=setup({current:{provider:'anthropic',id:'claude-opus-4-8'}});
 let release!: (value:any)=>void;
 let entered!: ()=>void;
 const started=new Promise<void>(resolve=>entered=resolve);
 t.ctx.modelRegistry.authStorage.forceRefreshProvider=async()=>{entered();return new Promise(resolve=>release=resolve);};
 const message=assistantError('anthropic','claude-opus-4-8','401 authentication token has been invalidated');
 const pending=t.fire('message_end',{message});
 await started;
 await t.command('next');
 const manual=t.ctx.model.provider+'/'+t.ctx.model.id;
 release({status:'refreshed'});
 await pending;
 t.setIdle(true);await t.fire('agent_end',{messages:[message]});
 assert.equal(t.ctx.model.provider+'/'+t.ctx.model.id,manual);
 assert.equal(t.rec.continueCalls.length,0,'a refresh from the old chain cannot resume work under a new manual selection');
 assert.equal(t.readState().pendingFrom,undefined);
 await t.fire('session_shutdown');
});

test("OAuth recovery cannot restart a session after shutdown",async()=>{
 const t=setup({current:{provider:'anthropic',id:'claude-opus-4-8'}});
 let release!:(value:any)=>void;let entered!:()=>void;
 const started=new Promise<void>(r=>entered=r);
 t.ctx.modelRegistry.authStorage.forceRefreshProvider=async()=>{entered();return new Promise(r=>release=r)};
 const message=assistantError('anthropic','claude-opus-4-8','401 authentication token has been invalidated');
 const pending=t.fire('message_end',{message});await started;await t.fire('session_shutdown');
 release({status:'refreshed'});await pending;t.setIdle(true);await t.fire('agent_end',{messages:[message]});
 assert.equal(t.rec.continueCalls.length,0);assert.equal(t.rec.sent.length,0);
});

test("late failure from a previously selected managed provider cannot move the user's current route",async()=>{
 const t=setup({current:{provider:'anthropic',id:'claude-opus-4-8'}});
 await t.command('next');const chosen=t.ctx.model.provider+'/'+t.ctx.model.id;const count=t.rec.setModels.length;
 await finishError(t,'anthropic','claude-opus-4-8','429 usage limit');
 assert.equal(t.ctx.model.provider+'/'+t.ctx.model.id,chosen);assert.equal(t.rec.setModels.length,count);assert.equal(t.rec.continueCalls.length,0);
 await t.fire('session_shutdown');
});

test("a delayed quota response cannot bench a replacement login", async () => {
 const t = setup({ accounts: ONE_ACCOUNT, current: { provider: "anthropic", id: "claude-opus-4-8" }, config: { showUsage: true } });
 const originalFetch = globalThis.fetch;
 let release!: (value: Response) => void;
 let entered!: () => void;
 const started = new Promise<void>(resolve => entered = resolve);
 globalThis.fetch = (async () => { entered(); return new Promise<Response>(resolve => release = resolve); }) as typeof fetch;
 try {
  const pending = t.command("usage refresh");
  await started;
  writeFileSync(AUTH, JSON.stringify({ anthropic: { type: "oauth", access: "replacement-access", refresh: "replacement-refresh" } }));
  release(new Response(JSON.stringify({ five_hour: { utilization: 100, resets_at: new Date(Date.now() + 3600000).toISOString() } }), { status: 200 }));
  await pending;
  assert.equal(t.readState().exhaustedUntilByProvider?.anthropic, undefined, "quota from the old login cannot exhaust the replacement");
  assert.equal(t.readState().usageByProvider?.anthropic, undefined);
 } finally { globalThis.fetch = originalFetch; await t.fire("session_shutdown"); }
});

test("a new session in the same host can recover after the previous session shut down", async () => {
 const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" } });
 await t.fire("session_shutdown");
 await t.fire("session_start");
 const model = t.ctx.model;
 const before = t.rec.setModels.length;
 await finishError(t, model.provider, model.id, "429 usage limit");
 assert.ok(t.rec.setModels.length > before);
 await t.fire("session_shutdown");
});

test("concurrent OAuth recovery requests share one forced refresh", async () => {
 const t = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" } });
 let release!: (value: any) => void;
 let entered!: () => void;
 let calls = 0;
 const started = new Promise<void>(resolve => entered = resolve);
 t.ctx.modelRegistry.authStorage.forceRefreshProvider = async () => { calls++; entered(); return new Promise(resolve => release = resolve); };
 const first = t.fire("message_end", { message: assistantError("anthropic", "claude-opus-4-8", "401 authentication token has been invalidated") });
 await started;
 const second = t.fire("message_end", { message: assistantError("anthropic", "claude-opus-4-8", "401 authentication token has been invalidated") });
 await t.fire("session_shutdown");
 assert.equal(calls, 1);
 release({ status: "refreshed" });
 await Promise.all([first, second]);
 assert.equal(t.rec.continueCalls.length, 0);
});


test("two extension instances retain each other's newly observed account failures", async () => {
 const a = setup({ current: { provider: "anthropic", id: "claude-opus-4-8" }, config: { autoContinue: false } });
 const b = setup({ current: { provider: "openai-codex-account-2", id: "gpt-5.5" }, config: { autoContinue: false } });
 await finishError(a, "anthropic", "claude-opus-4-8", "429 usage limit");
 const first = a.readState().exhaustedUntilByProvider.anthropic;
 await finishError(b, "openai-codex-account-2", "gpt-5.5", "429 usage limit");
 const state = b.readState();
 assert.equal(state.exhaustedUntilByProvider.anthropic, first);
 assert.ok(state.exhaustedUntilByProvider["openai-codex-account-2"] > Date.now());
 await a.fire("session_shutdown");
 assert.ok(a.readState().exhaustedUntilByProvider["openai-codex-account-2"] > Date.now());
 await b.fire("session_shutdown");
});


async function onFakeClock(body: (tick: (ms: number) => Promise<void>) => Promise<void>) {
	mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
	const tick = async (ms: number) => {
		for (let elapsed = 0; elapsed < ms; elapsed += 100) {
			mock.timers.tick(Math.min(100, ms - elapsed));
			for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
		}
	};
	fakeTick = tick;
	try { await body(tick); } finally { fakeTick = undefined; mock.timers.reset(); }
}

const QUOTA_ERROR = "429 usage limit reached";
const QUOTA_CONFIG = { cooldownMs: 60_000, probeCooldownMs: 60_000, pendingPollMs: 30_000 };

type QuotaTimerTrace = { scheduled: Array<{ id: number; delay: number; at: number }>; executed: Array<{ id: number; delay: number; at: number }> };
async function onQuotaFakeClock(body: (tick: (ms: number) => Promise<void>, trace: QuotaTimerTrace) => Promise<void>) {
	await onFakeClock(async (tick) => {
		const trace: QuotaTimerTrace = { scheduled: [], executed: [] };
		const original = globalThis.setTimeout;
		globalThis.setTimeout = ((callback: (...args: any[]) => void, delay = 0, ...args: any[]) => {
			const id = trace.scheduled.length + 1;
			trace.scheduled.push({ id, delay, at: Date.now() });
			return original(function (this: unknown, ...callbackArgs: any[]) {
				trace.executed.push({ id, delay, at: Date.now() });
				callback.apply(this, callbackArgs);
			}, delay, ...args);
		}) as typeof setTimeout;
		try { await body(tick, trace); } finally { globalThis.setTimeout = original; }
	});
}
function assertQuotaResumed(t: ReturnType<typeof setup>, trace: QuotaTimerTrace) {
	const actual = t.rec.continueCalls.length + t.rec.sent.length;
	if (actual === 1) return;
	let state: any;
	try {
		const parsed: unknown = JSON.parse(readFileSync(STATE, "utf8"));
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) state = parsed;
	} catch {
	}
	const diagnostic = {
		now: Date.now(),
		stateReadable: !!state,
		timers: trace,
		persistedResume: {
			pendingFrom: !!state?.pendingFrom,
			pendingReason: !!state?.pendingReason,
			pendingSince: typeof state?.pendingSince === "number" ? state.pendingSince : null,
			continueCalls: t.rec.continueCalls.length,
			sent: t.rec.sent.length,
		},
		cooldown: {
			anthropic: typeof state?.exhaustedUntilByProvider?.anthropic === "number" ? state.exhaustedUntilByProvider.anthropic : null,
			model: typeof state?.exhaustedUntilByModel?.["anthropic/claude-opus-4-8"] === "number" ? state.exhaustedUntilByModel["anthropic/claude-opus-4-8"] : null,
			lastProbe: typeof state?.lastProbeAtByProvider?.anthropic === "number" ? state.lastProbeAtByProvider.anthropic : null,
		},
		activeFixtures: activeFixtures(),
	};
	assert.equal(actual, 1, `resumes once the account is back: ${JSON.stringify(diagnostic)}`);
}

test("quota auto-resume failure includes safe clock, timer, state and fixture diagnostics", async () => {
	const previous = setup({ accounts: ONE_ACCOUNT });
	assert.ok(activeFixtures().some((fixture) => fixture.id === previous.fixtureId));
	await previous.fire("session_shutdown");
	assert.ok(!activeFixtures().some((fixture) => fixture.id === previous.fixtureId));
	await previous.fire("session_start");
	assert.ok(activeFixtures().some((fixture) => fixture.id === previous.fixtureId));
	await previous.fire("session_shutdown");
	const t = setup({ accounts: ONE_ACCOUNT });
	writeFileSync(STATE, JSON.stringify({
		pendingFrom: "SECRET-PENDING", pendingReason: "SECRET-REASON",
		exhaustedUntilByProvider: { anthropic: 123456 },
		exhaustedUntilByModel: { "anthropic/claude-opus-4-8": 234567 },
		lastProbeAtByProvider: { anthropic: 345678 },
	}));
	await onQuotaFakeClock(async (tick, trace) => {
		setTimeout(() => {}, 100);
		setTimeout(() => {}, 500);
		await tick(100);
		let message = "";
		try { assertQuotaResumed(t, trace); } catch (error) { message = String(error); }
		assert.match(message, /"now":\d+/);
		assert.match(message, /"scheduled":\[\{"id":1,"delay":100,"at":\d+\},\{"id":2,"delay":500,"at":\d+\}\]/);
		assert.match(message, /"executed":\[\{"id":1,"delay":100,"at":\d+\}\]/);
		assert.match(message, /"stateReadable":true/);
		assert.match(message, /"pendingFrom":true/);
		assert.match(message, /"pendingReason":true/);
		assert.match(message, /"anthropic":123456/);
		assert.match(message, /"model":234567/);
		assert.match(message, /"lastProbe":345678/);
		assert.match(message, /"persistedResume":/);
		const diagnostic = JSON.parse(message.match(/resumes once the account is back: (\{[^\n]+\})/)![1]);
		assert.ok(diagnostic.activeFixtures.some((fixture: { id: number; line: number | null }) => fixture.id === t.fixtureId && fixture.line !== null));
		assert.ok(!diagnostic.activeFixtures.some((fixture: { id: number }) => fixture.id === previous.fixtureId));
		assert.equal(diagnostic.timers.scheduled[0].at + 100, diagnostic.now);
		assert.equal(diagnostic.timers.executed[0].at, diagnostic.now);
		assert.doesNotMatch(message, /SECRET-|a-tok-1|a-ref-1/);
		writeFileSync(STATE, "{invalid");
		assert.throws(() => assertQuotaResumed(t, trace), /"stateReadable":false/);
	});
	await t.fire("session_shutdown");
});

test("quota auto-resume: no goal, all accounts exhausted -> one continuation at the reset, never earlier", async () => {
	const t = setup({ accounts: ONE_ACCOUNT, current: { provider: "anthropic", id: "claude-opus-4-8" }, config: QUOTA_CONFIG });
	await onQuotaFakeClock(async (tick, trace) => {
		await finishError(t, "anthropic", "claude-opus-4-8", QUOTA_ERROR);
		assert.ok(t.readState().pendingFrom, "the stopped turn is parked, not dropped");
		await tick(50_000);
		assert.equal(t.rec.continueCalls.length + t.rec.sent.length, 0, "no probe or resume before the reset");
		await tick(15_000);
		assertQuotaResumed(t, trace);
		await tick(600_000);
		assert.equal(t.rec.continueCalls.length + t.rec.sent.length, 1, "exactly once: no double resume");
		assert.equal(t.readState().pendingFrom, undefined);
	});
	await t.fire("session_shutdown");
});

test("quota auto-resume: repeated exhaustion cycles each resume exactly once", async () => {
	const t = setup({ accounts: ONE_ACCOUNT, current: { provider: "anthropic", id: "claude-opus-4-8" }, config: QUOTA_CONFIG });
	await onFakeClock(async (tick) => {
		for (let cycle = 1; cycle <= 3; cycle++) {
			await finishError(t, "anthropic", "claude-opus-4-8", QUOTA_ERROR);
			await tick(70_000);
			assert.equal(t.rec.continueCalls.length + t.rec.sent.length, cycle, `cycle ${cycle} resumed once`);
			await t.fire("before_agent_start", {});
		}
		await tick(600_000);
		assert.equal(t.rec.continueCalls.length + t.rec.sent.length, 3);
	});
	await t.fire("session_shutdown");
});

test("quota auto-resume: an Anthropic API key out of credit is not re-sent a turn on the 10-minute probe ceiling", async () => {
	const t = setup({
		accounts: { anthropic: { type: "api_key", key: "k1" } },
		current: { provider: "anthropic", id: "claude-haiku-5-5" },
		hostModelsByProvider: { anthropic: ["claude-haiku-5-5"] },
	});
	await onFakeClock(async (tick) => {
		await finishError(
			t,
			"anthropic",
			"claude-haiku-5-5",
			'400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}',
		);
		assert.ok(t.readState().pendingFrom, "precondition: the stopped turn is parked");
		await tick(15 * 60_000);
		assert.equal(
			t.rec.continueCalls.length + t.rec.sent.length,
			0,
			"an unobservable credit balance is not declared usable again by the recheck ceiling",
		);
	});
	await t.fire("session_shutdown");
});

test("quota auto-resume: a message the user types meanwhile cancels the automatic resume", async () => {
	const t = setup({ accounts: ONE_ACCOUNT, current: { provider: "anthropic", id: "claude-opus-4-8" }, config: QUOTA_CONFIG });
	await onFakeClock(async (tick) => {
		await finishError(t, "anthropic", "claude-opus-4-8", QUOTA_ERROR);
		await tick(20_000);
		assert.ok(t.readState().pendingFrom, "precondition: a resume is armed");
		await t.input("do something else instead");
		await tick(600_000);
		assert.equal(t.rec.continueCalls.length, 0, "the user owns the session; nothing is resumed behind their back");
		assert.equal(t.readState().pendingFrom, undefined);
	});
	await t.fire("session_shutdown");
});

test("quota auto-resume: with two accounts the first to recover resumes, once", async () => {
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-4-8" },
		config: QUOTA_CONFIG,
		seedCooldownsMsFromNow: { anthropic: 40_000, "openai-codex-account-2": 3_600_000 },
	});
	await onFakeClock(async (tick) => {
		await finishError(t, "anthropic", "claude-opus-4-8", QUOTA_ERROR);
		await tick(30_000);
		assert.equal(t.rec.continueCalls.length + t.rec.sent.length, 0);
		await tick(30_000);
		assert.equal(t.rec.continueCalls.length + t.rec.sent.length, 1);
		await tick(900_000);
		assert.equal(t.rec.continueCalls.length + t.rec.sent.length, 1);
	});
	await t.fire("session_shutdown");
});

test("expired OAuth access token triggers forced refresh and retries on the same account when refresh succeeds", async () => {
	const accounts: Account = {
		"anthropic-account-2": {
			type: "oauth",
			access: "expired-access",
			refresh: "working-refresh",
		},
		"openai-codex": {
			type: "oauth",
			access: "live-codex",
			refresh: "codex-refresh",
			accountId: "c1",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic-account-2", id: "claude-opus-5-5" },
		forceRefreshResults: { "anthropic-account-2": { status: "refreshed" } },
	});
	await finishError(
		t,
		"anthropic-account-2",
		"claude-opus-5-5",
		'401 {"type":"error","error":{"type":"authentication_error","message":"OAuth access token has expired. Re-authenticate to continue."}}',
	);
	assert.deepEqual(t.rec.setModels, []);
	assert.equal(t.rec.continueCalls.length, 1);
	assert.ok(!t.readState().invalidatedByProvider?.["anthropic-account-2"]);
	await t.fire("session_shutdown");
});

test("expired OAuth access token with terminal refresh error invalidates immediately and emits pi:auth:invalidated:v1", async () => {
	const accounts: Account = {
		"anthropic-account-2": {
			type: "oauth",
			access: "expired-access",
			refresh: "dead-refresh",
		},
		"openai-codex": {
			type: "oauth",
			access: "live-codex",
			refresh: "codex-refresh",
			accountId: "c1",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic-account-2", id: "claude-opus-5-5" },
		config: { autoContinue: false },
		forceRefreshResults: {
			"anthropic-account-2": {
				status: "terminal",
				error: "invalid_grant: refresh token revoked",
			},
		},
	});
	const invalidated: any[] = [];
	t.onBus("pi:auth:invalidated:v1", (payload) => invalidated.push(payload));
	await finishError(
		t,
		"anthropic-account-2",
		"claude-opus-5-5",
		'401 {"type":"error","error":{"type":"authentication_error","message":"OAuth access token has expired. Re-authenticate to continue."}}',
	);
	assert.ok(t.readState().invalidatedByProvider?.["anthropic-account-2"]);
	assert.equal(invalidated.length, 1);
	assert.equal(invalidated[0].provider, "anthropic-account-2");
	assert.equal(invalidated[0].family, "anthropic");
	assert.match(invalidated[0].reason, /invalid_grant/);
	await t.fire("session_shutdown");
});

test("pi:auth:updated:v1 clears invalidation and cooldown once new credentials are persisted", async () => {
	const accounts: Account = {
		"anthropic-account-2": {
			type: "oauth",
			access: "expired-access",
			refresh: "dead-refresh",
		},
	};
	const t = setup({
		accounts,
		current: { provider: "anthropic-account-2", id: "claude-opus-5-5" },
		config: { autoContinue: false },
		forceRefreshResults: {
			"anthropic-account-2": {
				status: "terminal",
				error: "invalid_grant",
			},
		},
	});
	await finishError(
		t,
		"anthropic-account-2",
		"claude-opus-5-5",
		'401 {"type":"error","error":{"type":"authentication_error","message":"OAuth access token has expired. Re-authenticate to continue."}}',
	);
	assert.ok(t.readState().invalidatedByProvider?.["anthropic-account-2"]);
	writeFileSync(
		AUTH,
		JSON.stringify({
			"anthropic-account-2": {
				type: "oauth",
				access: "fresh-access",
				refresh: "fresh-refresh",
				expires: Date.now() + 3_600_000,
			},
		}),
	);
	t.emitBus("pi:auth:updated:v1", { provider: "anthropic-account-2" });
	assert.ok(!t.readState().invalidatedByProvider?.["anthropic-account-2"]);
	assert.ok(!t.readState().exhaustedUntilByProvider?.["anthropic-account-2"]);
	await t.fire("session_shutdown");
});

test("accounts, status, and shared state clearly distinguish oauth vs api_key slots", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "oa-1", refresh: "or-1" },
			"anthropic-account-2": { type: "api_key", key: "sk-ant-api-2" },
		},
		current: { provider: "anthropic", id: "claude-opus-5-5" },
		config: { autoContinue: false },
	});
	await t.command("accounts");
	const table = t.rec.notifies.at(-1) ?? "";
	assert.match(table, /Slot\s+Auth\s+Alias/);
	assert.match(table, /anthropic\s+oauth\b/);
	assert.match(table, /anthropic-account-2\s+api_key\b/);

	await t.command("status");
	const status = t.rec.notifies.at(-1) ?? "";
	assert.match(status, /Current: anthropic\/claude-opus-5-5 \[oauth\]/);
	assert.match(status, /anthropic \[oauth\]/);
	assert.match(status, /anthropic-account-2 \[api_key\]/);

	const persisted = t.readState();
	assert.equal(persisted.authTypeByProvider?.anthropic, "oauth");
	assert.equal(persisted.authTypeByProvider?.["anthropic-account-2"], "api_key");
	await t.fire("session_shutdown");
});

test("pi:auth:updated:v1 with activate automatically moves idle main thread from fallback to newly authenticated provider", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "expired-1", refresh: "dead-1" },
			google: { type: "api_key", key: "google-free-key" },
		},
		current: { provider: "google", id: "gemini-4-neon" },
		hostModelsByProvider: {
			anthropic: ["claude-opus-5-5", "claude-sonnet-5-5"],
			google: ["gemini-4-neon"],
		},
		config: { autoContinue: false },
	});
	await t.fire("session_start", { reason: "startup" });
	t.setCurrent("google", "gemini-4-neon");
	writeFileSync(
		AUTH,
		JSON.stringify({
			anthropic: {
				type: "oauth",
				access: "fresh-anthropic-access",
				refresh: "fresh-anthropic-refresh",
				expires: Date.now() + 3_600_000,
			},
			google: { type: "api_key", key: "google-free-key" },
		}),
	);
	t.emitBus("pi:auth:updated:v1", { provider: "anthropic", activate: true });
	await new Promise((resolve) => setImmediate(resolve));
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(t.ctx.model?.provider, "anthropic");
	await t.fire("session_shutdown");
});

test("idle main thread moves away immediately when its active account becomes invalidated", async () => {
	const t = setup({
		accounts: {
			anthropic: { type: "oauth", access: "expired-1", refresh: "dead-1" },
			"anthropic-account-2": { type: "api_key", key: "live-api-key-2" },
		},
		current: { provider: "anthropic", id: "claude-opus-5-5" },
		hostModelsByProvider: {
			anthropic: ["claude-opus-5-5"],
			"anthropic-account-2": ["claude-opus-5-5"],
		},
		config: { autoContinue: false },
		forceRefreshResults: {
			anthropic: { status: "terminal", error: "invalid_grant" },
		},
	});
	t.setIdle(true);
	await finishError(
		t,
		"anthropic",
		"claude-opus-5-5",
		'401 {"type":"error","error":{"type":"authentication_error","message":"OAuth access token has expired. Re-authenticate to continue."}}',
	);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(t.ctx.model?.provider, "anthropic-account-2");
	await t.fire("session_shutdown");
});

test("startup publishes Claude models the account lists but the host catalog lacks, with the nearest sibling's limits", async () => {
	rmSync(MODELS, { force: true });
	const originalFetch = globalThis.fetch;
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		if (String(input).startsWith("https://api.anthropic.com/v1/models")) {
			return new Response(JSON.stringify({ data: [{ id: "claude-opus-5-6" }, { id: "claude-opus-5-5" }] }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}
		return originalFetch(input, init);
	}) as typeof fetch;
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-5-5" },
		accounts: { anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" } },
		config: { autoDiscoverModels: true },
	});
	try {
		await t.fire("session_start");
		const models = JSON.parse(readFileSync(MODELS, "utf8")).providers.anthropic.models;
		const added = models.find((model: any) => model.id === "claude-opus-5-6");
		const sibling = models.find((model: any) => model.id === "claude-opus-5-5");
		assert.ok(added, "the account's newer Claude model must be published");
		assert.ok(sibling);
		assert.equal(added.contextWindow, sibling.contextWindow);
		assert.equal(added.maxTokens, sibling.maxTokens);
		assert.equal(added.reasoning, sibling.reasoning);
	} finally {
		globalThis.fetch = originalFetch;
		await t.fire("session_shutdown");
		rmSync(MODELS, { force: true });
	}
});

for (const [name, branch, expected, early] of [
	["a new session goes to the saved default once its model is published", [
		{ type: "model_change", provider: "anthropic", modelId: "claude-opus-5-5" },
	], "claude-opus-5-6"],
	["a session with messages keeps the model it was on", [
		{ type: "model_change", provider: "anthropic", modelId: "claude-opus-5-5" },
		{ type: "message", message: { role: "user", content: "oi" } },
	], "claude-opus-5-5"],
	["a message sent while a new session opens still gets the saved default", [
		{ type: "model_change", provider: "anthropic", modelId: "claude-opus-5-5" },
	], "claude-opus-5-6", true],
] as const) {
	test(`startup on Pi's fallback model: ${name}`, async () => {
		rmSync(MODELS, { force: true });
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			if (String(input).startsWith("https://api.anthropic.com/v1/models")) {
				return new Response(JSON.stringify({ data: [{ id: "claude-opus-5-6" }, { id: "claude-opus-5-5" }] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			return originalFetch(input, init);
		}) as typeof fetch;
		const t = setup({
			current: { provider: "anthropic", id: "claude-opus-5-5" },
			accounts: { anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" } },
			config: { autoDiscoverModels: true },
			settings: { defaultProvider: "anthropic", defaultModel: "claude-opus-5-6" },
		});
		t.ctx.sessionManager = { getBranch: () => [...branch], getSessionId: () => "fresh" };
		try {
			const opened = t.fire("session_start", { reason: "startup" });
			if (early) {
				await t.fire("before_agent_start");
				assert.equal(t.ctx.model.id, expected, "the first turn already runs on it");
			}
			await opened;
			assert.equal(t.ctx.model.id, expected);
		} finally {
			globalThis.fetch = originalFetch;
			await t.fire("session_shutdown");
			rmSync(MODELS, { force: true });
		}
	});
}

test("the Claude catalog belongs to its account and a failing API is retried only after the interval", async () => {
	rmSync(MODELS, { force: true });
	const originalFetch = globalThis.fetch;
	let calls = 0;
	let reply: () => Response = () => new Response("down", { status: 503 });
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		if (String(input).startsWith("https://api.anthropic.com/v1/models")) {
			calls++;
			return reply();
		}
		return originalFetch(input, init);
	}) as typeof fetch;
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-5-5" },
		accounts: { anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" } },
		config: { autoDiscoverModels: true },
	});
	const published = () =>
		JSON.parse(readFileSync(MODELS, "utf8")).providers.anthropic.models.map((model: any) => model.id);
	try {
		await t.fire("session_start");
		await t.fire("session_start");
		assert.equal(calls, 1, "a failed catalog request waits for the interval before the next try");

		const auth = JSON.parse(readFileSync(AUTH, "utf8"));
		auth.anthropic = { type: "oauth", access: "b-tok-1", refresh: "b-ref-1" };
		writeFileSync(AUTH, JSON.stringify(auth));
		reply = () =>
			new Response(JSON.stringify({ data: [{ id: "claude-opus-5-6" }, { id: "claude-opus-5-5" }] }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		await t.fire("session_start");
		assert.equal(calls, 2, "another account fetches its own catalog at once");
		assert.ok(published().includes("claude-opus-5-6"));

		auth.anthropic = { type: "oauth", access: "c-tok-1", refresh: "c-ref-1" };
		writeFileSync(AUTH, JSON.stringify(auth));
		reply = () => new Response("down", { status: 503 });
		await t.fire("session_start");
		assert.equal(calls, 3);
		assert.ok(!published().includes("claude-opus-5-6"), "the previous account's models are not kept for a new one");
	} finally {
		globalThis.fetch = originalFetch;
		await t.fire("session_shutdown");
		rmSync(MODELS, { force: true });
	}
});

test("the Claude catalog drops a removed account, ignores a late answer and keeps the failure interval on a forced sync", async () => {
	rmSync(MODELS, { force: true });
	const originalFetch = globalThis.fetch;
	let calls = 0;
	const catalog = (...ids: string[]) =>
		new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	let reply: () => Response | Promise<Response> = () => catalog("claude-opus-5-6", "claude-opus-5-5");
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		if (String(input).startsWith("https://api.anthropic.com/v1/models")) {
			calls++;
			return reply();
		}
		return originalFetch(input, init);
	}) as typeof fetch;
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-5-5" },
		accounts: { anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" } },
		config: { autoDiscoverModels: true },
	});
	const published = (): string[] => {
		if (!existsSync(MODELS)) return [];
		const models = JSON.parse(readFileSync(MODELS, "utf8")).providers?.anthropic?.models ?? [];
		return models.map((model: any) => model.id);
	};
	const settle = async (expected: number) => {
		for (let i = 0; i < 100 && calls < expected; i++) await new Promise((r) => setTimeout(r, 20));
		await new Promise((r) => setTimeout(r, 100));
	};
	try {
		await t.fire("session_start");
		assert.equal(calls, 1);
		assert.ok(published().includes("claude-opus-5-6"));

		reply = () => new Response("down", { status: 503 });
		await t.command("rediscover");
		await settle(2);
		assert.equal(calls, 2, "a forced sync refreshes a catalog that last succeeded");
		assert.ok(published().includes("claude-opus-5-6"), "a failed refresh keeps the last good catalog");
		await t.command("rediscover");
		await settle(3);
		assert.equal(calls, 2, "a forced sync still waits the interval after a failure");

		let answer!: (response: Response) => void;
		reply = () => new Promise<Response>((resolve) => { answer = resolve; });
		const auth = JSON.parse(readFileSync(AUTH, "utf8"));
		auth.anthropic = { type: "oauth", access: "b-tok-1", refresh: "b-ref-1" };
		writeFileSync(AUTH, JSON.stringify(auth));
		const late = t.fire("session_start");
		await settle(3);
		assert.equal(calls, 3);
		assert.ok(!published().includes("claude-opus-5-6"), "a new account unpublishes the previous account's models before its own answer");

		delete auth.anthropic;
		writeFileSync(AUTH, JSON.stringify(auth));
		await t.fire("session_start");
		assert.ok(!published().includes("claude-opus-5-6"), "a removed account's models are unpublished");

		answer(catalog("claude-opus-5-7", "claude-opus-5-5"));
		await late;
		assert.ok(!published().includes("claude-opus-5-7"), "a late answer for a removed account is ignored");
	} finally {
		globalThis.fetch = originalFetch;
		await t.fire("session_shutdown");
		rmSync(MODELS, { force: true });
	}
});

test("a pending switch to one Claude account cannot cancel the catalog of the next, and removing it unpublishes its own models", async () => {
	rmSync(MODELS, { force: true });
	const originalFetch = globalThis.fetch;
	let ids = ["claude-opus-5-6", "claude-opus-5-5"];
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		if (String(input).startsWith("https://api.anthropic.com/v1/models")) {
			return new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}
		return originalFetch(input, init);
	}) as typeof fetch;
	const t = setup({
		current: { provider: "anthropic", id: "claude-opus-5-5" },
		accounts: { anthropic: { type: "oauth", access: "a-tok-1", refresh: "a-ref-1" } },
		config: { autoDiscoverModels: true },
	});
	const published = (): string[] => {
		if (!existsSync(MODELS)) return [];
		const models = JSON.parse(readFileSync(MODELS, "utf8")).providers?.anthropic?.models ?? [];
		return models.map((model: any) => model.id);
	};
	try {
		await t.fire("session_start");
		assert.ok(published().includes("claude-opus-5-6"));

		const auth = JSON.parse(readFileSync(AUTH, "utf8"));
		auth.anthropic = { type: "oauth", access: "b-tok-1", refresh: "b-ref-1" };
		writeFileSync(AUTH, JSON.stringify(auth));
		ids = ["claude-opus-5-7", "claude-opus-5-5"];
		const lockfile = createRequire(import.meta.url)("proper-lockfile");
		const release = await lockfile.lock(MODELS, { realpath: false });
		await t.command("rediscover");
		await new Promise((r) => setTimeout(r, 40));
		auth.anthropic = { type: "oauth", access: "c-tok-1", refresh: "c-ref-1" };
		writeFileSync(AUTH, JSON.stringify(auth));
		await t.command("rediscover");
		await new Promise((r) => setTimeout(r, 40));
		await release();
		for (let i = 0; i < 100 && !published().includes("claude-opus-5-7"); i++) await new Promise((r) => setTimeout(r, 20));
		assert.ok(published().includes("claude-opus-5-7"), "the account switched to last keeps its own catalog");
		await new Promise((r) => setTimeout(r, 400));
		assert.ok(published().includes("claude-opus-5-7"), "a publication started earlier does not write its older list over it");

		delete auth.anthropic;
		writeFileSync(AUTH, JSON.stringify(auth));
		await t.fire("session_start");
		assert.ok(!published().includes("claude-opus-5-7"), "a removed account's own models are unpublished");
	} finally {
		globalThis.fetch = originalFetch;
		await t.fire("session_shutdown");
		rmSync(MODELS, { force: true });
	}
});

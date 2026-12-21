import assert from "node:assert/strict";
import test from "node:test";
import {
	compareCodexModelStrength,
	parseCodexModelCatalog,
	rankAnthropicModelIds,
} from "../model-catalog.ts";

test("a newly released Claude flagship outranks the newest one this extension shipped with", () => {
	const ranked = rankAnthropicModelIds([
		"claude-opus-4-8",
		"claude-sonnet-4-6",
		"claude-opus-5",
		"claude-haiku-4-5",
	]);
	assert.equal(ranked[0], "claude-opus-5");
});

test("Fable is an apex Anthropic line above Opus and ranks newest-first", () => {
	assert.deepEqual(
		rankAnthropicModelIds([
			"claude-opus-5",
			"claude-fable-5",
			"claude-fable-5-1",
			"claude-sonnet-5",
		]),
		[
			"claude-fable-5-1",
			"claude-fable-5",
			"claude-opus-5",
			"claude-sonnet-5",
		],
	);
});

test("Claude ordering is tier-first, then generation", () => {
	assert.deepEqual(
		rankAnthropicModelIds([
			"claude-haiku-4-5",
			"claude-sonnet-4-5",
			"claude-opus-4-5",
			"claude-sonnet-4-6",
			"claude-opus-4-8",
		]),
		[
			"claude-opus-4-8",
			"claude-opus-4-5",
			"claude-sonnet-4-6",
			"claude-sonnet-4-5",
			"claude-haiku-4-5",
		],
	);
});

test("an unreleased future Claude generation ranks without an extension release", () => {
	const ranked = rankAnthropicModelIds([
		"claude-opus-5",
		"claude-opus-6",
		"claude-opus-5-2",
	]);
	assert.deepEqual(ranked, ["claude-opus-6", "claude-opus-5-2", "claude-opus-5"]);
});

test("dated Claude aliases and non-Claude ids never pollute the ranking", () => {
	assert.deepEqual(
		rankAnthropicModelIds([
			"claude-opus-4-5-20251101",
			"claude-opus-4-5",
			"gpt-5.5",
			"",
		]),
		["claude-opus-4-5"],
	);
});

test("live Codex catalog follows server priority: Sol beats Terra and Luna", () => {
	const models = parseCodexModelCatalog({
		models: [
			{
				slug: "gpt-5.6-luna",
				display_name: "5.6 Luna",
				visibility: "list",
				priority: 30,
				supported_reasoning_levels: [{ effort: "high" }, { effort: "xhigh" }],
				context_window: 272_000,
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
				input_modalities: ["text", "image"],
			},
			{
				slug: "gpt-5.6-terra",
				display_name: "5.6 Terra",
				visibility: "list",
				priority: 20,
				supported_reasoning_levels: [{ effort: "medium" }, { effort: "high" }],
			},
			{
				slug: "retired-hidden-model",
				display_name: "Hidden",
				visibility: "hide",
				priority: 0,
			},
		],
	});

	assert.deepEqual(
		models.map((model) => model.id),
		["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"],
	);
	assert.equal(models[0].thinkingLevelMap?.xhigh, "xhigh");
	assert.equal(models[0].thinkingLevelMap?.minimal, "low");
	assert.deepEqual(models[0].input, ["text", "image"]);
});

test("GPT-6 Astra catalog metadata keeps its native limits, modalities, and all advertised effort levels", () => {
	const models = parseCodexModelCatalog({ models: [{
		slug: "gpt-6-astra",
		display_name: "GPT-6 Astra",
		visibility: "list",
		priority: 1,
		supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max"],
		input_modalities: ["text", "image"],
		context_window: 272_000,
		max_output_tokens: 128_000,
	}] });
	assert.equal(models.length, 1);
	assert.deepEqual(models[0], {
		id: "gpt-6-astra",
		name: "GPT-6 Astra",
		reasoning: true,
		thinkingLevelMap: { minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 272_000,
		maxTokens: 128_000,
		priority: 1,
	});
	const ranked = [{ id: "gpt-5.6-sol" }, { id: "gpt-6-astra" }];
	ranked.sort(compareCodexModelStrength);
	assert.deepEqual(ranked.map((model) => model.id), ["gpt-6-astra", "gpt-5.6-sol"]);
});

test("unknown future Codex generations rank without an extension release", () => {
	const ids = [
		"gpt-5.6-sol",
		"gpt-5.7-luna",
		"gpt-5.7-sol",
		"gpt-5.7-mini",
	].map((id) => ({ id }));
	ids.sort(compareCodexModelStrength);
	assert.deepEqual(
		ids.map((model) => model.id),
		["gpt-5.7-sol", "gpt-5.7-luna", "gpt-5.7-mini", "gpt-5.6-sol"],
	);
});

test("a model that advertises max gets max — and one that does not, does not", () => {
	const models = parseCodexModelCatalog({
		models: [
			{
				slug: "advertises-max",
				display_name: "Advertises Max",
				visibility: "list",
				priority: 30,
				supported_reasoning_levels: [
					{ effort: "minimal" },
					{ effort: "xhigh" },
					{ effort: "max" },
				],
			},
			{
				slug: "no-max",
				display_name: "No Max",
				visibility: "list",
				priority: 20,
				supported_reasoning_levels: [
					{ effort: "medium" },
					{ effort: "high" },
					{ effort: "xhigh" },
				],
			},
		],
	});
	const withMax = models.find((model) => model.id === "advertises-max");
	const withoutMax = models.find((model) => model.id === "no-max");

	assert.equal(
		withMax?.thinkingLevelMap?.max,
		"max",
		"a model that advertises max must be offered max",
	);
	assert.equal(
		withoutMax?.thinkingLevelMap?.max,
		undefined,
		"a model that never advertised max must NOT be given it — the list filters, it does not grant",
	);
	assert.equal(withoutMax?.thinkingLevelMap?.xhigh, "xhigh");
	assert.equal(withoutMax?.thinkingLevelMap?.high, "high");
	assert.equal(withMax?.thinkingLevelMap?.medium, undefined);
});

test("fetchOllamaCloudCatalog parses the /v1/models data array into canonical ids", async () => {
	const { fetchOllamaCloudCatalog } = await import("../model-catalog.ts");
	const calls: string[] = [];
	const fakeFetch = (async (url: any, init: any) => {
		calls.push(String(url));
		return {
			ok: true,
			status: 200,
			json: async () => ({
				object: "list",
				data: [
					{ id: "kimi-k3", object: "model", owned_by: "ollama" },
					{ id: "glm-5.2", object: "model", owned_by: "ollama" },
					{ id: "kimi-k2.7-code", object: "model", owned_by: "ollama" },
				],
			}),
		} as any;
	}) as any;
	const ids = await fetchOllamaCloudCatalog("test-key", { fetchImpl: fakeFetch });
	assert.deepEqual(ids, ["kimi-k3", "glm-5.2", "kimi-k2.7-code"]);
	assert.equal(calls[0], "https://ollama.com/v1/models");
});

test("fetchOllamaCloudCatalog throws on HTTP error", async () => {
	const { fetchOllamaCloudCatalog } = await import("../model-catalog.ts");
	const fakeFetch = (async () => ({
		ok: false,
		status: 401,
		json: async () => ({}),
	}) as any);
	await assert.rejects(
		() => fetchOllamaCloudCatalog("test-key", { fetchImpl: fakeFetch }),
		/HTTP 401/,
	);
});

test("fetchOllamaCloudCatalog throws on empty catalog", async () => {
	const { fetchOllamaCloudCatalog } = await import("../model-catalog.ts");
	const fakeFetch = (async () => ({
		ok: true,
		status: 200,
		json: async () => ({ object: "list", data: [] }),
	}) as any);
	await assert.rejects(
		() => fetchOllamaCloudCatalog("test-key", { fetchImpl: fakeFetch }),
		/no models/,
	);
});

test("fetchAnthropicModelCatalog lists the account's models with OAuth headers", async () => {
	const { fetchAnthropicModelCatalog } = await import("../model-catalog.ts");
	const calls: Array<{ url: string; headers: Record<string, string> }> = [];
	const fakeFetch = (async (url: any, init: any) => {
		calls.push({ url: String(url), headers: init.headers });
		return {
			ok: true,
			status: 200,
			json: async () => ({
				data: [
					{ id: "claude-opus-9-1", type: "model" },
					{ id: "claude-opus-9", type: "model" },
					{ id: "claude-sonnet-9-1-20990101", type: "model" },
				],
			}),
		} as any;
	}) as any;
	const ids = await fetchAnthropicModelCatalog(
		{ type: "oauth", access: "test-access" },
		{ fetchImpl: fakeFetch },
	);
	assert.deepEqual(ids, ["claude-opus-9-1", "claude-opus-9"]);
	assert.match(calls[0]!.url, /^https:\/\/api\.anthropic\.com\/v1\/models/);
	assert.equal(calls[0]!.headers.Authorization, "Bearer test-access");
	assert.equal(calls[0]!.headers["anthropic-beta"], "oauth-2025-04-20");
	assert.equal(calls[0]!.headers["anthropic-version"], "2023-06-01");
});

test("fetchAnthropicModelCatalog sends an API key as x-api-key", async () => {
	const { fetchAnthropicModelCatalog } = await import("../model-catalog.ts");
	let headers: Record<string, string> = {};
	const fakeFetch = (async (_url: any, init: any) => {
		headers = init.headers;
		return { ok: true, status: 200, json: async () => ({ data: [{ id: "claude-haiku-9" }] }) } as any;
	}) as any;
	assert.deepEqual(
		await fetchAnthropicModelCatalog({ type: "api_key", key: "test-key" }, { fetchImpl: fakeFetch }),
		["claude-haiku-9"],
	);
	assert.equal(headers["x-api-key"], "test-key");
	assert.equal(headers.Authorization, undefined);
});

test("fetchAnthropicModelCatalog reports the HTTP status and empty catalogs", async () => {
	const { fetchAnthropicModelCatalog, AnthropicCatalogFetchError } = await import("../model-catalog.ts");
	const failing = (async () => ({ ok: false, status: 401, json: async () => ({}) }) as any) as any;
	await assert.rejects(
		() => fetchAnthropicModelCatalog({ type: "oauth", access: "x" }, { fetchImpl: failing }),
		(error: any) => error instanceof AnthropicCatalogFetchError && error.status === 401,
	);
	const empty = (async () => ({ ok: true, status: 200, json: async () => ({ data: [] }) }) as any) as any;
	await assert.rejects(
		() => fetchAnthropicModelCatalog({ type: "oauth", access: "x" }, { fetchImpl: empty }),
		/no models/,
	);
});

test("a Claude release newer than the host catalog borrows its closest older sibling's limits", async () => {
	const { anthropicSiblingIds } = await import("../model-catalog.ts");
	assert.deepEqual(anthropicSiblingIds("claude-opus-5-6"), [
		"claude-opus-5-5",
		"claude-opus-5-4",
		"claude-opus-5-3",
		"claude-opus-5-2",
		"claude-opus-5-1",
		"claude-opus-5",
	]);
	assert.deepEqual(anthropicSiblingIds("claude-sonnet-6"), []);
	assert.deepEqual(anthropicSiblingIds("claude-fable-5-2"), []);
});

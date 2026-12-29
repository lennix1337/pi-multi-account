import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { UsageSnapshot } from "./usage.ts";

type Route<Level> = {
	family: "anthropic" | "openai-codex";
	model: string;
	thinking: Level;
};

export type MainModelPolicy<Level> = {
	primary: Route<Level>;
	fallback: Route<Level>;
	optchatProfile?: string;
};

const profileFile = (profile: string, name: string) => join(process.env.OPTCHAT_HOME ?? join(homedir(), ".optchat"), "profiles", profile, name);

function teamFallback<Level>(profile: string, primary: Route<Level>): Route<Level> | undefined {
	try {
		const { teamModel } = JSON.parse(readFileSync(profileFile(profile, "config.json"), "utf8"));
		const family = primary.family === "anthropic" ? "openai-codex" : "anthropic";
		const choice = teamModel.find((entry: { provider: string }) => entry.provider === family);
		return choice && { family, model: choice.model, thinking: choice.thinking };
	} catch {
		return;
	}
}

/** The validated pair. Without a `fallback`, the other family's entry in the OptChat profile's `teamModel` is used. */
export function mainModelPolicy<Level>(raw: Omit<MainModelPolicy<Level>, "fallback"> & { fallback?: Route<Level> } | undefined, levels: Level[]): MainModelPolicy<Level> | undefined {
	if (!raw) return;
	const valid = (route: Route<Level>) =>
		(route?.family === "anthropic" || route?.family === "openai-codex") &&
		typeof route.model === "string" && route.model.trim() && levels.includes(route.thinking);
	const profile = raw.optchatProfile;
	if (profile !== undefined && (profile !== process.env.OPTCHAT_PROFILE || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(profile))) return;
	if (!valid(raw.primary)) return;
	const fallback = raw.fallback ?? (profile ? teamFallback(profile, raw.primary) : undefined);
	if (!fallback || !valid(fallback) || raw.primary.family === fallback.family) return;
	return { ...raw, fallback };
}

export function hasFreshQuota(usage: UsageSnapshot, now: number, ttl: number) {
	if (usage.serviceable === false || !(usage.fetchedAt <= now && usage.fetchedAt > now - ttl)) return false;
	const available = (window: UsageSnapshot["primary"]) => !!window && window.usedPercent < 100 && window.resetAt > now;
	return available(usage.primary) && (!usage.secondary || available(usage.secondary));
}

// external: OptChat keeps the record throughout the wake, including across reloads.
export function temporaryWake(profile: string | undefined) {
	return !!profile && existsSync(profileFile(profile, "wake-restore.json"));
}

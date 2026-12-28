import { existsSync } from "node:fs";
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

export function mainModelPolicy<Level>(policy: MainModelPolicy<Level> | undefined, levels: Level[]) {
	if (!policy) return;
	const valid = (route: Route<Level>) =>
		(route?.family === "anthropic" || route?.family === "openai-codex") &&
		typeof route.model === "string" && route.model.trim() && levels.includes(route.thinking);
	if (!valid(policy.primary) || !valid(policy.fallback) || policy.primary.family === policy.fallback.family) return;
	const profile = policy.optchatProfile;
	if (profile !== undefined && (profile !== process.env.OPTCHAT_PROFILE || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(profile))) return;
	return policy;
}

export function hasFreshQuota(usage: UsageSnapshot, now: number, ttl: number) {
	if (usage.serviceable === false || !(usage.fetchedAt <= now && usage.fetchedAt > now - ttl)) return false;
	const available = (window: UsageSnapshot["primary"]) => !!window && window.usedPercent < 100 && window.resetAt > now;
	return available(usage.primary) && (!usage.secondary || available(usage.secondary));
}

// external: OptChat keeps the record throughout the wake, including across reloads.
export function temporaryWake(profile: string | undefined) {
	return !!profile && existsSync(join(process.env.OPTCHAT_HOME ?? join(homedir(), ".optchat"), "profiles", profile, "wake-restore.json"));
}

type Watch<T> = {
	owner: symbol;
	ctx: T;
	lastProgressAt: number;
	tools: number;
};

type ResumeWatch<T> =
	| { phase: "idle" }
	| (Watch<T> & { phase: "watching" })
	| (Watch<T> & { phase: "awaiting-abort"; settled: boolean })
	| (Watch<T> & { phase: "reminding"; reminders: number });

type ResumeWatchEvent<T> =
	| { type: "begin"; watch: Watch<T> }
	| { type: "stop" }
	| { type: "settle"; owner: symbol }
	| { type: "progress"; at: number; toolDelta: -1 | 0 | 1 }
	| { type: "abort" }
	| { type: "remind" };

function transitionResumeWatch<T>(state: ResumeWatch<T>, event: ResumeWatchEvent<T>): ResumeWatch<T> {
	switch (event.type) {
		case "begin":
			return { ...event.watch, phase: "watching" };
		case "stop":
			return { phase: "idle" };
		case "settle":
			if (state.phase === "idle" || state.owner !== event.owner) return state;
			// external: Pi can settle continueAgent before reporting agent_end.
			return state.phase === "awaiting-abort" ? { ...state, settled: true } : { phase: "idle" };
		case "progress": {
			if (state.phase === "idle" || (state.phase === "awaiting-abort" && state.settled)) return state;
			const watch = {
				owner: state.owner,
				ctx: state.ctx,
				lastProgressAt: event.at,
				tools: Math.max(0, state.tools + event.toolDelta),
			};
			return state.phase === "awaiting-abort" ? { ...state, ...watch } : { ...watch, phase: "watching" };
		}
		case "abort":
			if (state.phase !== "watching" || state.tools > 0) return state;
			return { ...state, phase: "awaiting-abort", settled: false };
		case "remind":
			if (state.phase === "idle") return state;
			if (state.phase === "awaiting-abort" && state.settled) return { phase: "idle" };
			return {
				owner: state.owner,
				ctx: state.ctx,
				lastProgressAt: state.lastProgressAt,
				tools: state.tools,
				phase: "reminding",
				reminders: state.phase === "reminding" ? state.reminders + 1 : 1,
			};
	}
}

const REMINDER_MS = 120_000;
const ABORT_REPORT_GRACE_WINDOWS = 4;

type WatchOptions<T> = {
	enabled(): boolean;
	delayMs(): number;
	autoRecover(): boolean;
	stuck(ctx: T, silentMs: number, action: "auto_cancel" | "notify" | "abort_failed"): void;
	unanswered(silentMs: number): void;
	abortFailed(error: unknown): void;
	failed(ctx: T, error: unknown): void;
};

export function createResumeWatchdog<T extends { abort?: () => void }>(options: WatchOptions<T>) {
	let state: ResumeWatch<T> = { phase: "idle" };
	let timer: ReturnType<typeof setTimeout> | undefined;

	function clearTimer() {
		clearTimeout(timer);
		timer = undefined;
	}

	function update(event: ResumeWatchEvent<T>) {
		state = transitionResumeWatch(state, event);
		if (state.phase === "idle") clearTimer();
		return state;
	}

	const interval = () => Math.max(25, options.delayMs());

	function arm(delayMs = interval()) {
		clearTimer();
		if (state.phase === "idle" || !options.enabled()) return;
		timer = setTimeout(tick, delayMs);
		timer.unref?.();
	}

	function remind(watch: Watch<T>, silentMs: number, action: "notify" | "abort_failed" = "notify") {
		const reminding = update({ type: "remind" });
		options.stuck(watch.ctx, silentMs, action);
		if (reminding.phase === "reminding" && reminding.reminders < 5 && state === reminding) arm(REMINDER_MS);
	}

	function requestAbort(watch: Watch<T>, silentMs: number) {
		options.stuck(watch.ctx, silentMs, "auto_cancel");
		if (state !== watch) return;
		const aborting = update({ type: "abort" });
		if (aborting.phase !== "awaiting-abort") return;
		arm(interval() * ABORT_REPORT_GRACE_WINDOWS);
		try {
			watch.ctx.abort?.();
		} catch (error) {
			if (state !== aborting) return;
			clearTimer();
			options.abortFailed(error);
			remind(watch, silentMs, "abort_failed");
		}
	}

	function tick() {
		timer = undefined;
		const watch = state;
		if (watch.phase === "idle" || !options.enabled()) return;
		try {
			const silentMs = Date.now() - watch.lastProgressAt;
			if (watch.phase === "awaiting-abort") {
				options.unanswered(silentMs);
				if (watch.settled || watch.tools > 0) {
					update({ type: "remind" });
					arm();
					return;
				}
			}
			if (watch.tools > 0) arm();
			else if (watch.phase === "watching" && options.autoRecover() && typeof watch.ctx.abort === "function") requestAbort(watch, silentMs);
			else remind(watch, silentMs);
		} catch (error) {
			options.failed(watch.ctx, error);
		}
	}

	return {
		get state() { return state; },
		begin(ctx: T): () => void {
			const owner = Symbol("resume watch");
			update({ type: "begin", watch: { owner, ctx, lastProgressAt: Date.now(), tools: 0 } });
			arm();
			return () => update({ type: "settle", owner });
		},
		progress(toolDelta: -1 | 0 | 1 = 0) {
			if (update({ type: "progress", at: Date.now(), toolDelta }).phase === "watching") arm();
		},
		stop() { update({ type: "stop" }); },
	};
}

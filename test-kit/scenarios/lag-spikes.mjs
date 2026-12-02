// Lag-spike hunt on a real campaign. Loads a campaign export, runs DM + players
// headed on the real GPU, and per peer records every long frame (rAF gaps and
// Long Animation Frame entries with script attribution) plus a CPU profile.
// Busy stretches of the profile over SPIKE_MS are broken down by function.
//   node test-kit/run.mjs test-kit/scenarios/lag-spikes.mjs
//   LAG_FIXTURE=<export.json> LAG_CHARS="Mellow,Divo" to use another campaign.
// Phases: settle, idle, moves (players + DM moving actors, a roll now and then).
// Report in test-kit/out/lag-spikes.json.
import { writeFile, mkdir } from "node:fs/promises";
import path from "node:path";

const FIXTURE =
	process.env.LAG_FIXTURE ??
	"C:/Users/Sam/Pictures/genesis_epilogue/Post_Genesis__Mellow_s_Story_1796169547138.json";
const CHARS = (process.env.LAG_CHARS ?? "Mellow,Divo").split(",");
const SETTLE_MS = Number(process.env.LAG_SETTLE ?? 15000);
const IDLE_MS = Number(process.env.LAG_IDLE ?? 45000);
const MOVES_MS = Number(process.env.LAG_MOVES ?? 45000);
const SPIKE_MS = 50;
const OUT = path.resolve("test-kit/out/lag-spikes.json");

export const options = {
	fixture: FIXTURE,
	characters: CHARS,
	headed: true, // headless WebGL is software-rendered
	chromeArgs: [
		"--disable-renderer-backgrounding",
		"--disable-backgrounding-occluded-windows",
		"--disable-background-timer-throttling",
		"--enable-precise-memory-info",
	],
};

function probe() {
	const b = (window.__lag = { frames: [], loaf: [], marks: [] });
	new PerformanceObserver((list) => {
		for (const e of list.getEntries()) {
			b.loaf.push({
				t: +e.startTime.toFixed(1),
				dur: +e.duration.toFixed(1),
				block: +e.blockingDuration.toFixed(1),
				renderStart: +(e.renderStart - e.startTime).toFixed(1),
				styleLayout: +(e.startTime + e.duration - e.styleAndLayoutStart).toFixed(1),
				scripts: e.scripts.map((s) => ({
					dur: +s.duration.toFixed(1),
					inv: s.invoker,
					invType: s.invokerType,
					fn: s.sourceFunctionName,
					src: (s.sourceURL || "").replace(location.origin, "") + ":" + s.sourceCharPosition,
					layout: +s.forcedStyleAndLayoutDuration.toFixed(1),
				})),
			});
		}
	}).observe({ type: "long-animation-frame", buffered: false });
	let last = performance.now();
	const loop = (t) => {
		if (t - last > 50) b.frames.push([+last.toFixed(1), +(t - last).toFixed(1)]);
		last = t;
		requestAnimationFrame(loop);
	};
	requestAnimationFrame(loop);
	b.mark = (name) => b.marks.push([+performance.now().toFixed(1), name]);
	b.heap = [];
	setInterval(() => b.heap.push([Math.round(performance.now() / 1000), Math.round(performance.memory.usedJSHeapSize / 1e6)]), 10000);
}

// Busy runs (consecutive non-idle samples) over SPIKE_MS, each broken down by function.
function analyzeProfile(profile) {
	const nodes = new Map(profile.nodes.map((n) => [n.id, n]));
	const parent = new Map();
	for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
	const label = (n) => {
		const f = n.callFrame;
		const url = f.url.replace(/^https?:\/\/[^/]+/, "").replace(/\?.*$/, "");
		return `${f.functionName || "(anon)"} ${url}:${f.lineNumber + 1}`;
	};
	const runs = [];
	let run = null;
	let t = profile.startTime;
	const idle = (n) => n.callFrame.functionName === "(idle)";
	for (let i = 0; i < profile.samples.length; i++) {
		t += profile.timeDeltas[i];
		const n = nodes.get(profile.samples[i]);
		const dt = (profile.timeDeltas[i + 1] ?? 0) / 1000;
		if (idle(n)) {
			if (run && run.ms >= SPIKE_MS) runs.push(run);
			run = null;
			continue;
		}
		run ??= { at: (t - profile.startTime) / 1000, ms: 0, self: new Map(), incl: new Map() };
		run.ms += dt;
		run.self.set(label(n), (run.self.get(label(n)) ?? 0) + dt);
		const seen = new Set();
		for (let id = n.id; id != null; id = parent.get(id)) {
			const l = label(nodes.get(id));
			if (seen.has(l) || l.startsWith("(root)")) continue;
			seen.add(l);
			run.incl.set(l, (run.incl.get(l) ?? 0) + dt);
		}
	}
	if (run && run.ms >= SPIKE_MS) runs.push(run);
	const top = (m, k) =>
		[...m].sort((a, b) => b[1] - a[1]).slice(0, k).map(([l, ms]) => `${ms.toFixed(0)}ms ${l}`);
	return runs.map((r) => ({
		atS: +(r.at / 1000).toFixed(1),
		ms: +r.ms.toFixed(0),
		self: top(r.self, 8),
		incl: top(r.incl, 25),
	}));
}

export default async function lagSpikes(kit) {
	const peers = kit.peers();
	const sessions = [];
	for (const p of peers) {
		await p.page.evaluate(probe);
		const cdp = await p.context.newCDPSession(p.page);
		await cdp.send("Profiler.enable");
		await cdp.send("Profiler.setSamplingInterval", { interval: 500 });
		await cdp.send("Profiler.start");
		if (process.env.LAG_ALLOC) {
			await cdp.send("HeapProfiler.enable");
			await cdp.send("HeapProfiler.startSampling", { samplingInterval: 32768, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
		}
		sessions.push(cdp);
	}
	const mark = (name) => Promise.all(peers.map((p) => p.page.evaluate((n) => window.__lag.mark(n), name)));
	const wait = (ms) => new Promise((r) => setTimeout(r, ms));

	await mark("settle");
	await wait(SETTLE_MS);
	for (const p of peers) await p.shot("lag-spikes");
	await mark("idle");
	await wait(IDLE_MS);

	// Real input: hover sweeps, clicking tokens (selection + movement range +
	// path preview), orbit drags, wheel zoom, and the DM flipping terrain tabs.
	const interact = async (peer, until) => {
		const page = peer.page;
		let i = 0;
		while (Date.now() < until) {
			const view = await page.evaluate(() => {
				const ctl = window.__qnMapController;
				const groups = window.__qnActorLayer?.groups ?? new Map();
				const canvas = [...document.querySelectorAll("canvas")].sort(
					(a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight
				)[0];
				const r = canvas.getBoundingClientRect();
				const tokens = [];
				for (const [k, g] of groups) {
					const v = g.position.clone();
					g.getWorldPosition(v);
					v.project(ctl.camera);
					if (Math.abs(v.x) < 0.95 && Math.abs(v.y) < 0.95)
						tokens.push({ k, x: r.left + ((v.x + 1) / 2) * r.width, y: r.top + ((1 - v.y) / 2) * r.height });
				}
				return { tokens, r: { l: r.left, t: r.top, w: r.width, h: r.height } };
			});
			const { r } = view;
			const rnd = (a, b) => a + Math.random() * (b - a);
			const at = (fx, fy) => [r.l + r.w * fx, r.t + r.h * fy];
			const step = i++ % 5;
			try {
				if (step === 0 && view.tokens.length) {
					const t = view.tokens[Math.floor(Math.random() * view.tokens.length)];
					await page.mouse.click(t.x, t.y - 15);
					for (let h = 0; h < 15; h++) await page.mouse.move(t.x + rnd(-150, 150), t.y + rnd(-100, 100), { steps: 6 });
				} else if (step === 1) {
					const [x, y] = at(0.5, 0.5);
					await page.mouse.move(x, y);
					await page.mouse.down({ button: "right" });
					await page.mouse.move(x + rnd(-250, 250), y + rnd(-60, 60), { steps: 30 });
					await page.mouse.up({ button: "right" });
				} else if (step === 2) {
					await page.mouse.move(...at(rnd(0.3, 0.7), rnd(0.3, 0.7)));
					for (let w = 0; w < 6; w++) await page.mouse.wheel(0, (w < 3 ? -1 : 1) * 200), await wait(60);
				} else if (step === 3 && peer === kit.dm) {
					const tabs = page.locator("text=/Streets of|Avalanche|Snowy/");
					const n = await tabs.count();
					if (n) await tabs.nth(Math.floor(Math.random() * n)).click({ timeout: 2000 });
				} else {
					for (let h = 0; h < 25; h++) await page.mouse.move(...at(rnd(0.1, 0.9), rnd(0.15, 0.9)), { steps: 5 });
				}
			} catch (e) {
				console.log(`[${peer.name}] interact step ${step} failed: ${e.message.split("\n")[0]}`);
			}
			await wait(rnd(300, 900));
		}
	};
	await mark("moves");
	const stopAt = Date.now() + Math.max(MOVES_MS, Number(process.env.LAG_SOAK ?? 0));
	const mover = async (peer, pickActors) => {
		let step = 0;
		while (Date.now() < stopAt) {
			await peer
				.eval(
					async (qn, { step, pick }) => {
						const c = qn.campaign;
						const all = [...c.GameState.Characters, ...c.GameState.Entities];
						const mine =
							pick === "dm"
								? c.GameState.Entities
								: all.filter((a) => Object.values(qn.ctx.User.SelectedCharacters ?? {}).includes(a.Id));
						const a = mine[step % mine.length];
						if (!a) return;
						const dx = step % 2 ? -1 : 1;
						await qn.actions.executeAndWait("actor:move", {
							actorId: a.Id,
							position: { ...qn.plain(a.Position), x: a.Position.x + dx },
						});
						if (step % 4 === 3) {
							await qn.actions.executeAndWait("dice:roll", { actorId: a.Id, expr: "1d20", total: 7, breakdown: "[7]" });
						}
					},
					{ step, pick: pickActors }
				)
				.catch((e) => console.log(`[${peer.name}] move failed: ${e.message.split("\n")[0]}`));
			step++;
			await wait(2500 + Math.random() * 1500);
		}
	};
	const soakMs = Number(process.env.LAG_SOAK ?? 0);
	const soakUntil = Date.now() + soakMs;
	const soak = soakMs ? peers.map((p) => interact(p, soakUntil)) : [];
	await Promise.all([mover(kit.dm, "dm"), ...kit.players.map((p) => mover(p, "mine")), ...soak]);

	await mark("interact");
	const interactUntil = Date.now() + Number(process.env.LAG_INTERACT ?? 45000);
	await Promise.all(peers.map((p) => interact(p, interactUntil)));
	for (const p of peers) await p.shot("lag-spikes-after");
	await mark("end");

	const report = {};
	for (let i = 0; i < peers.length; i++) {
		const p = peers[i];
		const { profile } = await sessions[i].send("Profiler.stop");
		if (process.env.LAG_ALLOC) {
			const { profile: hp } = await sessions[i].send("HeapProfiler.stopSampling");
			await writeFile(path.resolve(`test-kit/out/heap-${peers[i].name}.json`), JSON.stringify(hp));
			const byFn = new Map();
			const walk = (n, stack) => {
				const f = n.callFrame;
				const here = `${f.functionName || "(anon)"} ${f.url.replace(/^https?:\/\/[^/]+/, "").replace(/\?.*$/, "")}:${f.lineNumber + 1}`;
				const next = [...stack, here];
				if (n.selfSize) {
					// attribute to the innermost /src/ frame, so app callers show up
					const app = [...next].reverse().find((l) => l.includes("/src/")) ?? here;
					byFn.set(app, (byFn.get(app) ?? 0) + n.selfSize);
				}
				for (const c of n.children) walk(c, next);
			};
			walk(hp.head, []);
			const total = [...byFn.values()].reduce((a, b) => a + b, 0);
			console.log(`
== ${peers[i].name} allocations ${(total / 1e6).toFixed(0)}MB total, by innermost app frame:`);
			for (const [l, b] of [...byFn].sort((a, b) => b[1] - a[1]).slice(0, 15)) console.log(`  ${(b / 1e6).toFixed(1)}MB ${l}`);
		}
		const lag = await p.page.evaluate(() => {
			const b = window.__lag;
			return { heap: b.heap, frames: b.frames, loaf: b.loaf.filter((e) => e.dur >= 80), marks: b.marks, mem: performance.memory?.usedJSHeapSize };
		});
		const phaseOf = (t) => [...lag.marks].reverse().find(([mt]) => mt <= t)?.[1] ?? "pre";
		const byPhase = {};
		for (const [t, dt] of lag.frames) {
			const ph = (byPhase[phaseOf(t)] ??= { over50: 0, over100: 0, over250: 0, worst: 0 });
			ph.over50++;
			if (dt > 100) ph.over100++;
			if (dt > 250) ph.over250++;
			ph.worst = Math.max(ph.worst, dt);
		}
		const runs = analyzeProfile(profile);
		report[p.name] = {
			byPhase,
			heapMB: Math.round((lag.mem ?? 0) / 1e6),
			heap: lag.heap,
			longFrames: lag.frames.map(([t, dt]) => ({ t, dt, phase: phaseOf(t) })),
			loaf: lag.loaf.map((e) => ({ ...e, phase: phaseOf(e.t) })),
			profileRuns: runs,
		};
		console.log(`\n== ${p.name}  heap ${report[p.name].heapMB}MB`);
		console.log("  rAF gaps by phase:", JSON.stringify(byPhase));
		console.log("  heap MB over time:", lag.heap.map(([t, mb]) => `${t}s:${mb}`).join(" "));
		const perMin = {};
		for (const [t, dt] of lag.frames) if (dt > 100) perMin[Math.floor(t / 60000)] = (perMin[Math.floor(t / 60000)] ?? 0) + 1;
		console.log("  frames >100ms per minute:", JSON.stringify(perMin));
		for (const r of runs.sort((a, b) => b.ms - a.ms).slice(0, 6)) {
			console.log(`  busy ${r.ms}ms at +${r.atS}s`);
			for (const l of r.incl.slice(0, 12)) console.log("     ", l);
		}
	}
	await mkdir(path.dirname(OUT), { recursive: true });
	await writeFile(OUT, JSON.stringify(report, null, 1));
	console.log("\nreport:", OUT);
}

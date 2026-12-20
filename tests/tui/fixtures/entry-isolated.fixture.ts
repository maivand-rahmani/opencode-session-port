import { describe, expect, mock, test } from "bun:test";

/**
 * Entry regression tests for the Phase 2 wiring: the entrypoint delegates to
 * the wiring install root, which is gated to the explicit `win32`/`darwin`/
 * `linux` allowlist. These tests pin the fail-closed behavior (no registration,
 * no host-context access) on unsupported platforms and the activation path on
 * the allowlisted platforms.
 *
 * Import-gate coverage: the designer-owned UI modules statically import the
 * optional UI peers (`@opentui/solid`, `solid-js`). They are mocked here so
 * their evaluation is observable and this file's own graph stays free of those
 * peers. The entry must not evaluate them before the `process.platform` check;
 * on a supported platform the dynamic wiring import must evaluate them.
 *
 * The darwin/linux activation tests simulate `process.platform` only: they
 * establish no real macOS/Linux execution, host run, or platform-support claim.
 * The pinned core crypto/deriver modules are mocked with fakes so simulated
 * activation never initializes real sodium, and `process.platform` is always
 * restored in `finally`.
 *
 * CI-02 isolation: this file intentionally does NOT match Bun's auto-discovered
 * test file patterns. `tests/tui/entry.test.ts` launches it as an explicitly
 * named child (`bun test tests/tui/fixtures/entry-isolated.fixture.ts`) so the
 * process-wide `mock.module` registrations above can never leak into the rest
 * of the suite. Do not rename this file to a `*.test.ts` / `*.spec.ts` pattern.
 * Initial assertions and seams are preserved from the original entry tests;
 * only the relative source paths gained one `../` level for this folder, and the
 * Windows cases now provide the durable settings store used by the sidebar
 * footer and settings command.
 */

const uiModuleEvaluations: string[] = [];
let cryptoFactoryCalls = 0;

mock.module("../../../src/tui/ui/password-dialog.tsx", () => {
	uiModuleEvaluations.push("password-dialog");
	return { requestPassword: async () => undefined };
});

mock.module("../../../src/tui/ui/restore-report-dialog.tsx", () => {
	uiModuleEvaluations.push("restore-report-dialog");
	return { showRestoreReportDialog: () => {} };
});

mock.module("../../../src/tui/ui/restore-replacement-dialog.tsx", () => {
	uiModuleEvaluations.push("restore-replacement-dialog");
	return {
		createRestoreReplacementUi: () => ({
			confirm: async () => false,
			report: async () => {},
		}),
	};
});

// Fake crypto/deriver seams: the wiring graph resolves these instead of the
// real sodium-backed factories, so no real crypto runs in this file.
mock.module("../../../src/core/crypto/index.ts", () => ({
	createCheckpointCryptoFactory: () => {
		cryptoFactoryCalls += 1;
		return { create: async () => ({}) };
	},
}));

mock.module("../../../src/core/restore/index.ts", () => ({
	createRemappedIdDeriver: async () => ({
		derive: () => "ses_0000000000000000000000000000000000000000000000000000000000000000",
	}),
	// Never invoked by these entry tests; present so the wiring graph's
	// replacement imports resolve against the mock.
	planRestore: () => {
		throw new Error("planRestore is not used by entry tests");
	},
	prepareStandaloneRecord: () => {
		throw new Error("prepareStandaloneRecord is not used by entry tests");
	},
	prepareImportRecord: () => {
		throw new Error("prepareImportRecord is not used by entry tests");
	},
	RestorePlanError: class RestorePlanError extends Error {},
	fingerprintSessionRecord: () => {
		throw new Error("fingerprintSessionRecord is not used by entry tests");
	},
	sessionLineageID: (record: { info?: { id?: string } }) => String(record.info?.id ?? ""),
	stampSessionLineage: (record: unknown) => record,
	classifyReplacement: () => ({ mode: "copy" }),
	classifyLineageUpdate: () => ({ mode: "copy" }),
	fingerprintSessionContent: () => "content",
	fingerprintSessionLineageInfo: () => "info",
	fingerprintSessionMessages: () => [],
	verifyImportedRecord: () => ({ verified: false }),
}));

const sessionPort = (await import("../../../src/tui.ts")).default;
/** UI module evaluations caused by loading the entry itself (must be none). */
const evaluationsAtEntryImport = [...uiModuleEvaluations];

/** Minimal durable-storage fake: one plugin-scoped settings object. */
function storageFake(): {
	store(
		key: string,
		options: { readonly initial: { sidebarActions: boolean } },
	): readonly [
		{ sidebarActions: boolean },
		(mutation: (draft: { sidebarActions: boolean }) => void) => Promise<void>,
	];
} {
	const settings = { sidebarActions: false };
	return {
		store(_key, options) {
			Object.assign(settings, options.initial);
			return [
				settings,
				async (mutation) => {
					mutation(settings);
				},
			];
		},
	};
}

describe("SessionPort plugin entrypoint", () => {
	test("loading the entry does not evaluate the optional-peer UI modules", () => {
		expect(sessionPort.id).toBe("sessionport");
		expect(evaluationsAtEntryImport).toEqual([]);
	});

	test("unsupported platform (freebsd): registers nothing, never touches the host context, and evaluates no UI module", async () => {
		const originalPlatform = process.platform;
		const accessed: string[] = [];
		const context = new Proxy({} as Parameters<typeof sessionPort.setup>[0], {
			get(_target, property) {
				accessed.push(String(property));
				throw new Error(`Unexpected host context access: ${String(property)}`);
			},
		});
		const evaluationsBefore = uiModuleEvaluations.length;

		try {
			Object.defineProperty(process, "platform", { value: "freebsd", configurable: true });
			expect(await sessionPort.setup(context)).toBeUndefined();
			expect(accessed).toEqual([]);
			// The wiring module (and with it every UI module) must stay unloaded.
			expect(uiModuleEvaluations.length).toBe(evaluationsBefore);
		} finally {
			Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
		}
	});

	// Simulated platform only: `process.platform` is overridden to exercise the
	// allowlist on the current test host. These tests do NOT run on macOS/Linux
	// and prove nothing about real cross-platform behavior.
	for (const platform of ["darwin", "linux"] as const) {
		test(`simulated ${platform}: loads the wiring, registers inside the app slot, and returns the slot disposer`, async () => {
			const originalPlatform = process.platform;
			let disposed = 0;
			let layerCalls = 0;
			let layerMode: string | undefined;
			let commandIDs: Array<string | undefined> = [];
			let slotClaim: { readonly append?: string; readonly render?: (input: unknown) => unknown } | undefined;
			const factoryCallsBefore = cryptoFactoryCalls;
			const context = {
				client: {},
				location: { directory: "/work/active" },
				storage: storageFake(),
				ui: {
					dialog: { select: async () => undefined },
					toast: { show() {} },
					slot(claim: { readonly append?: string; readonly render?: (input: unknown) => unknown }) {
						if (claim.append === "app") slotClaim = claim;
						return () => {
							disposed += 1;
						};
					},
				},
				keymap: {
					layer(
						factory: () =>
							| { readonly mode?: string; readonly commands?: ReadonlyArray<{ readonly id?: string }> }
							| undefined,
					) {
						layerCalls += 1;
						const layer = factory();
						layerMode = layer?.mode;
						commandIDs = (layer?.commands ?? []).map((command) => command.id);
					},
				},
			} as unknown as Parameters<typeof sessionPort.setup>[0];

			try {
				Object.defineProperty(process, "platform", { value: platform, configurable: true });
				const cleanup = await sessionPort.setup(context);

				expect(typeof cleanup).toBe("function");
				expect(slotClaim?.append).toBe("app");

				// Loading the wiring on an allowlisted platform evaluates the UI modules it imports.
				expect(uiModuleEvaluations).toContain("password-dialog");
				expect(uiModuleEvaluations).toContain("restore-report-dialog");
				expect(uiModuleEvaluations).toContain("restore-replacement-dialog");

				// Activation reached the mocked crypto seam, not real sodium.
				expect(cryptoFactoryCalls).toBeGreaterThan(factoryCallsBefore);

				slotClaim?.render?.({});
				expect(layerCalls).toBe(1);
				expect(layerMode).toBe("global");
				expect(commandIDs).toEqual([
					"sessionport.checkpoint",
					"sessionport.checkpoint-compact",
					"sessionport.restore",
					"sessionport.settings",
				]);

				(cleanup as () => void)();
				expect(disposed).toBe(2);
			} finally {
				Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
			}
		});
	}

	test.skipIf(process.platform !== "win32")(
		"Windows: fails closed without registering when the host command surface is unavailable",
		async () => {
			let layerCalls = 0;
			const context = {
				client: {},
				location: undefined,
				ui: {},
				keymap: {
					layer() {
						layerCalls += 1;
					},
				},
			} as unknown as Parameters<typeof sessionPort.setup>[0];

			await expect(sessionPort.setup(context)).rejects.toBeInstanceOf(TypeError);
			expect(layerCalls).toBe(0);
		},
	);

	test.skipIf(process.platform !== "win32")(
		"Windows: dynamically loads the wiring, registers the app slot plus the storage-gated footer, and returns the disposer",
		async () => {
			let disposed = 0;
			const slotAppends: string[] = [];
			const context = {
				client: {},
				location: { directory: "C:/work/active" },
				storage: storageFake(),
				ui: {
					dialog: { select: async () => undefined },
					toast: { show() {} },
					slot(claim: { readonly append?: string }) {
						slotAppends.push(String(claim.append));
						return () => {
							disposed += 1;
						};
					},
				},
				keymap: { layer() {} },
			} as unknown as Parameters<typeof sessionPort.setup>[0];

			const cleanup = await sessionPort.setup(context);

			// Loading the wiring on Windows evaluates the UI modules it imports.
			expect(uiModuleEvaluations).toContain("password-dialog");
			expect(uiModuleEvaluations).toContain("restore-report-dialog");
			expect(uiModuleEvaluations).toContain("restore-replacement-dialog");

			// The footer claim is always present but renders nothing until the
			// durable settings store enables it.
			expect(slotAppends).toEqual(["app", "sidebar.footer"]);
			expect(typeof cleanup).toBe("function");
			(cleanup as () => void)();
			expect(disposed).toBe(2);
		},
	);
});

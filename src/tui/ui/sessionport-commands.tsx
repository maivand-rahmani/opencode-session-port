import type { Plugin } from "@opencode/plugin/tui";

export const SESSIONPORT_COMMAND_IDS = {
	checkpoint: "sessionport.checkpoint",
	checkpointCompact: "sessionport.checkpoint-compact",
	restore: "sessionport.restore",
	settings: "sessionport.settings",
	sync: "sessionport.sync",
} as const;

export interface SessionPortCommandHandlers {
	readonly checkpoint: (rawInput: string | undefined) => Promise<void>;
	readonly restore: (rawInput: string | undefined) => Promise<void>;
	/** Optional in the base seam so existing checkpoint/restore composition stays compatible. */
	readonly sync?: (rawInput: string | undefined) => Promise<void>;
	/** Opens the native SessionPort settings modal. */
	readonly settings?: () => void;
}

/** The host APIs this registration seam uses. */
export interface SessionPortCommandHost {
	readonly ui: Pick<Plugin.Context["ui"], "slot">;
	readonly keymap: Pick<Plugin.Context["keymap"], "layer">;
}

/**
 * Register native slash commands from an app-slot component scope. The layer
 * opts out of the default `base` input mode with `mode: "global"` so the
 * commands are reachable from every OpenCode input mode (palette and slash
 * discovery included); without it the host hides them outside `base`. The slot
 * disposer is returned unchanged so the plugin can clean up its contribution.
 * Command input is forwarded as received; parsing belongs to the injected
 * handlers.
 */
export function installSessionPortCommands(
	context: SessionPortCommandHost,
	handlers: SessionPortCommandHandlers,
): () => void {
	return context.ui.slot({
		append: "app",
		render() {
			context.keymap.layer(() => ({
				mode: "global",
				commands: [
					{
						id: SESSIONPORT_COMMAND_IDS.checkpoint,
						title: "Checkpoint project sessions",
						description:
							"Create a password-encrypted checkpoint of the current project's sessions.",
						group: "SessionPort",
						bind: false,
						palette: true,
						slash: { name: "checkpoint", arguments: true },
						run: async (rawInput) => {
							await handlers.checkpoint(rawInput);
						},
					},
					{
						// Same handler as /checkpoint with `--compact` in front, so the
						// lossy option is findable in the palette without knowing the flag.
						id: SESSIONPORT_COMMAND_IDS.checkpointCompact,
						title: "Checkpoint without reasoning (compact)",
						description:
							"Smaller checkpoint that leaves out the model's reasoning text; everything else is kept.",
						group: "SessionPort",
						bind: false,
						palette: true,
						slash: { name: "checkpoint-compact", arguments: true },
						run: async (rawInput) => {
							const rest = rawInput?.trim() ?? "";
							await handlers.checkpoint(rest.length === 0 ? "--compact" : `--compact ${rest}`);
						},
					},
					{
						id: SESSIONPORT_COMMAND_IDS.restore,
						title: "Restore project sessions",
						description:
							"Preview and restore a checkpoint; confirm any local replacement.",
						group: "SessionPort",
						bind: false,
						palette: true,
						slash: { name: "restore", arguments: true },
						run: async (rawInput) => {
							await handlers.restore(rawInput);
						},
					},
					// The local-first default publishes checkpoint, restore, and
					// settings. `/sync` exists only when an explicit cloud-auth
					// handler was injected.
					...(handlers.settings !== undefined
						? [
								{
									id: SESSIONPORT_COMMAND_IDS.settings,
									title: "SessionPort settings",
									description:
										"Turn optional SessionPort sidebar actions on or off.",
									group: "SessionPort",
									bind: false as const,
									palette: true as const,
									slash: { name: "sessionport" },
									run: () => {
										handlers.settings!();
									},
								},
							]
						: []),
					...(handlers.sync !== undefined
						? [
								{
									id: SESSIONPORT_COMMAND_IDS.sync,
									title: "Cloud sign-in",
									description:
										"Sign in to SessionPort cloud on this device.",
									group: "SessionPort",
									bind: false as const,
									palette: true as const,
									slash: { name: "sync", arguments: true as const },
									run: async (rawInput: string | undefined) => {
										await handlers.sync!(rawInput);
									},
								},
							]
						: []),
				],
			}));
			return null;
		},
	});
}

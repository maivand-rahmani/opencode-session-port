import type { CheckpointPayload, JsonObject, JsonValue, SessionRecord } from "../contracts/index.ts";

/**
 * Compact checkpoints (owner-approved 2026-12-20, opt-in only).
 *
 * `/checkpoint --compact` leaves out every message `content` item whose
 * `type` is `"reasoning"`. Nothing else changes: sessions, messages, message
 * order, every other content item and every other field stay exactly as
 * collected, and a message whose content is not an array passes through
 * untouched. The shape is the one counted in the 2026-11-13 read-only
 * analysis of a real database (`docs/evidence/checkpoint-compression-analysis-20261113.md`);
 * it has not been checked against a running OpenCode 2.6.6 host.
 *
 * This is lossy on purpose: a compact checkpoint restores without the
 * model's reasoning text. It is never the default.
 */
export const COMPACT_DROPPED_CONTENT_TYPE = "reasoning";

export interface CompactStats {
	/** Reasoning items left out across all messages. */
	readonly reasoningItemsDropped: number;
	/** Messages that had at least one reasoning item left out. */
	readonly messagesChanged: number;
}

export function compactCheckpointPayload(payload: CheckpointPayload): {
	readonly payload: CheckpointPayload;
	readonly stats: CompactStats;
} {
	let reasoningItemsDropped = 0;
	let messagesChanged = 0;
	const sessions: SessionRecord[] = Array.from(payload.sessions, (record) => ({
		info: record.info,
		messages: Array.from(record.messages, (message) => {
			const content = message["content"];
			if (!Array.isArray(content)) return message;
			// Snapshotted JSON arrays have a null prototype (no iterator), so index.
			const kept: JsonValue[] = [];
			for (let index = 0; index < content.length; index += 1) {
				const item = content[index] as JsonValue;
				if (isDroppedItem(item)) reasoningItemsDropped += 1;
				else kept.push(item);
			}
			if (kept.length === content.length) return message;
			messagesChanged += 1;
			const next: JsonObject = { ...message, content: kept };
			return next;
		}),
	}));
	return { payload: { sessions }, stats: { reasoningItemsDropped, messagesChanged } };
}

function isDroppedItem(item: JsonValue): boolean {
	return (
		item !== null &&
		typeof item === "object" &&
		!Array.isArray(item) &&
		(item as JsonObject)["type"] === COMPACT_DROPPED_CONTENT_TYPE
	);
}

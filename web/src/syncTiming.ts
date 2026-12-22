/** WebSocket events and receipt deadlines always take priority over these safety checks. */
export const journalFallbackMs = 10 * 60_000;
export const fullRoomRefreshMs = 30 * 60_000;

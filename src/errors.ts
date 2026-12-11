// Errors that mean "the database can't serve us right now", as opposed to a
// bug. ADR 0001: answer these with 503 + Retry-After; acknowledge nothing.

// Network errors from the driver's socket.
const NETWORK_CODES = new Set([
	"ECONNREFUSED",
	"ECONNRESET",
	"ETIMEDOUT",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"ENOTFOUND",
	"EPIPE",
]);

// PostgreSQL SQLSTATEs.
const UNAVAILABLE_SQLSTATES = new Set([
	"53300", // too_many_connections
	"55P03", // lock_not_available (lock_timeout)
	"57014", // query_canceled (statement_timeout)
	"57P01", // admin_shutdown (connection terminated)
	"57P02", // crash_shutdown
	"57P03", // cannot_connect_now (starting up / shutting down)
]);

// Driver errors that only carry a message.
const UNAVAILABLE_MESSAGES = [
	"timeout exceeded when trying to connect",
	"Connection terminated",
	"Client was closed and is not queryable",
	"Client has encountered a connection error",
];

export function isDatabaseUnavailable(err: unknown): boolean {
	if (typeof err !== "object" || err === null) return false;
	const code = "code" in err ? String(err.code) : "";
	if (NETWORK_CODES.has(code) || UNAVAILABLE_SQLSTATES.has(code)) return true;
	if (code.startsWith("08")) return true; // connection_exception class
	const message = "message" in err ? String(err.message) : "";
	return UNAVAILABLE_MESSAGES.some((m) => message.includes(m));
}

// Seconds a client should wait before retrying after a 503.
export const RETRY_AFTER_SECONDS = 1;

import { randomUUID } from "node:crypto";
import { isSpanContextValid, trace } from "@opentelemetry/api";
import pino, { type DestinationStream, type Logger } from "pino";

// One JSON log format for the API and the worker. LOG_LEVEL=silent turns
// logging off (tests). Header values that could carry secrets are redacted.
export function createLogger(
	destination?: DestinationStream,
	service = "market-open-orders",
): Logger {
	return pino(
		{
			level: process.env.LOG_LEVEL ?? "info",
			base: { service },
			timestamp: pino.stdTimeFunctions.isoTime,
			formatters: { level: (label) => ({ level: label }) },
			// Lets a log line be joined to its trace.
			mixin() {
				const ctx = trace.getActiveSpan()?.spanContext();
				return ctx && isSpanContextValid(ctx)
					? { trace_id: ctx.traceId, span_id: ctx.spanId }
					: {};
			},
			redact: {
				paths: [
					"req.headers.authorization",
					"req.headers.cookie",
					"headers.authorization",
					"headers.cookie",
				],
				censor: "[redacted]",
			},
		},
		destination,
	);
}

// Keep a caller's request ID if it looks sane, so one ID follows a request
// across services; otherwise make one. Never trust it for anything else.
const REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;

export function requestIdFrom(header: string | string[] | undefined): string {
	return typeof header === "string" && REQUEST_ID.test(header)
		? header
		: randomUUID();
}

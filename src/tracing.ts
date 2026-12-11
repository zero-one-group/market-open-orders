import {
	type Attributes,
	context,
	propagation,
	type Span,
	SpanKind,
	SpanStatusCode,
	trace,
} from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
	BatchSpanProcessor,
	SimpleSpanProcessor,
	type SpanExporter,
	TracerProvider,
} from "@opentelemetry/sdk-trace";
import type { FastifyInstance, FastifyRequest } from "fastify";

// Tracing is off unless OTEL_EXPORTER_OTLP_ENDPOINT is set (or a test passes
// an exporter). Off, the OpenTelemetry API is a no-op, so the spans below
// cost almost nothing.
export function startTracing(
	serviceName: string,
	options: { exporter?: SpanExporter } = {},
): TracerProvider | undefined {
	const exporter =
		options.exporter ??
		(process.env.OTEL_EXPORTER_OTLP_ENDPOINT
			? new OTLPTraceExporter()
			: undefined);
	if (!exporter) return undefined;

	const provider = new TracerProvider({
		resource: resourceFromAttributes({
			"service.name": process.env.OTEL_SERVICE_NAME ?? serviceName,
		}),
		spanProcessors: [
			// Tests want spans at once; production batches them off the hot path.
			options.exporter
				? new SimpleSpanProcessor({ exporter })
				: new BatchSpanProcessor({ exporter }),
		],
	});
	trace.setGlobalTracerProvider(provider);
	context.setGlobalContextManager(
		new AsyncLocalStorageContextManager().enable(),
	);
	propagation.setGlobalPropagator(new W3CTraceContextPropagator());
	return provider;
}

// Flushes buffered spans on shutdown, but never holds shutdown hostage to
// an unreachable collector.
export async function stopTracing(
	provider: TracerProvider | undefined,
	timeoutMs = 2_000,
): Promise<void> {
	if (!provider) return;
	await Promise.race([
		provider.shutdown().catch(() => undefined),
		new Promise((resolve) => setTimeout(resolve, timeoutMs).unref()),
	]);
}

function tracer() {
	return trace.getTracer("market-open-orders");
}

// Runs fn inside a child span of whatever span is active; records errors.
export function inSpan<T>(
	name: string,
	attributes: Attributes,
	fn: (span: Span) => Promise<T>,
	kind: SpanKind = SpanKind.INTERNAL,
): Promise<T> {
	return tracer().startActiveSpan(name, { kind, attributes }, async (span) => {
		try {
			return await fn(span);
		} catch (err) {
			span.recordException(err as Error);
			span.setStatus({ code: SpanStatusCode.ERROR });
			throw err;
		} finally {
			span.end();
		}
	});
}

// One SERVER span per HTTP request, continuing the caller's trace if it sent
// a W3C traceparent header. Handlers run inside it, so inSpan() nests.
export function registerTracing(app: FastifyInstance): void {
	const spans = new WeakMap<FastifyRequest, Span>();

	app.addHook("onRequest", (req, _reply, done) => {
		const parent = propagation.extract(context.active(), req.headers);
		const route = req.routeOptions.url ?? "unmatched";
		const span = tracer().startSpan(
			`${req.method} ${route}`,
			{
				kind: SpanKind.SERVER,
				attributes: {
					"http.request.method": req.method,
					"http.route": route,
					"request.id": req.id,
				},
			},
			parent,
		);
		spans.set(req, span);
		context.with(trace.setSpan(parent, span), done);
	});

	app.addHook("onResponse", async (req, reply) => {
		const span = spans.get(req);
		if (!span) return;
		span.setAttribute("http.response.status_code", reply.statusCode);
		if (reply.statusCode >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
		span.end();
	});
}

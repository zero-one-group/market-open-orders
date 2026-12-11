// The exchange as the dispatch worker sees it (ADR 0001, "Dispatch").
// The order ID is sent as the client order ID, so the exchange can ignore a
// copy it has already received.

export type ExchangeOrder = {
	clientOrderId: string;
	symbol: string;
	qty: number;
	limitPrice: number;
};

export type SendResult =
	| { kind: "accepted" }
	| { kind: "rejected"; reason: string };

export type LookupResult =
	| { kind: "open" }
	| { kind: "filled"; fillPrice: number }
	| { kind: "rejected"; reason: string }
	| { kind: "not_found" };

// No answer in time. The exchange may or may not have the order: the caller
// must treat the outcome as UNKNOWN, never as a failure.
export class ExchangeTimeout extends Error {
	constructor(message = "exchange did not answer in time") {
		super(message);
		this.name = "ExchangeTimeout";
	}
}

export interface Exchange {
	send(order: ExchangeOrder): Promise<SendResult>;
	lookup(clientOrderId: string): Promise<LookupResult>;
}

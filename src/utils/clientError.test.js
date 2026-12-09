import { test } from "node:test";
import assert from "node:assert/strict";
import { clientMessage, isInternalError, GENERIC_CLIENT_MESSAGE } from "./clientError.js";

const named = (name, message, extra = {}) => Object.assign(new Error(message), { name }, extra);

test("the 2026-12-08 Prisma unreachable error is hidden", () => {
    const e = named(
        "PrismaClientInitializationError",
        "\nInvalid `prisma.gift.count()` invocation:\n\nCan't reach database server at `10.37.0.3:5432`"
    );
    assert.equal(isInternalError(e), true);
    assert.equal(clientMessage(e), GENERIC_CLIENT_MESSAGE);
});

test("Prisma errors are hidden by class even without telltale text", () => {
    assert.equal(clientMessage(named("PrismaClientKnownRequestError", "Unique constraint failed", { code: "P2002" })), GENERIC_CLIENT_MESSAGE);
});

test("the ledger's plain Error with code P2002 keeps its message", () => {
    const e = Object.assign(new Error("Duplicate gift send (already processed)"), { code: "P2002" });
    assert.equal(clientMessage(e), "Duplicate gift send (already processed)");
});

test("business messages pass through", () => {
    for (const m of ["Stream not found", "Insufficient coins. Required: 100, Available: 5", "Your personal coins are currently frozen by admin."]) {
        assert.equal(clientMessage(new Error(m)), m);
    }
});

test("ledger unavailable is hidden, other ledger errors are not", () => {
    assert.equal(clientMessage(named("LedgerError", "Ledger service unreachable: fetch failed", { code: "LEDGER_UNAVAILABLE" })), GENERIC_CLIENT_MESSAGE);
    assert.equal(clientMessage(named("LedgerError", "Gift is not available", { code: "GIFT_INACTIVE" })), "Gift is not available");
});

test("network, Redis and runtime errors are hidden", () => {
    assert.equal(clientMessage(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })), GENERIC_CLIENT_MESSAGE);
    assert.equal(clientMessage(new Error("Redis connection closed")), GENERIC_CLIENT_MESSAGE);
    assert.equal(clientMessage(new TypeError("Cannot read properties of undefined (reading 'id')")), GENERIC_CLIENT_MESSAGE);
});

test("empty or missing errors get the fallback", () => {
    assert.equal(clientMessage(undefined), GENERIC_CLIENT_MESSAGE);
    assert.equal(clientMessage(new Error("")), GENERIC_CLIENT_MESSAGE);
    assert.equal(clientMessage("oops", "Failed to load"), "Failed to load");
    assert.equal(clientMessage(new Error("   "), "Failed to send gift"), "Failed to send gift");
});

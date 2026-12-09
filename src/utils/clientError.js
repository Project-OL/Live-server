/**
 * What an error may tell the app.
 *
 * Controllers answer `{ success: false, message: error.message }`, which is right for the business
 * errors we throw ourselves ("Stream not found", "Insufficient coins") — the app shows that text.
 * But an infrastructure failure carries internals: during the 2026-12-08 Cloud SQL maintenance
 * restart the gift sheet showed "Invalid `prisma.gift.count()` invocation: Can't reach database
 * server at `10.37.0.3:5432`" to users. Those get a generic text instead, and the original is logged
 * here. The response shape and status code do not change.
 */

export const GENERIC_CLIENT_MESSAGE = "Something went wrong. Please try again.";

const SYSTEM_CODES = new Set([
    "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EPIPE",
    "EHOSTUNREACH", "ENETUNREACH", "ECONNABORTED", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET"
]);

// Programming bugs ("Cannot read properties of undefined (reading 'id')") are internal too.
const RUNTIME_ERROR_NAMES = new Set(["TypeError", "ReferenceError", "SyntaxError", "RangeError"]);

const INTERNAL_TEXT =
    /prisma|invocation|database server|\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b|ECONNREFUSED|ETIMEDOUT|ECONNRESET|socket hang up|fetch failed|redis|connection (?:pool|terminated|closed)/i;

/** @param {unknown} error */
export const isInternalError = (error) => {
    if (!error || typeof error !== "object") return false;
    const name = String(error.name || "");
    // By class, not by `code`: toLocalError() deliberately throws a plain Error with code P2002.
    if (name.startsWith("PrismaClient")) return true;
    if (RUNTIME_ERROR_NAMES.has(name)) return true;
    if (name === "LedgerError" && error.code === "LEDGER_UNAVAILABLE") return true;
    if (typeof error.code === "string" && SYSTEM_CODES.has(error.code)) return true;
    return INTERNAL_TEXT.test(String(error.message || ""));
};

/**
 * The message to send the app for `error`: its own text for business errors, a generic one for
 * internal failures or when there is no text.
 * @param {unknown} error
 * @param {string} [fallback]
 */
export const clientMessage = (error, fallback = GENERIC_CLIENT_MESSAGE) => {
    if (isInternalError(error)) {
        // Many catch blocks never logged: keep the hidden detail in pm2_errors (Cloud Logging).
        console.error("[clientError] internal error hidden from client:", error);
        return fallback;
    }
    const message = error && typeof error === "object" ? error.message : undefined;
    return typeof message === "string" && message.trim() ? message : fallback;
};

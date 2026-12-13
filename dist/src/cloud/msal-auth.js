/** A persisted explicit choice wins. Never take an arbitrary first account from a multi-account cache. */
export function selectMicrosoftAccount(accounts, redirected, preferredId, active) {
    if (redirected) {
        return accounts.find(a => a.homeAccountId === redirected.homeAccountId) ?? redirected;
    }
    if (preferredId)
        return accounts.find(a => a.homeAccountId === preferredId) ?? null;
    if (active)
        return accounts.find(a => a.homeAccountId === active.homeAccountId) ?? null;
    return accounts.length === 1 ? (accounts[0] ?? null) : null;
}
export function classifyMicrosoftAuthError(error) {
    const value = error && typeof error === 'object' ? error : {};
    const code = [value.errorCode, value.subError, value.name].filter(v => typeof v === 'string').join(' ').toLowerCase();
    const message = typeof value.message === 'string' ? value.message.toLowerCase() : '';
    if (/interaction_required|login_required|consent_required|no_tokens_found|no_account_error|no_account_in_silent_request|no_account_found|refresh_token_expired|invalid_grant|user_login_required|interactionrequiredautherror|silent_sso_error/.test(code))
        return 'interaction';
    if (/network|connection|failed_to_fetch|fetch_failed|offline|no_network/.test(code) ||
        /networkerror|failed to fetch|network request failed/.test(message))
        return 'network';
    if (/timeout|timed_out|monitor_window|iframe_bridge/.test(code) || /timeout|timed out/.test(message))
        return 'timeout';
    if (/server_error|temporarily_unavailable|service_unavailable|5\d\d/.test(code))
        return 'server';
    return 'unknown';
}
/** Retry only a settled SDK timeout, never an app deadline or a Graph operation. */
async function retrySettledSilentTimeout(run, guard) {
    guard();
    try {
        const result = await run();
        guard();
        return result;
    }
    catch (error) {
        guard();
        if (classifyMicrosoftAuthError(error) !== 'timeout' || error?.errorCode === 'auth_timeout')
            throw error;
    }
    const result = await run();
    guard();
    return result;
}
/** Explicit recovery/SSO waits are bounded; an expired wait must not start another attempt. */
export async function retrySilentTimeout(run, guard, deadline = 30000) {
    let active = true;
    const check = () => { if (!active)
        throw { errorCode: 'auth_timeout' }; guard(); };
    try {
        return await withinMicrosoftAuthDeadline(() => retrySettledSilentTimeout(run, check), deadline);
    }
    finally {
        active = false;
    }
}
/** A single account's pending SDK acquisition and an expiry-bound memory-only cache.
 * A caller deadline does not release a still-running SDK job. Forced renewal
 * supersedes normal acquisition; old results cannot refill the cache. */
export class MicrosoftTokenRequests {
    now;
    deadline;
    context = '';
    epoch = 0;
    refreshRequired = false;
    pending = null;
    cached = null;
    constructor(now = () => Date.now(), deadline = 30000) {
        this.now = now;
        this.deadline = deadline;
    }
    invalidate() { this.epoch++; this.context = ''; this.pending = null; this.cached = null; this.refreshRequired = false; }
    rejectToken(context) { this.invalidate(); this.context = context; this.refreshRequired = true; }
    generation() { return this.epoch; }
    /** Seed the existing cache only from a guarded, scope-validated MSAL result. */
    reuse(context, result) {
        if (this.context !== context) {
            this.invalidate();
            this.context = context;
        }
        if (this.pending || this.refreshRequired)
            return;
        const expires = result.expiresOn?.getTime();
        if (result.accessToken && typeof expires === 'number' && Number.isFinite(expires) && expires - this.now() > 60000)
            this.cached = { result, until: expires - 60000 };
    }
    async acquire(context, force, run, guard, rejectedToken) {
        guard();
        if (this.context !== context) {
            this.invalidate();
            this.context = context;
        }
        const epoch = this.epoch;
        const check = () => { if (epoch !== this.epoch)
            throw new Error('Microsoftの認証状態が変更されました。再試行してください。'); guard(); };
        // A late 401 for the previous bearer must not force another SDK renewal
        // if a parallel request has already obtained a different, valid token.
        // Explicit user reauthentication has no rejected-token hint and is unchanged.
        if (force && rejectedToken && !this.refreshRequired && !this.pending && this.cached && this.cached.until > this.now() && this.cached.result.accessToken !== rejectedToken) {
            check();
            return this.cached.result;
        }
        force = force || this.refreshRequired;
        if (force) {
            this.cached = null;
            this.refreshRequired = true;
        }
        let job = this.pending;
        if (!job || force && !job.forced) {
            if (!force && this.cached && this.cached.until > this.now()) {
                check();
                return this.cached.result;
            }
            const previous = job;
            const next = { forced: force, promise: Promise.resolve().then(async () => {
                    let result;
                    try {
                        result = await retrySettledSilentTimeout(() => next.replacement ?? run(force), check);
                    }
                    catch (error) {
                        check();
                        if (next.replacement)
                            return next.replacement;
                        throw error;
                    }
                    check();
                    if (next.replacement)
                        return next.replacement;
                    const now = this.now(), expires = result.expiresOn?.getTime();
                    if (this.pending === next) {
                        if (next.forced)
                            this.refreshRequired = false;
                        this.cached = typeof expires === 'number' && Number.isFinite(expires) && expires - now > 60000
                            ? { result, until: expires - 60000 } : null;
                    }
                    return result;
                }).finally(() => { if (this.pending === next)
                    this.pending = null; }) };
            // Wake callers of a stalled normal acquisition as soon as the forced
            // replacement settles. Its obsolete SDK request may finish later.
            if (!force) {
                const replaced = new Promise(resolve => { next.replace = resolve; });
                next.promise = Promise.race([next.promise, replaced]);
            }
            if (previous) {
                previous.replacement = next.promise;
                previous.replace?.(next.promise);
            }
            this.pending = job = next;
        }
        const result = await withinMicrosoftAuthDeadline(() => job.promise, this.deadline);
        check();
        return result;
    }
}
/** Bound app-side waits even when a browser iframe or SDK operation stalls.
 * MSAL also bounds its iframe lifetime. Late results cannot select an account. */
export async function withinMicrosoftAuthDeadline(run, ms = 30000) {
    let timer;
    try {
        return await Promise.race([run(), new Promise((_, reject) => { timer = setTimeout(() => reject({ errorCode: 'auth_timeout' }), ms); })]);
    }
    finally {
        if (timer !== undefined)
            clearTimeout(timer);
    }
}
/** Reuse a Microsoft session only when the returned identity matches the pinned account. */
export async function restoreMicrosoftSession(expected, run, guard) {
    if (!expected)
        return null;
    guard();
    const result = await retrySilentTimeout(run, guard, 8000);
    guard();
    return result.account?.homeAccountId === expected && result.accessToken ? result : null;
}

/** Read-only projection from encrypted rule metadata and confirmed card rows. */
import { fixedRuleKey, fixedRuleEligible, fixedRuleMatchesKey, fixedRouteMatchesKey, matchingRule, sortedRules } from '../cloud/merchant-rules.js';
import { confirmedRecords } from '../importers/batch-policy.js';
import { statementPeriod } from '../models/types.js';
import { changePeriod } from '../summary/monthly-summary.js';
import { withUsageForecast } from '../cloud/card-fixed-estimates.js';
import { fixedCostEvidence } from '../subscriptions/detect.js';
import { fixedCostState, pausedOnDay, withCardForecastPrice } from './contracts.js';
import { fixedCostsForCalculation } from './payment-history.js';
import { measureFinanceSync } from '../cloud/performance-diagnostics.js';
export function latestFixedEvidence(rows, frequency) {
    const sorted = [...rows].sort((a, b) => b.usedOn.localeCompare(a.usedOn) || b.paymentDate.localeCompare(a.paymentDate));
    const latest = sorted[0];
    if (!latest)
        return null;
    // An identical issuer merchant may be used for both ordinary and recurring purchases.
    const peers = sorted.filter(r => frequency === 'weekly' ? r.usedOn === latest.usedOn : frequency === 'yearly' ? r.usedOn.slice(0, 4) === latest.usedOn.slice(0, 4) : r.usedOn.slice(0, 7) === latest.usedOn.slice(0, 7));
    return latest.amount > 0 && peers.length === 1 ? latest : null;
}
function routeEvidence(evidence, key, mode) {
    if (mode === 'exact' && !key.startsWith('null|'))
        return (evidence.get(key) ?? []).map(row => ({ key, row }));
    return [...evidence].flatMap(([actual, rows]) => fixedRouteMatchesKey(key, mode, actual) ? rows.map(row => ({ key: actual, row })) : []);
}
export function ruleFixedCharge(source, rule, today, evidence = fixedCostEvidence(source, today)) {
    const fixed = rule.fixedCost;
    if (!fixed)
        return null;
    const history = fixed.previous ?? [];
    const current = (fixed.endOn && fixed.endOn < fixed.startOn ? [] : routeEvidence(evidence, fixedRuleKey(rule), rule.mode)).filter(({ row: r }) => (!history.length || r.usedOn >= fixed.startOn) && (!fixed.endOn || r.usedOn <= fixed.endOn) && !pausedOnDay(fixed.pauses ?? [], r.usedOn));
    if (current.length) {
        const charge = latestFixedEvidence(current.map(x => x.row), fixed.frequency);
        const actual = current.find(x => x.row === charge);
        // An issuer row cannot establish two prices for overlapping registered contracts.
        return actual && source.rules.some(other => other.id !== rule.id && ruleOwnsKeyOnDay(other, actual.key, actual.row.usedOn)) ? null : charge && actual ? { ...charge, cardId: actual.key.slice(0, actual.key.indexOf('|')), merchant: actual.key.slice(actual.key.indexOf('|') + 1) } : null;
    }
    for (let i = history.length - 1; i >= 0; i--) {
        const previous = history[i];
        const lower = previous.startOn ?? history[i - 1]?.through;
        const upper = history[i + 1]?.through ?? fixed.startOn;
        // Legacy history stored the change date inclusively. Exclude that boundary
        // rather than using a potentially unrelated observation as a price.
        const rows = routeEvidence(evidence, previous.key, previous.mode ?? 'exact').filter(({ row: r }) => r.usedOn < previous.through && r.usedOn < upper && (!lower || r.usedOn >= lower) && !pausedOnDay(previous.pauses ?? [], r.usedOn));
        if (rows.length) {
            if (rows.some(({ key, row }) => source.rules.some(other => other.id !== rule.id && ruleOwnsKeyOnDay(other, key, row.usedOn))))
                return null;
            const charge = latestFixedEvidence(rows.map(x => x.row), previous.frequency ?? fixed.frequency);
            const actual = rows.find(x => x.row === charge);
            return charge && actual ? { ...charge, cardId: actual.key.slice(0, actual.key.indexOf('|')), merchant: actual.key.slice(actual.key.indexOf('|') + 1), previousRoute: true } : null;
        }
    }
    return null;
}
/** Confirmed payment months, not purchase-calendar months: issuer statement
 * coverage cannot establish that every purchase in a calendar month was imported.
 * Missing statements must never become zero observations. */
export function ruleUsageSummary(source, rule, today, evidence = fixedCostEvidence(source, today)) {
    const owns = (candidate, key, day) => {
        const f = candidate.fixedCost;
        if (!f)
            return false;
        const current = fixedRuleMatchesKey(candidate, key) && (!f.previous?.length || day >= f.startOn) && (!f.endOn || day <= f.endOn) && !pausedOnDay(f.pauses ?? [], day);
        return current || ruleOwnsKeyOnDay(candidate, key, day);
    };
    const rows = [...evidence].flatMap(([key, values]) => values.flatMap(row => {
        if (!owns(rule, key, row.usedOn))
            return [];
        const cardId = key.slice(0, key.indexOf('|')), merchant = key.slice(key.indexOf('|') + 1);
        return [{ ...row, cardId, merchant, ambiguous: source.rules.some(other => other.id !== rule.id && (other.fixedCost?.aggregation === 'usage' ? owns(other, key, row.usedOn) : ruleOwnsKeyOnDay(other, key, row.usedOn))) }];
    }));
    const verified = confirmedRecords(source.records), coverage = new Set(verified.flatMap(({ statement: s }) => {
        const p = statementPeriod(s);
        return s.cardId && p ? [`${s.cardId}|${p}`] : [];
    }));
    // For all-card rules use cards with actual matching evidence. An unseen card
    // cannot establish a spending route. Known cards without coverage stay unknown.
    const current = today.slice(0, 7), periods = [-3, -2, -1].map(n => changePeriod(current, n));
    const recent = rows.filter(r => r.period >= periods[0]);
    const latestPastPeriod = rows.map(r => r.period).sort().at(-1);
    const scopes = new Set(rule.cardId ? [rule.cardId] : (recent.length ? recent : rows.filter(r => r.period === latestPastPeriod)).map(r => r.cardId));
    const observed = new Set(source.records.map(r => statementPeriod(r.statement)));
    const safe = (values) => { const total = values.reduce((a, b) => a + b, 0); if (!Number.isSafeInteger(total))
        throw new Error('固定費の利用実績が大きすぎます。'); return total; };
    const summarize = (period) => {
        const matched = rows.filter(r => r.period === period), cards = [...new Set(matched.map(r => r.cardId))].map(cardId => ({ cardId, amount: safe(matched.filter(r => r.cardId === cardId).map(r => r.amount)) }));
        const relevant = new Set([...scopes, ...cards.map(c => c.cardId)]);
        const globallyZero = source.assets.cardNoUseMonths?.includes(period) && !observed.has(period);
        const complete = (globallyZero || relevant.size > 0 && [...relevant].every(id => coverage.has(`${id}|${period}`))) && !matched.some(r => r.ambiguous);
        const confirmedAmount = safe(cards.map(c => c.amount));
        return { period, amount: complete ? confirmedAmount : null, confirmedAmount, count: matched.length, cards };
    };
    const months = periods.map(summarize);
    const known = months.filter(m => m.amount !== null), average = known.length ? Math.max(0, Math.round(safe(known.map(m => m.amount)) / known.length)) : null;
    // The most recent positive confirmed cycle establishes the current route.
    // If several cards were used, distribute the estimate instead of doubling it.
    const actual = rows.filter(r => !r.ambiguous).sort((a, b) => b.usedOn.localeCompare(a.usedOn) || b.paymentDate.localeCompare(a.paymentDate) || a.cardId.localeCompare(b.cardId))[0];
    const lastPositive = rows.filter(r => !r.ambiguous && r.amount > 0).sort((a, b) => b.usedOn.localeCompare(a.usedOn) || b.paymentDate.localeCompare(a.paymentDate))[0];
    const routeRows = lastPositive ? rows.filter(r => !r.ambiguous && r.usedOn.slice(0, 7) === lastPositive.usedOn.slice(0, 7)) : [];
    const positive = rule.cardId ? [{ cardId: rule.cardId, amount: 1 }] : [...new Set(routeRows.map(r => r.cardId))].map(cardId => ({ cardId, amount: safe(routeRows.filter(r => r.cardId === cardId).map(r => r.amount)) })).filter(c => c.amount > 0);
    const weight = safe(positive.map(c => c.amount));
    let allocated = 0;
    const cards = positive.map((c, i) => { const amount = i === positive.length - 1 ? (average ?? 0) - allocated : Math.floor((average ?? 0) * (c.amount / weight)); allocated += amount; return { cardId: c.cardId, amount }; });
    return { months, currentMonth: summarize(current), average, sampleCount: known.length, cards, latestCharge: actual ?? null };
}
/** Only plain card contracts can be retired into rules without losing dated non-card routes. */
export function migratableCardCost(item) {
    return item.payment === 'card' && !!item.cardId && (!item.merchantKey || item.merchantKey.startsWith(item.cardId + '|')) && !item.paymentHistory;
}
export function migratedCardCostIds(source) {
    return new Set([...(source.fixedCostMigrations ?? []), ...source.rules.flatMap(r => r.fixedCost?.legacyId ? [r.fixedCost.legacyId] : [])]);
}
/** A later non-overlapping contract does not own a former route's observations. */
function ruleOwnsKeyOnDay(rule, key, day) {
    const f = rule.fixedCost;
    if (!f)
        return false;
    if (f.endOn && day > f.endOn)
        return false;
    if (fixedRuleMatchesKey(rule, key) && day >= f.startOn)
        return !pausedOnDay(f.pauses ?? [], day);
    return (f.previous ?? []).some((route, i) => fixedRouteMatchesKey(route.key, route.mode ?? 'exact', key) && day >= (route.startOn ?? f.previous?.[i - 1]?.through ?? '0001-01-01') && day < route.through && !pausedOnDay(route.pauses ?? [], day));
}
/** Compare dated card-route intervals, not a permanent ownership of a key.
 * Unknown legacy start/end boundaries remain conservative. */
export function ruleOverlapsContract(rule, contract) {
    const f = rule.fixedCost;
    if (!f)
        return false;
    const routes = fixedCostsForCalculation({ recurring: 'kind' in contract ? [contract] : [], fixedCosts: 'payment' in contract ? [contract] : [] });
    const previous = f.previous ?? [];
    const ruleRoutes = [...previous.map((p, i) => ({ key: p.key, mode: p.mode ?? 'exact', start: p.startOn ?? previous[i - 1]?.through ?? '0001-01-01', endExclusive: p.through })), { key: fixedRuleKey(rule), mode: rule.mode, start: f.startOn, endExclusive: null }];
    return routes.some(route => route.payment === 'card' && !!route.merchantKey && ruleRoutes.some(r => {
        if (!fixedRouteMatchesKey(r.key, r.mode, route.merchantKey))
            return false;
        const lower = route.startOn > r.start ? route.startOn : r.start;
        return (!route.endOn || lower <= route.endOn) && (!f.endOn || lower <= f.endOn) && (!r.endExclusive || lower < r.endExclusive);
    }));
}
export function legacyCardCostForRule(source, rule) {
    const migrated = migratedCardCostIds(source);
    const matches = (source.assets.fixedCosts ?? []).filter(x => migratableCardCost(x) && !migrated.has(x.id) && !!x.merchantKey && fixedRuleMatchesKey(rule, x.merchantKey) && (!rule.fixedCost || ruleOverlapsContract(rule, x)));
    return matches.length === 1 ? matches[0] : undefined;
}
export function ruleFixedState(f, today) {
    return f.state === 'active' ? fixedCostState({ startOn: f.startOn, endOn: f.endOn ?? null, pauses: f.pauses ?? [] }, today) : f.state;
}
export function fixedCostRuleViews(source, today, evidence = fixedCostEvidence(source, today)) {
    return source.rules.flatMap(rule => {
        const f = rule.fixedCost;
        if (!f)
            return [];
        const usage = f.aggregation === 'usage' ? ruleUsageSummary(source, rule, today, evidence) : null;
        const charge = usage ? usage.latestCharge : ruleFixedCharge(source, rule, today, evidence);
        const categoryId = charge?.merchant && charge.cardId ? matchingRule(charge.merchant, charge.cardId, source.rules)?.categoryId ?? null : rule.categoryId ?? null;
        return [{ rule, charge, usage, categoryId, status: ruleFixedState(f, today) }];
    });
}
/** No write, no synthetic actual expense. Only future estimates use the projected price. */
function calculateFixedCosts(source, today) {
    const migrated = migratedCardCostIds(source), evidence = fixedCostEvidence(source, today), views = fixedCostRuleViews(source, today, evidence);
    const fixedCosts = (source.assets.fixedCosts ?? []).flatMap(item => {
        if (migratableCardCost(item) && (migrated.has(item.id) || source.rules.some(rule => ruleOverlapsContract(rule, item))))
            return [];
        if (!migratableCardCost(item) || !item.merchantKey)
            return [item]; // retain unresolved or mixed historical routes
        const charge = latestFixedEvidence((evidence.get(item.merchantKey) ?? []).filter(r => r.usedOn >= item.startOn && (!item.endOn || r.usedOn <= item.endOn) && !pausedOnDay(item.pauses, r.usedOn)), item.frequency);
        if (!charge)
            return [item]; // preserve the legacy registered price until explicit migration
        return [withCardForecastPrice(item, { effectiveOn: charge.usedOn, amount: charge.amount })];
    });
    const usageForecasts = [];
    for (const { rule, charge, usage, categoryId } of views) {
        const f = rule.fixedCost;
        if (usage) {
            if (ruleFixedState(f, today) === 'active' && usage.average !== null)
                for (const card of usage.cards)
                    if (card.amount > 0)
                        usageForecasts.push({ id: f.legacyId ?? rule.id, cardId: card.cardId, amount: card.amount, startOn: today, endOn: f.endOn ?? null, pauses: f.pauses ?? [] });
            continue; // Usage estimates are payment-month buckets, never synthetic purchase dates.
        }
        const registered = source.assets.fixedCosts?.find(x => x.id === f.legacyId);
        const append = (key, mode, startOn, endOn, frequency, pauses, price) => {
            if (endOn && endOn < startOn)
                return;
            const cardId = key.startsWith('null|') ? price.cardId : key.slice(0, key.indexOf('|')), day = Number(price.usedOn.slice(8, 10));
            if (!cardId)
                return;
            fixedCosts.push(withCardForecastPrice({ id: f.legacyId ?? rule.id, name: rule.displayName || rule.pattern, payment: 'card', cardId, merchantKey: key, categoryId,
                frequency, dayOfMonth: frequency === 'weekly' ? null : day, monthOfYear: frequency === 'yearly' ? Number(price.usedOn.slice(5, 7)) : null,
                weekday: frequency === 'weekly' ? new Date(price.usedOn + 'T00:00:00Z').getUTCDay() : null, startOn, endOn, amount: price.amount,
                priceKind: 'fixed', pricing: registered?.pricing ?? [], pauses, note: '', updatedAt: '1970-01-01T00:00:00.000Z' }, { effectiveOn: price.usedOn, amount: price.amount }, mode));
        };
        // Undated legacy stops have no trustworthy active interval.
        if (charge && !(f.state === 'ended' && !f.endOn || f.state === 'paused' && !f.pauses?.some(p => p.endOn === null)))
            append(fixedRuleKey(rule), rule.mode, f.startOn, f.endOn ?? null, f.frequency, f.pauses ?? [], charge);
        for (const previous of f.previous ?? []) {
            // Older histories lack lifecycle information. Never manufacture a past contract.
            if (!previous.startOn || !previous.frequency || !previous.pauses)
                continue;
            const end = new Date(Date.parse(previous.through + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
            const lower = previous.startOn;
            const candidates = routeEvidence(evidence, previous.key, previous.mode ?? 'exact').filter(({ row: r }) => r.usedOn >= lower && r.usedOn <= end && !pausedOnDay(previous.pauses, r.usedOn));
            const rawCharge = latestFixedEvidence(candidates.map(x => x.row), previous.frequency);
            const actual = candidates.find(x => x.row === rawCharge);
            const oldCharge = rawCharge && actual ? { ...rawCharge, cardId: actual.key.slice(0, actual.key.indexOf('|')), merchant: actual.key.slice(actual.key.indexOf('|') + 1) } : null;
            if (oldCharge && !candidates.some(({ key, row }) => source.rules.some(other => other.id !== rule.id && ruleOwnsKeyOnDay(other, key, row.usedOn))))
                append(previous.key, previous.mode ?? 'exact', lower, end, previous.frequency, previous.pauses, oldCharge);
        }
    }
    return { fixedCosts, usageForecasts, views };
}
// The vault owns deeply immutable record snapshots. Mutable editor/test sources
// are always recomputed. Weak keys release projections when their snapshot dies.
const calculationCache = new WeakMap();
export function prepareFixedCostCalculation(source, today) {
    const immutable = Object.isFrozen(source.records);
    // Only calculation inputs, not unrelated asset settings or Payroll credentials.
    const inputs = { rules: source.rules, migrations: source.fixedCostMigrations, recurring: source.assets.recurring, fixedCosts: source.assets.fixedCosts,
        nisaCardRule: source.assets.nisaCardRule, nisaCardRuleHistory: source.assets.nisaCardRuleHistory, cardNoUseMonths: source.assets.cardNoUseMonths };
    const signature = immutable ? JSON.stringify([today, inputs]) : '';
    const cached = immutable ? calculationCache.get(source.records) : undefined;
    let result = cached?.signature === signature ? cached.result : undefined;
    if (!result) {
        // Isolate cached rule and contract references from any mutable settings draft.
        const copied = immutable ? structuredClone(inputs) : inputs;
        const calculationSource = { ...source, rules: copied.rules, fixedCostMigrations: copied.migrations,
            assets: { ...source.assets, recurring: copied.recurring, fixedCosts: copied.fixedCosts, nisaCardRule: copied.nisaCardRule, nisaCardRuleHistory: copied.nisaCardRuleHistory, cardNoUseMonths: copied.cardNoUseMonths } };
        result = measureFinanceSync('ui.fixed-cost.calculate', () => calculateFixedCosts(calculationSource, today));
        if (immutable) {
            const freeze = (value) => { if (value && typeof value === 'object' && !Object.isFrozen(value)) {
                for (const child of Object.values(value))
                    freeze(child);
                Object.freeze(value);
            } };
            freeze(result);
            calculationCache.set(source.records, { signature, result });
        }
    }
    // Unrelated asset settings (e.g. snapshots, routes) must always be current.
    return { assets: withUsageForecast({ ...source.assets, snapshots: source.assets.snapshots ?? [], fixedCosts: result.fixedCosts }, result.usageForecasts), views: result.views };
}
/** Unknown amounts affect only the configured debit routes of the contract. */
export function unknownFixedCostScopes(source, views) {
    const allRoutedCards = Object.keys({ ...source.assets.cardDebitAccounts, ...source.assets.cardDebitAccountHistory });
    return views.filter(x => x.status === 'active' && (x.usage ? x.usage.average === null || x.usage.average > 0 && !x.usage.cards.some(c => c.amount > 0) || x.usage.months.some(m => m.amount === null) : !x.charge))
        .map(x => ({ title: x.rule.displayName || x.rule.pattern, cards: new Set(x.rule.cardId === null ? allRoutedCards : [x.rule.cardId]) }));
}
export function fixedCostCalculationAssets(source, today) { return prepareFixedCostCalculation(source, today).assets; }
export function legacyRuleFixedCost(item) {
    return { frequency: item.frequency, state: item.endOn !== null && item.endOn < item.startOn ? 'ended' : 'active', startOn: item.startOn, endOn: item.endOn, pauses: item.pauses, legacyId: item.id };
}
/** Reuse an existing matching single-condition rule regardless of its optional card scope. */
export function prepareCardFixedRule(source, today, target = {}) {
    const { candidate, legacy } = target, key = candidate?.key ?? legacy?.merchantKey ?? undefined;
    const cardId = candidate?.cardId ?? legacy?.cardId ?? null, pattern = key?.slice(key.indexOf('|') + 1) ?? '';
    const ordered = sortedRules(source.rules);
    const registered = key ? ordered.find(r => r.fixedCost && fixedRuleMatchesKey(r, key)) ?? ordered.find(r => r.enabled && fixedRuleMatchesKey(r, key)) : undefined;
    const existing = registered ?? (key ? matchingRule(pattern, cardId, source.rules) : undefined);
    // For an existing multi-merchant classification, retain its category and display alias.
    const inherit = !!candidate && existing && !existing.patterns?.length;
    const rule = registered ?? { id: 'preview-rule', pattern: inherit ? existing.pattern : pattern, mode: inherit ? existing.mode : 'exact', displayName: existing?.displayName ?? candidate?.merchant ?? legacy?.name ?? '', cardId: legacy ? cardId : existing?.cardId ?? null, enabled: true, priority: existing?.priority ?? 100, categoryId: existing?.categoryId ?? null };
    const fixed = registered?.fixedCost ?? (legacy && migratableCardCost(legacy) ? legacyRuleFixedCost(legacy) : { frequency: candidate?.frequency ?? 'monthly', state: 'active', startOn: today });
    if (!legacy && !registered?.fixedCost && key) {
        const charge = ruleFixedCharge(source, { ...rule, fixedCost: fixed }, today);
        if (charge)
            fixed.startOn = charge.usedOn;
    }
    return { rule, fixed, key: fixedRuleEligible(rule) ? fixedRuleKey(rule) : key, isNew: !registered };
}
/** A route change uses the prior actual only until the new card has its own observation. */
export function editRuleFixedDraft(rule, draft, oldKey, state, frequency, today, source, oldMode = 'exact') {
    const key = fixedRuleKey(rule);
    // Shortening a dated exact name into a matching prefix is a predicate correction, not a new contract.
    const broadened = !!oldKey && fixedRouteMatchesKey(key, rule.mode, oldKey) && (oldMode === 'exact' || oldMode === rule.mode || oldMode === 'prefix' && rule.mode === 'contains');
    const changed = !!oldKey && (oldKey !== key || oldMode !== rule.mode) && !broadened && oldKey.indexOf('|') > 0 && !!oldKey.slice(oldKey.indexOf('|') + 1);
    const previous = [...(draft?.previous ?? [])];
    // Same-day intermediate routes have no effective usage period.
    if (changed && (!previous.length || draft?.startOn !== today)) {
        // Retain the actual known interval, including its original frequency and pauses.
        const lastBeforeChange = new Date(Date.parse(today + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
        const oldEnd = draft?.endOn && draft.endOn < lastBeforeChange ? draft.endOn : lastBeforeChange;
        if (draft && draft.startOn <= oldEnd && !(draft.state === 'ended' && !draft.endOn) && !(draft.state === 'paused' && !draft.pauses?.some(p => p.endOn === null))) {
            const pauses = (draft.pauses ?? []).filter(p => p.startOn <= oldEnd).map(p => ({ ...p, endOn: p.endOn === null || p.endOn > oldEnd ? oldEnd : p.endOn }));
            const through = new Date(Date.parse(oldEnd + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);
            previous.push({ key: oldKey, through, ...(oldMode !== 'exact' ? { mode: oldMode } : {}), startOn: draft.startOn, frequency: draft.frequency, pauses });
        }
        else
            previous.push({ key: oldKey, through: today, ...(oldMode !== 'exact' ? { mode: oldMode } : {}) });
    }
    const oldState = draft ? ruleFixedState(draft, today) : 'active';
    const stateChanged = !!draft && state !== (oldState === 'scheduled' ? 'active' : oldState);
    const result = { ...draft, frequency, state: stateChanged ? state : draft?.state ?? state, startOn: changed ? today : draft?.startOn ?? today, ...(previous.length ? { previous } : { previous: undefined }) };
    const shift = (day, n) => new Date(Date.parse(day + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
    if (changed) {
        result.pauses = (result.pauses ?? []).flatMap(p => p.endOn !== null && p.endOn < today ? [] : [{ ...p, startOn: p.startOn < today ? today : p.startOn }]);
        if (result.endOn && result.endOn < today && state !== 'ended')
            result.endOn = null;
    }
    if (stateChanged || !draft && state !== 'active') {
        const pauses = (result.pauses ?? []).map(p => ({ ...p }));
        if (state === 'ended') {
            result.endOn = today;
            result.pauses = pauses.filter(p => p.startOn <= today).map(p => ({ ...p, endOn: p.endOn === null || p.endOn > today ? today : p.endOn }));
        }
        else if (state === 'paused') {
            const start = shift(today, 1) > result.startOn ? shift(today, 1) : result.startOn;
            const overlapping = pauses.find(p => p.endOn === null || p.endOn >= start);
            const openStart = overlapping && overlapping.startOn < start ? overlapping.startOn : start;
            result.pauses = [...pauses.filter(p => p.endOn !== null && p.endOn < openStart), { startOn: openStart, endOn: null }];
            result.endOn = null;
        }
        else {
            if (draft && (draft.state === 'ended' && !draft.endOn || draft.state === 'paused' && !draft.pauses?.some(p => p.endOn === null))) {
                // No known stop date: resume prospectively without manufacturing one.
                result.startOn = today;
                result.pauses = [];
            }
            else {
                result.pauses = pauses.flatMap(p => p.endOn !== null && p.endOn < today ? [p] : p.startOn >= today ? [] : [{ ...p, endOn: shift(today, -1) }]);
                if (result.endOn && result.endOn < today) {
                    const after = shift(result.endOn, 1), start = after < result.startOn ? result.startOn : after;
                    if (start < today)
                        result.pauses.push({ startOn: start, endOn: shift(today, -1) });
                }
            }
            result.endOn = null;
        }
    }
    if (!draft && !changed && source && fixedRuleEligible(rule)) {
        const evidence = ruleFixedCharge(source, { ...rule, fixedCost: result }, today);
        if (evidence)
            result.startOn = evidence.usedOn;
    }
    return result;
}

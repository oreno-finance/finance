import { matchingSortedRule, sortedRules, normalizeMerchant } from '../cloud/merchant-rules.js';
const historyDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value + 'T00:00:00Z')) && new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) === value ? value : '';
export function merchantHistoryYears(statements) {
    const years = new Set();
    for (const statement of statements)
        for (const row of statement.rows) {
            const date = historyDate(row.usedOn);
            if (date)
                years.add(date.slice(0, 4));
        }
    return [...years].sort().reverse();
}
/** Raw issuer names, grouped across cards after filtering each card scope and usage date. */
export function recentMerchants(statements, options = {}) {
    const names = new Map();
    const covered = new Map(), coveredNames = new Set();
    // Disabled rules are also registered; they can be edited in the existing list.
    const rules = sortedRules((options.rules ?? []).map(rule => rule.enabled ? rule : { ...rule, enabled: true }));
    for (const statement of statements) {
        if (options.cardId && statement.cardId !== options.cardId)
            continue;
        for (const row of statement.rows) {
            const merchant = row.merchant.trim(), key = normalizeMerchant(merchant);
            if (!key || (options.merchant && key !== options.merchant))
                continue;
            const scope = `${statement.cardId ?? 'unknown'}\u0000${key}`;
            if (!covered.has(scope)) {
                const matched = matchingSortedRule(merchant, statement.cardId, rules);
                covered.set(scope, !!matched);
            }
            if (covered.get(scope)) {
                coveredNames.add(key);
                continue;
            }
            const date = historyDate(row.usedOn);
            if ((options.year && date.slice(0, 4) !== options.year) || (options.month && date.slice(5, 7) !== options.month))
                continue;
            const amount = Number.isSafeInteger(row.amount) ? row.amount : null;
            const previous = names.get(key);
            if (previous) {
                previous.count++;
                if (date > previous.lastDate) {
                    previous.merchant = merchant;
                    previous.lastDate = date;
                    previous.cardId = statement.cardId ?? 'unknown';
                    previous.amount = amount;
                }
                else if (date === previous.lastDate && amount !== previous.amount)
                    previous.amount = null;
            }
            else
                names.set(key, { merchant, cardId: statement.cardId ?? 'unknown', lastDate: date, count: 1, amount, partiallyRegistered: false });
        }
    }
    for (const [key, item] of names)
        item.partiallyRegistered = coveredNames.has(key);
    return [...names.values()].sort((a, b) => b.lastDate.localeCompare(a.lastDate) || b.count - a.count || a.merchant.localeCompare(b.merchant, 'ja'));
}

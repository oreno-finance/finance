import { getCard } from '../models/types.js';
import { reconcileNisaMovements } from '../cloud/nisa-movements.js';
import { matchingNisaRows } from '../cloud/asset-projection.js';
import { prepareFixedCostCalculation } from '../fixed-costs/rule-fixed-costs.js';
import { recurringForCalculation } from '../fixed-costs/payment-history.js';
/** Read-only account-level cashflow. Bank balances are projections from a manually
 * observed snapshot, never a bank API balance. No assets or statements are mutated. */
import { overdueAccountImpact, isOverdueOneTime, oneTimeAccountDelta, cardDebitAccountOnDay, payrollDepositAccountOnDay, ASSET_ACCOUNTS, recurringOneTimeMatch } from '../cloud/assets.js';
import { recurringInMonth } from '../cloud/recurring-schedule.js';
import { cardFixedForecast, estimatedMizuhoFunding, unresolvedCardAffectsAccount } from '../cloud/card-fixed-estimates.js';
import { mizuhoTransferForBill } from '../cloud/mizuho-transfer.js';
import { payrollRole, payrollRoleLabel, payrollCoversRecurringSalary, recurringSalaryRole, reconcileManualSalary, manualMainSalaryInMonth } from '../cloud/payroll-income.js';
import { expectedMainSalaries } from '../cloud/salary-projection.js';
import { changePeriod, monthlyReport } from '../summary/monthly-summary.js';
const period = (day) => day.slice(0, 7);
const isDay = (value) => /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(value) &&
    !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
export function shiftedDay(day, days) {
    if (!isDay(day) || !Number.isSafeInteger(days))
        throw new Error('予測日が不正です。');
    const date = new Date(`${day}T12:00:00Z`);
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
}
function observedDay(snapshot) {
    const date = new Date(snapshot.observedAt);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
function addMonths(from, to) {
    const result = [];
    let current = period(from);
    while (current <= period(to) && result.length < 7) {
        result.push(current);
        current = changePeriod(current, 1);
    }
    return result;
}
function safeAmount(previous, change) {
    const value = previous + change;
    if (!Number.isSafeInteger(value))
        throw new Error('口座の予測金額が大きすぎます。');
    return value;
}
/** Every explicit account movement is evaluated per-account; internal transfers
 * generate equal-and-opposite events and are never household spending. */
export function forecastAccounts(source, today, horizonDays = 45, reportForMonth = (period) => monthlyReport(period, { ...source, currentDay: today, currentPeriod: today.slice(0, 7) }), nisaRows, fixedWork) {
    if (!isDay(today) || !Number.isSafeInteger(horizonDays) || horizonDays < 1 || horizonDays > 90)
        throw Error('予測期間が不正です。');
    const until = shiftedDay(today, horizonDays);
    const cutoff = shiftedDay(today, -90);
    const snapshots = source.assets.snapshots ?? [];
    const bankIds = ['rakuten-bank', 'mizuho-bank', 'cash-savings'];
    const observed = new Map();
    for (const accountId of bankIds) {
        const found = snapshots.filter(s => s.accountId === accountId && observedDay(s) <= today)
            .sort((a, b) => b.observedAt.localeCompare(a.observedAt));
        observed.set(accountId, found[0] ?? null);
    }
    const events = [];
    const push = (event) => {
        if (!bankIds.includes(event.accountId) || event.date <= cutoff || event.date > until || !isDay(event.date) || !Number.isSafeInteger(event.amount))
            return;
        events.push(event);
    };
    const addMovement = (id, date, title, amount, kind, from, to, movementStatus = 'planned') => {
        const name = (id) => ASSET_ACCOUNTS.find(account => account.id === id)?.name ?? '口座';
        const route = from && to ? `${name(from)} → ${name(to)}` : undefined;
        const transferId = route ? id : undefined;
        if (from && from !== 'nisa')
            push({ id: `${id}:from`, date, title, amount: -amount, kind, accountId: from, movementStatus, route, transferId });
        if (to && to !== 'nisa')
            push({ id: `${id}:to`, date, title, amount, kind, accountId: to, movementStatus, route, transferId });
    };
    const missingCardIds = new Set();
    const cardLines = [];
    const ambiguousRecurring = [];
    const overlapMonths = [];
    const recordStatements = new Map(source.records.map(r => [r.id, r.statement]));
    const invalidRecords = new Map();
    const duplicateRecurring = [];
    const recurring = recurringForCalculation(source.assets);
    const nisaPlan = reconcileNisaMovements(source.assets, nisaRows ?? matchingNisaRows(source.assets, source.records), today, recurring);
    for (const month of addMonths(cutoff, until)) {
        const report = reportForMonth(month);
        if (report.recurringCardOverlap > 0)
            overlapMonths.push(month);
        for (const issue of report.issues) {
            const stmt = recordStatements.get(issue.id);
            invalidRecords.set(issue.id, { date: stmt?.paymentDate && isDay(stmt.paymentDate) ? stmt.paymentDate : null, cardId: stmt?.cardId ?? null, title: issue.title });
        }
        for (const line of report.recurringLines)
            if (line.cardOverlap)
                duplicateRecurring.push({ date: line.date, accountId: line.fromAccountId, title: line.name });
        for (const card of report.cardLines) {
            if (!card.paymentDate)
                continue;
            cardLines.push({ ...card, paymentDate: card.paymentDate });
            const accountId = cardDebitAccountOnDay(source.assets, card.cardId, card.paymentDate);
            if (!accountId || accountId === 'nisa')
                missingCardIds.add(card.cardId);
            else
                push({ id: `card:${card.id}`, date: card.paymentDate, title: card.name, amount: -card.amount, kind: 'card',
                    accountId, recordId: card.id, cardId: card.cardId, confirmation: card.confirmation });
            const funding = mizuhoTransferForBill(card, {
                mizuhoTransferPlan: source.assets.mizuhoTransferPlan,
                cardDebitAccounts: source.assets.cardDebitAccounts,
                cardDebitAccountHistory: source.assets.cardDebitAccountHistory,
                recurring: source.assets.recurring,
                oneTime: source.assets.oneTime,
            });
            if (funding)
                addMovement(`fund:${card.id}`, funding.date, 'みずほ銀行へ送金（見込み）', funding.amount, 'transfer', 'rakuten-bank', 'mizuho-bank', 'estimated');
        }
        for (const occurrence of recurringInMonth(month, recurring)) {
            const entry = occurrence.entry;
            if (nisaPlan.excludesRecurring(entry.id, occurrence.date))
                continue;
            const match = recurringOneTimeMatch(entry, occurrence.date, source.assets.oneTime, undefined, recurring);
            if (match === 'unique')
                continue;
            if (match === 'ambiguous')
                ambiguousRecurring.push({ date: occurrence.date, from: entry.fromAccountId, to: entry.toAccountId });
            if (source.payroll.ready && payrollCoversRecurringSalary(entry, occurrence.date, source.payroll.entries, paidOn => payrollDepositAccountOnDay(source.assets, paidOn)))
                continue;
            addMovement(`recurring:${occurrence.id}`, occurrence.date, entry.name, entry.amount, 'recurring', entry.fromAccountId, entry.toAccountId);
        }
    }
    // A confirmed bill in the following month may require funding before the
    // current horizon ends. Do not include its card debit or unrelated warnings.
    if (source.assets.mizuhoTransferPlan?.enabled) {
        const nextReport = reportForMonth(changePeriod(period(until), 1));
        for (const card of nextReport.cardLines) {
            const funding = mizuhoTransferForBill(card, source.assets);
            if (funding && funding.date <= until)
                addMovement(`fund:${card.id}`, funding.date, 'みずほ銀行へ送金（見込み）', funding.amount, 'transfer', 'rakuten-bank', 'mizuho-bank', 'estimated');
        }
    }
    const fixed = fixedWork ?? prepareFixedCostCalculation(source, today);
    const fixedAssets = fixed.assets;
    const { bills: estimates, unknownTimingFrom } = cardFixedForecast(fixedAssets, source.records, today, until);
    for (const item of estimates) {
        const assigned = cardDebitAccountOnDay(source.assets, item.cardId, item.paymentDate);
        if (!assigned || assigned === 'nisa') {
            missingCardIds.add(item.cardId);
            continue;
        }
        push({ id: item.id, date: item.paymentDate, accountId: assigned, amount: -item.amount,
            title: item.name, kind: 'card-estimate', cardId: item.cardId, confirmation: 'unknown', estimated: true });
    }
    for (const funding of estimatedMizuhoFunding(fixedAssets, source.records, today, until)) {
        for (const [accountId, sign] of [['rakuten-bank', -1], ['mizuho-bank', 1]])
            push({ id: `${funding.id}:${accountId}`, date: funding.date, title: 'みずほ銀行へ送金（見込み）', amount: sign * funding.amount,
                kind: 'transfer', accountId, estimated: true, movementStatus: 'estimated', transferId: funding.id, route: '楽天銀行 → みずほ銀行' });
    }
    const salaryPlan = reconcileManualSalary(source.assets.oneTime, source.payroll.ready ? source.payroll.entries : [], day => payrollDepositAccountOnDay(source.assets, day));
    for (const entry of source.assets.oneTime ?? [])
        if (!nisaPlan.excludesOneTime(entry.id) && !salaryPlan.excludes(entry.id))
            addMovement(`once:${entry.id}`, entry.date, entry.name, entry.amount, 'one-time', entry.fromAccountId, entry.toAccountId, entry.status);
    if (source.payroll.ready) {
        for (const entry of source.payroll.entries) {
            const payrollAccount = payrollDepositAccountOnDay(source.assets, entry.paidOn);
            if (!payrollAccount || payrollAccount === 'nisa')
                continue;
            push({ id: `salary:${entry.id}`, date: entry.paidOn, accountId: payrollAccount,
                title: `${payrollRoleLabel(payrollRole(entry))} · ${entry.kind === 'bonus' ? '賞与' : entry.kind === 'adjustment' ? '調整' : '給与'}`, amount: entry.netPay, kind: 'salary' });
        }
        for (const estimate of expectedMainSalaries(source.payroll.entries, today, until)) {
            const payrollAccount = payrollDepositAccountOnDay(source.assets, estimate.date);
            if (!payrollAccount || payrollAccount === 'nisa')
                continue;
            const scheduled = manualMainSalaryInMonth(source.assets.oneTime, estimate.date, payrollAccount) || source.assets.recurring.some(r => r.toAccountId === payrollAccount && recurringSalaryRole(r) === 'main' &&
                recurringInMonth(period(estimate.date), [r]).length > 0);
            if (!scheduled)
                push({ id: `estimated-salary:${estimate.date}`, date: estimate.date, accountId: payrollAccount,
                    title: '本業給与（見込み）', amount: estimate.amount, kind: 'salary-estimate' });
        }
    }
    events.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
    const payrollStale = source.payroll.stale === true || !!source.payroll.syncedAt && Date.parse(`${today}T12:00:00Z`) - source.payroll.syncedAt > 14 * 86400000;
    const unknownFixedViews = fixed.views.filter(x => x.status === 'active' && (x.usage ? x.usage.average === null || x.usage.average > 0 && !x.usage.cards.some(c => c.amount > 0) || x.usage.months.some(m => m.amount === null) : !x.charge));
    // An unresolved contract can affect only its configured debit routes, not
    // unrelated savings. Use dated routes throughout the prediction window.
    const routeAffects = (at, history, from, to, account) => at(from) === account || at(to) === account || !!history?.some(route => route.effectiveOn > from && route.effectiveOn <= to && route.accountId === account);
    const allRoutedCards = Object.keys({ ...source.assets.cardDebitAccounts, ...source.assets.cardDebitAccountHistory });
    const unknownAmountScopes = unknownFixedViews.map(x => ({ title: x.rule.displayName || x.rule.pattern, cards: new Set(x.rule.cardId === null ? allRoutedCards : [x.rule.cardId]) }));
    const pendingEntries = (source.assets.oneTime ?? []).filter(e => !nisaPlan.excludesOneTime(e.id) && !salaryPlan.excludes(e.id));
    // A dated debit uses only its own account and the interval up to its payment.
    // Undated obligations remain uncertain because they cannot be placed after it.
    const balanceIssues = (accountId, start, end, forDebit) => {
        if (!start)
            return [{ reason: 'no-snapshot' }];
        if (start < cutoff)
            return [{ reason: 'stale-snapshot' }];
        const issues = [];
        const add = (reason, detail = {}) => { if (!issues.some(x => x.reason === reason && x.recordId === detail.recordId && x.title === detail.title && x.date === detail.date && x.detail === detail.detail))
            issues.push({ reason, ...detail }); };
        const inRange = (date) => date > start && date <= end;
        for (const card of cardLines)
            if (inRange(card.paymentDate) && !cardDebitAccountOnDay(source.assets, card.cardId, card.paymentDate) && accountId !== 'cash-savings')
                add('missing-card-account', { recordId: card.id, title: card.name, date: card.paymentDate });
        const overdue = overdueAccountImpact(pendingEntries, accountId, start, end, today);
        if (overdue.count) {
            if (forDebit) {
                for (const entry of pendingEntries)
                    if (inRange(entry.date) && isOverdueOneTime(entry, today) && oneTimeAccountDelta(entry, accountId))
                        add('overdue-movement', { title: entry.name, date: entry.date });
            }
            if (!forDebit)
                add('overdue-movement');
        }
        if (duplicateRecurring.some(e => inRange(e.date) && e.accountId === accountId) || salaryPlan.ambiguous.some(e => e.toAccountId === accountId && inRange(e.date)) || nisaPlan.ambiguousFor(accountId, start, end).length || ambiguousRecurring.some(e => inRange(e.date) && (e.from === accountId || e.to === accountId)) || (!forDebit && overlapMonths.some(month => month >= period(start) && month <= period(end))))
            add('possible-duplicate');
        for (const [recordId, item] of invalidRecords) {
            if (item.date && !inRange(item.date))
                continue;
            const affects = item.cardId ? (item.date ? cardDebitAccountOnDay(source.assets, item.cardId, item.date) === accountId || !cardDebitAccountOnDay(source.assets, item.cardId, item.date) && accountId !== 'cash-savings' : routeAffects(day => cardDebitAccountOnDay(source.assets, item.cardId, day), source.assets.cardDebitAccountHistory?.[item.cardId], start, end, accountId) || accountId !== 'cash-savings' && !cardDebitAccountOnDay(source.assets, item.cardId, start)) : accountId !== 'cash-savings';
            if (affects)
                add('invalid-statement', { recordId, title: item.title, ...(item.date ? { date: item.date } : {}) });
        }
        for (const event of events) {
            if (event.accountId !== accountId || !inRange(event.date))
                continue;
            if (event.kind === 'card' && event.confirmation !== 'confirmed')
                add('unverified-debit', { recordId: event.recordId, title: event.title, date: event.date });
            if (event.kind === 'card-estimate')
                add('estimated-card-debit', { title: event.title, date: event.date });
            else if (event.estimated === true || forDebit && event.movementStatus === 'estimated')
                add('estimated-transfer', { title: event.title, date: event.date });
            if (forDebit && event.kind === 'salary-estimate')
                add('estimated-salary', { title: event.title, date: event.date });
        }
        for (const [cardId, first] of unknownTimingFrom)
            if (first <= end && unresolvedCardAffectsAccount(source.assets, new Set([cardId]), first, end, accountId))
                add('unknown-fixed-date', { title: source.assets.cardPreferences?.[cardId]?.name ?? getCard(cardId)?.name ?? 'カード' });
        for (const scope of unknownAmountScopes)
            if (unresolvedCardAffectsAccount(source.assets, scope.cards, today, end, accountId))
                add('unknown-fixed-amount', { title: scope.title });
        if (accountId === 'rakuten-bank' && estimates.some(e => { const funding = mizuhoTransferForBill(e, source.assets); return !!funding && funding.date < today && e.paymentDate <= end; }))
            add('estimated-card-debit');
        const payrollUnrouted = !source.assets.payrollDepositAccount && !source.assets.payrollDepositAccountHistory?.length;
        if ((!source.payroll.ready || payrollStale) && (payrollUnrouted || routeAffects(day => payrollDepositAccountOnDay(source.assets, day), source.assets.payrollDepositAccountHistory, start, end, accountId)))
            add('payroll-unavailable', { detail: !source.payroll.ready ? 'Payrollの給与データが未取得です。' : source.payroll.stale ? 'Payrollの最新取得に失敗し、前回取得分を使用しています。' : 'Payrollの最終取得から14日以上経過しています。' });
        if (source.payroll.entries.some(e => inRange(e.paidOn) && !payrollDepositAccountOnDay(source.assets, e.paidOn)))
            add('payroll-unavailable', { detail: '給与の振込先口座が設定されていません。' });
        if (forDebit && events.some(e => e.accountId === accountId && e.date === start))
            add(start === end ? 'same-day-snapshot' : 'same-day-events');
        return issues;
    };
    const forecasts = bankIds.map(accountId => {
        const snapshot = observed.get(accountId) ?? null;
        const name = ASSET_ACCOUNTS.find(a => a.id === accountId).name;
        const start = snapshot ? observedDay(snapshot) : null;
        const overdue = start ? overdueAccountImpact(pendingEntries, accountId, start, until, today) : null;
        const reasons = balanceIssues(accountId, start, until, false).map(x => x.reason);
        const priority = ['no-snapshot', 'stale-snapshot', 'missing-card-account', 'overdue-movement', 'possible-duplicate', 'invalid-statement', 'unverified-debit', 'estimated-card-debit', 'estimated-transfer', 'unknown-fixed-date', 'unknown-fixed-amount', 'payroll-unavailable'];
        const first = priority.find(reason => reasons.includes(reason));
        const reason = first === 'unknown-fixed-date' || first === 'unknown-fixed-amount' || first === 'estimated-transfer' ? 'estimated-card-debit' : (first ?? null);
        const sameDayEvents = !!start && events.some(e => e.accountId === accountId && e.date === start);
        if (!snapshot || !start || start < cutoff)
            return { accountId, name, observed: snapshot, projected: null, projectedAt: until, sameDayEvents,
                reliable: false, days: [], reason };
        const days = [];
        let balance = snapshot.balance;
        for (const event of events) {
            if (event.accountId !== accountId || event.date <= start)
                continue;
            const overdueEvent = event.kind === 'one-time' && event.movementStatus === 'planned' && event.date < today;
            if (!overdueEvent)
                balance = safeAmount(balance, event.amount);
            const last = days[days.length - 1];
            if (last?.date === event.date) {
                last.balance = balance;
                last.events.push(event);
            }
            else
                days.push({ date: event.date, balance, events: [event] });
        }
        if (overdue) {
            safeAmount(balance, overdue.delta);
            safeAmount(balance, overdue.debit);
        }
        return { accountId, name, observed: snapshot, projected: balance, projectedAt: until,
            reliable: reason === null, days, reason, sameDayEvents, ...(overdue?.count ? { overdue } : {}) };
    });
    const predictedCards = estimates.map(e => ({ id: e.id, cardId: e.cardId, name: e.name,
        billingMonth: null, paymentDate: e.paymentDate, amount: e.amount, confirmation: 'unknown' }));
    const debits = [...cardLines, ...predictedCards].filter(card => card.paymentDate >= today && card.paymentDate <= until)
        .map(card => {
        const assigned = cardDebitAccountOnDay(source.assets, card.cardId, card.paymentDate);
        const accountId = assigned && assigned !== 'nisa' ? assigned : null;
        const forecast = forecasts.find(a => a.accountId === accountId);
        const day = forecast?.days.find(d => d.date === card.paymentDate);
        const issues = accountId ? balanceIssues(accountId, forecast?.observed ? observedDay(forecast.observed) : null, card.paymentDate, true) : [{ reason: 'missing-card-account', recordId: card.id, title: card.name, date: card.paymentDate }];
        if (accountId && !day && forecast?.observed && observedDay(forecast.observed) === card.paymentDate && !issues.some(x => x.reason === 'same-day-snapshot'))
            issues.push({ reason: 'same-day-snapshot' });
        return { id: card.id, cardId: card.cardId, name: card.name, date: card.paymentDate, amount: card.amount,
            confirmation: card.confirmation, accountId, estimated: card.id.startsWith('estimate:'), afterBalance: day?.balance ?? null,
            balanceReliable: !!day && !issues.length, balanceIssues: issues };
    })
        .sort((a, b) => a.date.localeCompare(b.date) || a.cardId.localeCompare(b.cardId) || a.id.localeCompare(b.id));
    const upcomingMovements = events.filter(event => event.date >= today && event.kind !== 'card' && event.kind !== 'card-estimate');
    return { accounts: forecasts, debits, upcomingMovements, missingCardIds: [...missingCardIds], overlap: overlapMonths.length > 0 };
}

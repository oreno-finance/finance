import { payrollRole } from './payroll-income.js';
import { payrollDepositAccountOnDay } from './assets.js';
/** The producer's verified taxable amount can represent basic salary + fixed overtime.
 * Using last month's deductions and excluding non-taxable benefits is an estimate,
 * not a verified future deposit. Never fall back to unqualified total net pay. */
export function estimateRegularNet(previous) {
    if (payrollRole(previous) !== 'main' || previous.kind !== 'salary' ||
        !Number.isSafeInteger(previous.netPay) || previous.netPay < 0 ||
        (previous.grossPay !== null && (!Number.isSafeInteger(previous.grossPay) || previous.grossPay < 0)) ||
        (previous.taxablePay !== null && (!Number.isSafeInteger(previous.taxablePay) || previous.taxablePay < 0)))
        return null;
    if (previous.grossPay === null || previous.taxablePay === null)
        return previous.netPay;
    if (previous.taxablePay > previous.grossPay)
        return null;
    const nonTaxable = previous.grossPay - previous.taxablePay;
    if (nonTaxable > previous.netPay)
        return null;
    return previous.netPay - nonTaxable;
}
/** A missing month may use one unambiguous recent regular salary. */
export function regularSalarySample(entries, period, through) {
    const index = (v) => Number(v.slice(0, 4)) * 12 + Number(v.slice(5, 7));
    const recent = entries.filter(e => payrollRole(e) === 'main' && e.kind === 'salary' && /^\d{4}-\d{2}-\d{2}$/.test(e.paidOn) && Number.isFinite(Date.parse(e.paidOn + 'T00:00:00Z')) && new Date(e.paidOn + 'T00:00:00Z').toISOString().slice(0, 10) === e.paidOn && e.paidOn.slice(0, 7) < period && index(period) - index(e.paidOn) <= 2 && (!through || e.paidOn <= through)).sort((a, b) => b.paidOn.localeCompare(a.paidOn));
    const latest = recent[0];
    return latest && recent.filter(e => e.paidOn.slice(0, 7) === latest.paidOn.slice(0, 7)).length === 1 && estimateRegularNet(latest) !== null ? latest : null;
}
/** The balance baseline is end-of-day. A cache must cover every year in
 * the actual movement interval, not just the current month. Future estimates
 * remain estimates and do not require a future year's actual payroll data. */
export function missingCachedPayrollForAccount(years, assets, start, end, accountId) {
    if (!years || end <= start || accountId === 'nisa')
        return false;
    const first = new Date(Date.parse(`${start}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
    const history = assets.payrollDepositAccountHistory;
    for (let year = Number(first.slice(0, 4)); year <= Number(end.slice(0, 4)); year++) {
        if (years.includes(String(year)))
            continue;
        const from = first > `${year}-01-01` ? first : `${year}-01-01`, to = end < `${year}-12-31` ? end : `${year}-12-31`;
        const route = (day) => payrollDepositAccountOnDay(assets, day);
        if (!assets.payrollDepositAccount && !history?.length || route(from) === accountId || route(to) === accountId || history?.some(h => h.effectiveOn > from && h.effectiveOn <= to && h.accountId === accountId))
            return true;
    }
    return false;
}
/** Only actionable payroll data gaps within the account's unconfirmed interval. */
export function preparePayrollBalanceWarnings(source, today, estimates) {
    const { assets, payroll } = source, history = assets.payrollDepositAccountHistory;
    const route = (day) => payrollDepositAccountOnDay(assets, day);
    const stale = payroll.stale === true || !!payroll.syncedAt && Date.parse(`${today}T12:00:00Z`) - payroll.syncedAt > 14 * 86400000;
    const period = today.slice(0, 7);
    const usable = payroll.ready && (!!regularSalarySample(payroll.entries, period, today) || payroll.entries.some(e => payrollRole(e) === 'main' && e.kind === 'salary' && e.paidOn.slice(0, 7) === period));
    return (start, end, accountId) => {
        if (end <= start)
            return [];
        const affects = !assets.payrollDepositAccount && !history?.length || route(start) === accountId || route(end) === accountId || !!history?.some(h => h.effectiveOn > start && h.effectiveOn <= end && h.accountId === accountId);
        const warnings = [];
        if (missingCachedPayrollForAccount(payroll.years, assets, start, end < today ? end : today, accountId))
            warnings.push('給与データに未取得の年度があります。');
        if (!payroll.loading && (!payroll.ready || end >= today && stale && !usable) && affects)
            warnings.push(!payroll.ready ? 'Payrollの給与データが未取得です。' : '最新の給与データを取得できず、見込み額も算出できません。');
        const unrouted = (date) => date > start && date <= end && !route(date);
        if (payroll.ready && (payroll.entries.some(e => unrouted(e.paidOn)) || estimates.some(e => unrouted(e.date))))
            warnings.push('給与の振込先口座が設定されていません。');
        return warnings;
    };
}

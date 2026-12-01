import { monthlyReport, isNisaCardRow } from './monthly-summary.js';
import { pointRate } from './point-benefits.js';
import { CARDS, getCard, isZeroUsage } from '../models/types.js';
import { displayMerchant, matchingRule, fixedRuleMatchesKey, fixedRouteMatchesKey } from '../cloud/merchant-rules.js';
import { ASSET_ACCOUNTS, payrollDepositAccountOnDay, cardRecurringKey, recurringOneTimeMatch } from '../cloud/assets.js';
import { fixedCostsForCalculation, recurringForCalculation } from '../fixed-costs/payment-history.js';
import { pausedOnDay, fixedCostState } from '../fixed-costs/contracts.js';
import { migratedCardCostIds } from '../fixed-costs/rule-fixed-costs.js';
import { payrollRoleLabel } from '../cloud/payroll-income.js';
// Plain text for an explicit clipboard action. Never serialize entire records,
// identifiers, original names of files, account balances or date fields.
// Only registered display text, categories and optional notes are exported.
function cell(value) {
    return value.replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]/g, ' ').replace(/\|/g, '｜').replace(/\s+/g, ' ').trim();
}
const accountName = (id) => ASSET_ACCOUNTS.find(a => a.id === id)?.name ?? '口座未設定';
const route = (from, to) => `${accountName(from)} → ${accountName(to)}`;
const transferExcluded = (item) => item.kind === 'transfer' && item.fromAccountId === 'rakuten-bank' && item.toAccountId === 'mizuho-bank';
const salaryKind = (kind) => kind === 'salary' ? '給与' : kind === 'bonus' ? '賞与' : '調整';
/** The same eligible records and reconciled schedules as the visible month.
 * A copy never writes a vault or converts a scheduled movement into actual spending. */
export function monthlyCopyText(period, source) {
    const report = monthlyReport(period, source);
    const sections = new Map();
    const categories = new Map(source.categories.map(c => [c.id, c.name]));
    const annotate = (name, categoryId, fixed = false, note) => {
        const tags = [categoryId ? categories.get(categoryId) : undefined, fixed ? '固定費' : undefined, note?.trim() ? `メモ：${note}` : undefined].filter(Boolean);
        return tags.length ? `${name}（${[...new Set(tags)].join('／')}）` : name;
    };
    const add = (section, name, amount, method, status = '') => {
        const groups = sections.get(section) ?? new Map();
        const heading = cell(status ? `${method}／${status}` : method);
        const rows = groups.get(heading) ?? [];
        rows.push(`${cell(name)} | ${amount}`);
        groups.set(heading, rows);
        sections.set(section, groups);
    };
    const scheduled = recurringForCalculation(source.assets);
    const migrated = migratedCardCostIds(source);
    const contracts = fixedCostsForCalculation(source.assets).filter(c => !migrated.has(c.id));
    const fixedRules = source.rules.filter(r => r.fixedCost);
    // Match only registered merchant routes and their actual active intervals.
    // Absence of a registration is not evidence that a purchase is variable.
    const cardFixed = (cardId, merchant, day) => {
        const key = cardRecurringKey(cardId, merchant);
        const contract = contracts.find(c => c.payment === 'card' && c.cardId === cardId && c.merchantKey === key && fixedCostState(c, day) === 'active');
        const rule = fixedRules.some(r => {
            const f = r.fixedCost;
            if (f.endOn && day > f.endOn)
                return false;
            if (fixedRuleMatchesKey(r, key) && day >= f.startOn && !(f.state === 'ended' && !f.endOn) && !(f.state === 'paused' && !f.pauses?.some(p => p.endOn === null)) && !pausedOnDay(f.pauses ?? [], day))
                return true;
            return (f.previous ?? []).some(p => fixedRouteMatchesKey(p.key, p.mode ?? 'exact', key) && !!p.startOn && !!p.pauses && day >= p.startOn && day < p.through && !pausedOnDay(p.pauses, day));
        });
        return { fixed: !!contract || rule, note: contract?.note, categoryId: contract?.categoryId };
    };
    const cardName = (id) => {
        const standard = getCard(id)?.name ?? 'カード不明', custom = source.assets.cardPreferences?.[id]?.name?.trim();
        return custom && custom !== standard ? `${custom}（${standard}）` : standard;
    };
    const records = new Map(source.records.map(r => [r.id, r.statement]));
    const observed = new Set(), zeroCards = new Set();
    for (const line of report.cardLines) {
        const s = records.get(line.id);
        if (!s)
            continue;
        observed.add(line.cardId);
        if (isZeroUsage(s))
            zeroCards.add(line.cardId);
        for (const row of s.rows) {
            const merchant = displayMerchant(row.merchant, s.cardId, source.rules, row.merchantOverride);
            const investment = isNisaCardRow(row, s, source.assets);
            const fixed = investment ? undefined : cardFixed(line.cardId, row.merchant, row.usedOn);
            const category = matchingRule(row.merchant, s.cardId, source.rules)?.categoryId ?? fixed?.categoryId;
            const note = [row.description, fixed?.note].filter(v => v?.trim()).join('／');
            const date = /^\d{4}-\d{2}-\d{2}$/.test(row.usedOn) && Number.isFinite(Date.parse(`${row.usedOn}T00:00:00Z`)) && new Date(`${row.usedOn}T00:00:00Z`).toISOString().slice(0, 10) === row.usedOn ? row.usedOn : line.paymentDate ?? undefined;
            const rate = pointRate(line.cardId, source.assets.cardPreferences, date);
            const rateText = rate.toFixed(2).replace(/0$/, '');
            const heading = `${cardName(line.cardId)}／基本還元率${rateText}%`;
            add(investment ? '投資（消費支出に含めない）' : '支出', annotate(merchant, category, fixed?.fixed, note), row.amount, heading);
        }
    }
    for (const item of report.recurringLines) {
        if (transferExcluded(item))
            continue;
        const status = item.cardOverlap ? '定期予定・カード明細と重複の可能性' : '定期予定';
        const recurring = scheduled.find(c => c.id === item.entryId && c.kind === item.kind && c.startOn <= item.date && (!c.endOn || item.date <= c.endOn));
        if (item.kind === 'expense') {
            const cash = item.entryId.startsWith('cash:');
            const contract = cash ? contracts.find(c => c.id === item.entryId.slice(5) && c.payment === 'cash' && fixedCostState(c, item.date) === 'active') : recurring;
            add('支出', annotate(item.name, item.categoryId, true, contract?.note), item.amount, cash ? '現金' : accountName(item.fromAccountId), status);
        }
        else if (item.kind === 'income')
            add('収入', annotate(item.name, item.categoryId, false, recurring?.note), item.amount, accountName(item.toAccountId), status);
        else
            add(item.toAccountId === 'nisa' ? '投資（消費支出に含めない）' : '資産移動（消費支出に含めない）', annotate(item.name, item.categoryId, false, recurring?.note), item.amount, route(item.fromAccountId, item.toAccountId), status);
    }
    for (const item of report.oneTimeLines) {
        if (transferExcluded(item))
            continue;
        const status = item.status === 'done' ? '実行済み' : '未実行予定';
        if (item.kind === 'expense') {
            const contract = scheduled.find(c => c.kind === 'expense' && recurringOneTimeMatch(c, item.date, [item], item.status, scheduled) === 'unique' && recurringOneTimeMatch(c, item.date, source.assets.oneTime, item.status, scheduled) === 'unique');
            add('支出', annotate(item.name, item.categoryId ?? contract?.categoryId, !!contract, contract?.note), item.amount, accountName(item.fromAccountId), status);
        }
        else if (item.kind === 'income')
            add('収入', item.name, item.amount, accountName(item.toAccountId), status);
        else if (item.kind === 'withdrawal')
            add('資産移動（消費支出に含めない）', item.name, item.amount, `${accountName(item.fromAccountId)} → 現金（引出）`, status);
        else
            add(item.toAccountId === 'nisa' ? '投資（消費支出に含めない）' : '資産移動（消費支出に含めない）', item.name, item.amount, route(item.fromAccountId, item.toAccountId), status);
    }
    for (const item of report.incomeLines)
        add('収入', `${payrollRoleLabel(item.job)}${salaryKind(item.kind)}`, item.amount, accountName(payrollDepositAccountOnDay(source.assets, item.date)), '実績');
    for (const item of report.incomeEstimates)
        add('収入', `${payrollRoleLabel(item.job)}${salaryKind(item.kind)}`, item.amount, '入金口座未確定', '見込み');
    const output = [`【${period.slice(0, 4)}年${Number(period.slice(5))}月 支出・入出金明細】`, '支払月基準／登録済みデータ', '明細形式：内容 | 金額'];
    for (const section of ['支出', '収入', '投資（消費支出に含めない）', '資産移動（消費支出に含めない）']) {
        const groups = sections.get(section);
        if (!groups?.size)
            continue;
        output.push('', `■ ${section}`);
        for (const [heading, rows] of groups)
            output.push(`【${heading}】`, ...rows);
    }
    if (report.cardNoUseConfirmed)
        for (const card of CARDS) {
            observed.add(card.id);
            zeroCards.add(card.id);
        }
    const issueIds = new Set(report.issues.map(x => x.id));
    const periodIssueIds = new Set(report.issues.filter(x => x.month === period).map(x => x.id));
    const issueCards = new Set(source.records.filter(r => issueIds.has(r.id)).map(r => r.statement.cardId));
    for (const record of source.records)
        if (periodIssueIds.has(record.id) && record.statement.cardId && getCard(record.statement.cardId))
            observed.add(record.statement.cardId);
    output.push('', '■ カード明細の登録状況', `登録済み：${observed.size}/${CARDS.length}枚`);
    const missing = CARDS.filter(c => !observed.has(c.id)).map(c => cell(cardName(c.id)));
    if (missing.length)
        output.push(`未登録：${missing.join('、')}`);
    const excluded = CARDS.filter(c => issueCards.has(c.id)).map(c => cell(cardName(c.id)));
    if (excluded.length)
        output.push(`集計対象外の明細あり：${excluded.join('、')}`);
    if (zeroCards.size)
        output.push(`請求なし：${CARDS.filter(c => zeroCards.has(c.id)).map(c => cell(cardName(c.id))).join('、')}`);
    const notes = [];
    if (source.settingsUnconfirmed)
        notes.push('設定の保存結果未確認：確認前の設定を含む。');
    if (source.payroll.loading)
        notes.push('給与データ読み込み中。');
    if (!report.payrollReady)
        notes.push('Payroll未同期：給与実績・見込みは未取得。');
    else if (report.incomeMissingRegular)
        notes.push('本業給与の実績・見込みを取得できない。');
    else if (!report.incomeLines.length && !report.incomeEstimates.length)
        notes.push('対象月のPayroll給与データなし。');
    if (report.issues.length)
        notes.push(`要確認のカード明細 ${report.issues.length}件は集計対象外（支払月不明の明細を含む場合あり）。`);
    if (report.recurringOneTimeOverlap)
        notes.push('定期予定と単発記録に重複の可能性あり。');
    if (report.nisaOverlapCount)
        notes.push('投資のカード積立と銀行入出金に重複の可能性あり。');
    if (report.payrollOneTimeOverlap)
        notes.push('給与実績と単発入金に重複の可能性あり。');
    if (report.pastUnconfirmedOneTime)
        notes.push('過去の未実行予定を含む。実績として扱わない。');
    if (notes.length)
        output.push('', '■ 集計状態', ...notes);
    return output.join('\n');
}

import { PALETTE } from '../cloud/merchant-rules.js';
import { formatYen, formatDate, formatShortDate } from './formatters.js';
import { analysisDrilldownBreakdown, drilldownPeriodLabel } from './analysis-drilldown.js';
const svgNS = 'http://www.w3.org/2000/svg';
/** Reuse existing category totals. A circle cannot represent negative net amounts. */
export function categoryChart(items, open, partial, monthly = false) {
    const root = document.createElement('div');
    root.className = 'category-chart';
    const positive = items.filter(item => item.amount > 0);
    const total = positive.reduce((sum, item) => sum + item.amount, 0);
    const color = (item) => item.id === '__nisa' ? '#43A778' : PALETTE.find(p => p.id === item.color)?.hex ?? '#718096';
    if (total > 0) {
        const svg = document.createElementNS(svgNS, 'svg');
        svg.setAttribute('viewBox', '0 0 200 200');
        svg.setAttribute('class', 'category-chart-ring');
        svg.setAttribute('aria-hidden', 'true');
        let offset = 0;
        for (const item of positive) {
            const segment = document.createElementNS(svgNS, 'circle'), portion = item.amount / total * 100;
            for (const [key, value] of Object.entries({ cx: '100', cy: '100', r: '76', fill: 'none', stroke: color(item), 'stroke-width': '36', pathLength: '100', 'stroke-dasharray': `${portion} ${100 - portion}`, 'stroke-dashoffset': String(-offset), transform: 'rotate(-90 100 100)' }))
                segment.setAttribute(key, value);
            svg.append(segment);
            offset += portion;
        }
        const label = document.createElementNS(svgNS, 'text');
        label.setAttribute('x', '100');
        label.setAttribute('y', '94');
        label.setAttribute('text-anchor', 'middle');
        label.setAttribute('class', 'category-chart-label');
        label.textContent = items.some(item => item.amount < 0) ? '正の分類合計' : 'カテゴリー合計';
        const value = document.createElementNS(svgNS, 'text');
        value.setAttribute('x', '100');
        value.setAttribute('y', '114');
        value.setAttribute('text-anchor', 'middle');
        value.setAttribute('class', 'category-chart-total');
        value.textContent = formatYen(total);
        svg.append(label, value);
        root.append(svg);
    }
    const list = document.createElement('div');
    list.className = 'category-chart-legend';
    for (const item of items) {
        const line = document.createElement('div');
        line.className = 'category-chart-row';
        const dot = document.createElement('span');
        dot.className = 'category-chart-dot';
        dot.style.backgroundColor = color(item);
        dot.setAttribute('aria-hidden', 'true');
        const label = document.createElement('button');
        label.textContent = item.count === undefined ? `${item.name}の内訳` : `${item.name}（${item.count}件）`;
        label.type = 'button';
        label.className = monthly ? 'monthly-link monthly-ranking-link' : 'analysis-link';
        label.addEventListener('click', () => open(item));
        const amount = document.createElement('strong');
        amount.textContent = formatYen(item.amount);
        const percent = document.createElement('small');
        percent.textContent = item.amount > 0 && total > 0 ? `${(item.amount / total * 100).toFixed(1)}%` : '—';
        line.append(dot, label, amount, percent);
        list.append(line);
    }
    root.append(list);
    const notes = [partial ? '未取得・暫定等を含む判明分です。' : '', items.some(item => item.amount < 0) ? 'マイナスの分類（返金等）は一覧に表示し、円グラフの割合から除外しています。' : '', items.some(item => item.id === '__nisa') ? 'NISA積立（資産移動）を含みます。' : '', total === 0 ? '円グラフに表示できるプラスの分類はありません。' : ''].filter(Boolean);
    if (notes.length) {
        const note = document.createElement('p');
        note.className = 'category-chart-note';
        note.textContent = notes.join(' ');
        root.append(note);
    }
    return root;
}
/** Read-only non-card detail, shared by both report screens. Card-only categories
 * keep the direct link to the existing statement editor. */
export function showCategoryDetails(host, request, context, openCards, options = {}) {
    const data = analysisDrilldownBreakdown(context.source, request, context.reports);
    if (!data.recurring.length && !data.oneTime.length) {
        if (!options.preview)
            openCards();
        return false;
    }
    const recurringAction = (item) => {
        const cash = item.entryId.startsWith('cash:'), open = cash ? options.openFixedCost : options.openRecurring;
        return open ? () => open(cash ? item.entryId.slice(5) : item.entryId) : undefined;
    };
    const oneTimeAction = (id) => options.openOneTime ? () => options.openOneTime(id) : undefined;
    // A sole unclassified non-card expense should lead directly to its editor,
    // rather than redisplaying the same automatically opened monthly preview.
    if (!options.preview && !options.compareYears && request.value === '__unclassified' && !data.cardCount && data.recurring.length + data.oneTime.length === 1) {
        const action = data.recurring[0] ? recurringAction(data.recurring[0]) : oneTimeAction(data.oneTime[0].id);
        if (action) {
            action();
            return false;
        }
    }
    const title = document.createElement('h3');
    title.className = 'monthly-subheading';
    title.textContent = `${request.label}の内訳：カード ${data.cardCount}件・カード以外 ${data.recurring.length + data.oneTime.length}件`;
    const line = (label, amount, open) => {
        const row = document.createElement('div');
        row.className = 'monthly-line';
        const name = open ? document.createElement('button') : document.createElement('span');
        name.textContent = label;
        if (name instanceof HTMLButtonElement) {
            name.type = 'button';
            name.className = 'monthly-link';
            name.addEventListener('click', open);
        }
        const value = document.createElement('strong');
        value.textContent = formatYen(amount);
        row.append(name, value);
        return row;
    };
    host.replaceChildren(title);
    if (!options.compareYears && (options.showPeriod || request.periods.length > 1)) {
        const period = document.createElement('p');
        period.className = 'monthly-muted';
        period.textContent = drilldownPeriodLabel(request.periods);
        host.append(period);
    }
    if (options.compareYears) {
        for (const item of data.byYear)
            host.append(line(drilldownPeriodLabel(request.periods.filter(period => period.startsWith(`${item.year}-`))), item.total));
    }
    else
        host.append(line('合計', data.total));
    if (data.cardCount)
        host.append(line('カード明細を確認', data.cardAmount, openCards));
    const date = request.periods.length === 1 ? formatShortDate : formatDate;
    const entries = [...data.recurring.map(item => {
            const cash = item.entryId.startsWith('cash:');
            return { date: item.date, node: line(`${date(item.date)} ${item.name}（${cash ? '現金固定費' : '定期支出'}）`, item.amount, recurringAction(item)) };
        }), ...data.oneTime.map(item => ({ date: item.date, node: line(`${date(item.date)} ${item.name}（単発支出）`, item.amount, oneTimeAction(item.id)) }))];
    for (const entry of entries.sort((a, b) => a.date.localeCompare(b.date)))
        host.append(entry.node);
    if (!options.preview)
        host.scrollIntoView({ block: 'nearest' });
    return true;
}

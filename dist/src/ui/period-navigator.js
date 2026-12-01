/** Shared month/year navigation, without persistent state or changes to source records. */
import { changePeriod, isValidPeriod } from '../summary/monthly-summary.js';
export const localMonth = (date = new Date()) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
export function monthInRange(value, options) {
    return isValidPeriod(value) && value >= (options.min ?? '1900-01') && value <= (options.max ?? '2199-12');
}
export function adjacentMonth(value, delta, options) {
    const base = value || options.today || localMonth();
    if (!monthInRange(base, options) || delta === -1 && (base <= (options.min ?? '1900-01') || base === '1900-01') || delta === 1 && (base >= (options.max ?? '2199-12') || base === '2199-12'))
        return null;
    const next = changePeriod(base, delta);
    return monthInRange(next, options) ? next : null;
}
/** Bind existing controls once; read live state so redraws never leave stale handlers. */
export function bindMonthNavigator(root, controls, getPeriod, onChoose, getOptions) {
    root.classList.add('finance-period-nav');
    root.setAttribute('role', 'group');
    const { previous, picker, next, current, all } = controls;
    picker.type = 'month';
    picker.classList.add('finance-period-input');
    previous.setAttribute('aria-label', '前月');
    next.setAttribute('aria-label', '翌月');
    current?.setAttribute('aria-label', '今月に戻る');
    const sync = () => {
        const options = getOptions(), period = getPeriod();
        root.setAttribute('aria-label', options.label);
        picker.setAttribute('aria-label', options.label);
        picker.min = options.min ?? '1900-01';
        picker.max = options.max ?? '2199-12';
        picker.value = period;
        previous.disabled = adjacentMonth(period, -1, options) === null;
        next.disabled = adjacentMonth(period, 1, options) === null;
        if (current)
            current.disabled = !options.today || !monthInRange(options.today, options);
        if (all) {
            all.classList.toggle('active', period === '');
            all.setAttribute('aria-pressed', String(period === ''));
        }
    };
    const choose = (value) => { if (monthInRange(value, getOptions()))
        onChoose(value); sync(); };
    const shift = (delta) => { const value = adjacentMonth(getPeriod(), delta, getOptions()); if (value !== null)
        choose(value); };
    previous.addEventListener('click', () => shift(-1));
    next.addEventListener('click', () => shift(1));
    picker.addEventListener('change', () => choose(picker.value));
    current?.addEventListener('click', () => choose(getOptions().today ?? ''));
    all?.addEventListener('click', () => { getOptions().all?.(); sync(); });
    sync();
    return sync;
}
export function monthNavigator(period, onChoose, options) {
    const root = document.createElement('div');
    const create = (text, aria) => { const button = document.createElement('button'); button.type = 'button'; button.textContent = text; button.setAttribute('aria-label', aria); return button; };
    const previous = create('‹', '前月'), next = create('›', '翌月'), picker = document.createElement('input');
    const current = options.today ? create('今月', '今月に戻る') : undefined;
    root.append(previous, picker, next);
    if (current)
        root.append(current);
    let selected = period;
    bindMonthNavigator(root, { previous, picker, next, current }, () => selected, value => { selected = value; onChoose(value); }, () => options);
    return root;
}
/** Shared discrete period selector. Values are ordered from newest to oldest,
 * with an optional unrestricted choice first. Arrows follow that same order. */
export function periodSelectNavigator(value, onChoose, options) {
    const root = document.createElement('div');
    root.className = 'finance-period-nav';
    root.setAttribute('role', 'group');
    root.setAttribute('aria-label', options.label);
    const previous = document.createElement('button');
    previous.type = 'button';
    previous.textContent = '‹';
    previous.setAttribute('aria-label', options.previousLabel);
    const picker = document.createElement('select');
    picker.className = 'finance-period-input';
    picker.setAttribute('aria-label', options.label);
    for (const [key, label] of options.choices)
        picker.add(new Option(label, key));
    picker.value = value;
    const next = document.createElement('button');
    next.type = 'button';
    next.textContent = '›';
    next.setAttribute('aria-label', options.nextLabel);
    const sync = () => { previous.disabled = picker.selectedIndex < 0 || picker.selectedIndex >= picker.options.length - 1; next.disabled = picker.selectedIndex <= 0; };
    const choose = (key) => { if (!options.choices.some(([candidate]) => candidate === key))
        return; picker.value = key; sync(); onChoose(key); };
    previous.addEventListener('click', () => { if (!previous.disabled)
        choose(picker.options[picker.selectedIndex + 1].value); });
    next.addEventListener('click', () => { if (!next.disabled)
        choose(picker.options[picker.selectedIndex - 1].value); });
    picker.addEventListener('change', () => choose(picker.value));
    root.append(previous, picker, next);
    if (options.current) {
        const { label, ariaLabel, value } = options.current;
        const current = document.createElement('button');
        current.type = 'button';
        current.textContent = label;
        current.setAttribute('aria-label', ariaLabel);
        current.addEventListener('click', () => choose(value));
        root.append(current);
    }
    sync();
    return root;
}
export function yearNavigator(year, onChoose, options) {
    const choices = Array.from({ length: Math.max(0, options.max - options.min + 1) }, (_, i) => { const y = options.max - i; return [String(y), `${y}年`]; });
    return periodSelectNavigator(String(year), value => onChoose(Number(value)), { label: '分析対象年', previousLabel: '前年', nextLabel: '翌年', choices, current: { label: '今年', ariaLabel: '今年に戻る', value: String(options.max) } });
}

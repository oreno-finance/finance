const dayValid = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v + 'T00:00:00Z')) && new Date(v + 'T00:00:00Z').toISOString().slice(0, 10) === v;
/** Issuer dates are approximate action thresholds, never online confirmation.
 * A 1-day buffer avoids asserting availability on a date described as "around".
 * All rules use the payment month so moved business-day payments remain usable. */
function previousMonthDay(paymentDate, day) {
    const first = new Date(`${paymentDate.slice(0, 7)}-01T00:00:00Z`);
    first.setUTCMonth(first.getUTCMonth() - 1);
    first.setUTCDate(day);
    return first.toISOString().slice(0, 10);
}
function issuerReviewDate(issuer, paymentDate) {
    if (issuer === 'rakuten')
        return `${paymentDate.slice(0, 7)}-12`;
    if (issuer === 'smbc') {
        if (Number(paymentDate.slice(8)) >= 20)
            return `${paymentDate.slice(0, 7)}-11`;
        if (Number(paymentDate.slice(8)) <= 15)
            return previousMonthDay(paymentDate, 26);
        return null;
    }
    if (issuer === 'jcb')
        return previousMonthDay(paymentDate, 25);
    if (issuer === 'view')
        return previousMonthDay(paymentDate, 17);
    if (issuer === 'goldpoint')
        return `${paymentDate.slice(0, 7)}-11`;
    return null;
}
export function statementReviewDate(cardId, paymentDate, preference) {
    if (preference?.review === null)
        return null;
    if (preference?.review) {
        if (!dayValid(paymentDate))
            return null;
        const { monthOffset, day } = preference.review;
        if ((monthOffset !== 0 && monthOffset !== -1) || !Number.isInteger(day) || day < 1 || day > 31)
            return null;
        const date = new Date(`${paymentDate.slice(0, 7)}-01T00:00:00Z`);
        date.setUTCMonth(date.getUTCMonth() + monthOffset);
        const limit = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
        date.setUTCDate(Math.min(day, limit));
        return date.toISOString().slice(0, 10);
    }
    if (preference?.issuer)
        return dayValid(paymentDate) ? issuerReviewDate(preference.issuer, paymentDate) : null;
    if (!dayValid(paymentDate))
        return null;
    if (cardId === 'rakuten-mizuho' || cardId === 'rakuten-etc')
        return `${paymentDate.slice(0, 7)}-12`;
    if (cardId === 'smbc-nl' || cardId === 'amazon') {
        if (Number(paymentDate.slice(8)) >= 20)
            return `${paymentDate.slice(0, 7)}-11`;
        if (Number(paymentDate.slice(8)) <= 15)
            return previousMonthDay(paymentDate, 26);
        return null;
    }
    if (cardId === 'recruit-jcb')
        return previousMonthDay(paymentDate, 25);
    if (cardId === 'bic-suica')
        return previousMonthDay(paymentDate, 17);
    if (cardId === 'goldpoint')
        return `${paymentDate.slice(0, 7)}-11`;
    return null;
}

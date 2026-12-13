import { statementPeriod } from '../models/types.js';
import { statementReviewDate } from './statement-review-date.js';
const originalStatus = new WeakMap();
/** Called only for a fresh import, never on stored records. */
export function applyPublicationConfirmation(s, pref, today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10)) {
    if (s.confirmationBasis === 'publication') {
        delete s.confirmationBasis;
        s.confirmation = originalStatus.get(s) ?? 'provisional';
    }
    if (s.confirmation === 'confirmed' || !pref?.confirmAfterPublication || !s.cardId || s.sourceKind !== 'pdf' || !s.issuedOn || !s.issuerConfirmationDate || !s.paymentDate || !statementPeriod(s))
        return;
    const threshold = statementReviewDate(s.cardId, s.paymentDate, pref);
    if (!threshold || s.issuedOn < threshold || s.issuedOn > today || s.issuedOn > s.paymentDate || s.issuedOn.slice(0, 7) < threshold.slice(0, 7))
        return;
    originalStatus.set(s, s.confirmation);
    s.confirmation = 'confirmed';
    s.confirmationBasis = 'publication';
}
/** Only the PDF's own creation timestamp, not file mtime or import time. Require an unambiguous date. */
export function pdfCreationDay(value) {
    if (typeof value !== 'string')
        return undefined;
    const m = /^D:(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(Z|[+-]\d{2}'?\d{2}'?)$/.exec(value);
    if (!m)
        return undefined;
    const day = `${m[1]}-${m[2]}-${m[3]}`;
    const zone = m[7].replace(/'/g, '');
    const clock = `${day}T${m[4]}:${m[5]}:${m[6]}`;
    const base = Date.parse(clock + 'Z');
    if (!Number.isFinite(base) || new Date(base).toISOString().slice(0, 19) !== clock)
        return undefined;
    const offset = zone === 'Z' ? 'Z' : zone.slice(0, 3) + ':' + zone.slice(3);
    const time = Date.parse(clock + offset);
    return Number.isFinite(time) ? new Date(time + 9 * 3600000).toISOString().slice(0, 10) : undefined;
}

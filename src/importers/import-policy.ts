import { statementPeriod, type ParsedStatement } from '../models/types.js';
import { squish } from './utils.js';

/** A content-based identity for an imported version, independent of file name or pasted HTML format. */
export function statementSignature(s: ParsedStatement): string {
  const entries = s.rows.map(row => [
    row.usedOn,
    squish(row.merchant).toUpperCase(),
    row.amount,
    squish(row.description ?? '').toUpperCase(),
  ]);
  entries.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return JSON.stringify({
    provider: s.provider,
    billingMonth: s.billingMonth,
    paymentDate: s.paymentDate,
    statedTotal: s.statedTotal,
    confirmation: s.confirmation,
    ...(s.confirmationBasis?{confirmationBasis:s.confirmationBasis}:{}),
    ...(s.zeroUsage===true?{zeroUsage:true}:{}),
    rows: entries,
  });
}

export type ImportDecision =
  | { kind: 'duplicate'; index: number }
  | { kind: 'revision'; index: number }
  | { kind: 'blocked'; index: number }
  | { kind: 'add' };

/** A known card and billing month identify a bill across import and storage. */
export function statementMonthKey(s: ParsedStatement): string | null {
  return s.cardId && s.billingMonth ? `${s.sourceKind==='manual'?'manual|':''}${s.cardId}|${s.billingMonth}` : null;
}

/** A manual zero describes a payment month, not an issuer billing cycle. */
export function statementMonthsConflict(a:ParsedStatement,b:ParsedStatement):boolean {
  if(!a.cardId||a.cardId!==b.cardId)return false;
  if(a.sourceKind==='manual'||b.sourceKind==='manual'){
    const ap=statementPeriod(a)??a.billingMonth,bp=statementPeriod(b)??b.billingMonth;
    return !!ap&&ap===bp;
  }
  const key=statementMonthKey(a);return !!key&&key===statementMonthKey(b);
}
export function isConfirmationRegression(previous: ParsedStatement | undefined, incoming: ParsedStatement): boolean {
  return previous?.confirmation === 'confirmed' && incoming.confirmation !== 'confirmed';
}

/** Decide once for both preview and acceptance. Never choose an ambiguous target. */
export function planStatementImport(
  statements: readonly ParsedStatement[],
  incoming: ParsedStatement,
  getSignature: (s: ParsedStatement) => string = statementSignature,
): ImportDecision {
  if (!incoming.cardId) return { kind: 'add' };
  const key = statementMonthKey(incoming);
  let revisionIndex = -1;
  if (key) {
    for (const [index, existing] of statements.entries()) {
      if (!statementMonthsConflict(existing,incoming)) continue;
      if (revisionIndex !== -1) return { kind: 'blocked', index: revisionIndex };
      revisionIndex = index;
    }
    if (revisionIndex === -1) return { kind: 'add' };
    const previous=statements[revisionIndex]!;
    if(incoming.sourceKind==='manual'&&previous.sourceKind!=='manual')return {kind:'blocked',index:revisionIndex};
    if(previous.confirmation==='confirmed'&&!previous.confirmationBasis&&incoming.confirmationBasis==='publication'&&
      getSignature(previous)===statementSignature({...incoming,confirmationBasis:undefined}))return {kind:'duplicate',index:revisionIndex};
    if(isConfirmationRegression(previous,incoming)){
      if(incoming.sourceKind==='pdf'&&previous.sourceKind!=='manual'){
        if(getSignature(previous)===statementSignature({...incoming,confirmation:'confirmed',confirmationBasis:previous.confirmationBasis}))return {kind:'duplicate',index:revisionIndex};
        return {kind:'revision',index:revisionIndex};
      }
      return {kind:'blocked',index:revisionIndex};
    }
  }

  const sameIdentity = (existing: ParsedStatement) =>
    existing.provider === incoming.provider && existing.cardId === incoming.cardId &&
    existing.billingMonth === incoming.billingMonth && existing.confirmation === incoming.confirmation;
  // Delay the (sorted) signature until a possible identical bill is found.
  let signature: string | undefined;
  const exact = (existing: ParsedStatement) => sameIdentity(existing) &&
    getSignature(existing) === (signature ??= statementSignature(incoming));
  const exactIndex = revisionIndex !== -1
    ? (exact(statements[revisionIndex]!) ? revisionIndex : -1)
    : statements.findIndex(exact);
  if (exactIndex !== -1) {
    // Preserve the existing CSV source-promotion workflow.
    if (revisionIndex !== -1 && statements[exactIndex]!.sourceKind==='manual'&&incoming.sourceKind!=='manual')return {kind:'revision',index:exactIndex};
    if (revisionIndex !== -1 && incoming.sourceKind === 'csv' && statements[exactIndex]!.sourceKind !== 'csv')
      return { kind: 'revision', index: exactIndex };
    return { kind: 'duplicate', index: exactIndex };
  }
  return revisionIndex === -1 ? { kind: 'add' } : { kind: 'revision', index: revisionIndex };
}

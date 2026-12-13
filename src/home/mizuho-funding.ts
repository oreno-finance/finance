/** Manual monthly confirmation for Rakuten -> Mizuho card funding.
 * This is an encrypted CHECKLIST acknowledgement, never a bank transaction.
 * Never modifies cash forecasts, bank balances or the card statement itself. */
import {cardDebitAccountOnDay,DEFAULT_MIZUHO_PLAN, type MizuhoBillSnapshot} from '../cloud/assets.js';
import {estimateMizuhoTransferAmount,recordedMizuhoFundingAmount} from '../cloud/mizuho-transfer.js';
import {shiftedDay} from './account-events.js';
import type {MonthlyReport,MonthlySource} from '../summary/monthly-summary.js';

export interface MizuhoFundingStatus {
  month:string;
  dueDate:string|null;
  amount:number|null;
  billConfirmed:boolean;
  billSnapshot:MizuhoBillSnapshot|null;
  changedSinceCheck:boolean;
  actualAmount:number|null;
  shortage:number|null;
  completed:boolean;
  updatedAt:string|null;
  periodOpen:boolean;
  overdue:boolean;
}
/** The card's recorded payment date is the authority for its transfer deadline.
 * If the bill isn't present, do NOT invent a transfer amount or due date. */
export function mizuhoFundingStatusForMonth(
  source:Pick<MonthlySource,'assets'>,
  report:Pick<MonthlyReport,'period'|'cardLines'>,
  today:string,
):MizuhoFundingStatus|null {
  const parsed=new Date(`${today}T00:00:00Z`);
  if(!/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(today)||
    !Number.isFinite(parsed.getTime())||parsed.toISOString().slice(0,10)!==today)
    throw new Error('送金確認の日付が不正です。');
  const plan=source.assets.mizuhoTransferPlan??DEFAULT_MIZUHO_PLAN;
  if(!plan.enabled)return null;
  const month=report.period;
  if(!/^(19|20|21)\d{2}-(0[1-9]|1[0-2])$/.test(month)||month>today.slice(0,7))
    throw new Error('送金確認の対象月が不正です。');
  const cards=report.cardLines.filter(c=>c.cardId==='rakuten-mizuho');
  // Multiple different bills in one payment month make the target ambiguous.
  const card=cards.length===1?cards[0]:null;
  if(cardDebitAccountOnDay(source.assets,'rakuten-mizuho',card?.paymentDate??today)!=='mizuho-bank')return null;
  if(card&&card.paymentDate===null&&card.amount===0&&card.confirmation==='confirmed')return null;
  const dueDate=card?.paymentDate?shiftedDay(card.paymentDate,-plan.leadDays):null;
  const billAmount=card?.debitAmount??card?.amount??null;
  const fullEstimate=billAmount!==null&&billAmount>=0?estimateMizuhoTransferAmount(billAmount,plan.extraForSmallBills):null;
  const receipt=source.assets.mizuhoFundingChecks?.[month];
  const billConfirmed=card?.confirmation==='confirmed'&&fullEstimate!==null;
  const billSnapshot:MizuhoBillSnapshot|null=billConfirmed&&card?.paymentDate&&billAmount!==null&&fullEstimate!==null?{
    billAmount,paymentDate:card.paymentDate,transferAmount:fullEstimate,billId:card.id}:null;
  // Both sources are cumulative evidence about the same month's funding, not two independent transfers.
  const ledger=card?recordedMizuhoFundingAmount(card,source.assets,today):null;
  const actual=receipt?.done&&receipt.actualAmount!==undefined?receipt.actualAmount:null;
  const actualAmount=actual===null?ledger:ledger===null?actual:Math.max(actual,ledger);
  const shortage=billConfirmed&&billAmount!==null&&actualAmount!==null?Math.max(0,billAmount-actualAmount):null;
  const legacyCovered=receipt?.done===true&&actualAmount===null&&!!billSnapshot&&receipt.billId===billSnapshot.billId&&receipt.paymentDate===billSnapshot.paymentDate&&receipt.billAmount!==undefined&&receipt.billAmount>=billSnapshot.billAmount;
  const completed=!!billSnapshot&&(billAmount===0||shortage===0||legacyCovered);
  const changedSinceCheck=receipt?.done===true&&!completed&&shortage===null;
  const amount=completed?(actualAmount??fullEstimate):shortage!==null?estimateMizuhoTransferAmount(shortage,false):fullEstimate;
  const periodOpen=today>=`${month}-12`;
  return {month,dueDate,amount,billConfirmed,billSnapshot,changedSinceCheck,actualAmount,shortage,
    completed,updatedAt:receipt?.done?receipt.updatedAt:null,periodOpen,
    overdue:periodOpen&&!completed&&dueDate!==null&&today>dueDate};
}
/** Current-month UI keeps its original strict month contract. */
export function mizuhoFundingStatus(
  source:Pick<MonthlySource,'assets'>,
  report:Pick<MonthlyReport,'period'|'cardLines'>,
  today:string,
):MizuhoFundingStatus|null {
  if(report.period!==today.slice(0,7))throw new Error('送金確認の対象月が一致しません。');
  return mizuhoFundingStatusForMonth(source,report,today);
}

/** Read-only. Confirmation does NOT count as proof of a completed bank transfer. */
export function mizuhoFundingDescription(status:MizuhoFundingStatus):string {
  if(status.shortage!==null&&status.shortage>0)return '追加送金が必要です';
  if(status.changedSinceCheck)return '請求内容が変更されました。実際の送金額を再確認してください';
  if(status.completed)return '送金済みとして記録済み（手動確認）';
  if(!status.periodOpen)return '毎月12日から送金確認できます';
  if(status.overdue)return '送金期限を過ぎています。実際の振替を確認してください';
  return status.dueDate===null?'請求明細未取得：送金期限・金額は確認できません':'送金の完了を確認してください';
}

import test from 'node:test';
import assert from 'node:assert/strict';
import {applyPublicationConfirmation,pdfCreationDay} from '../dist/src/importers/publication-confirmation.js';
import {debitTotal} from '../dist/src/models/types.js';
import {planStatementImport} from '../dist/src/importers/import-policy.js';
import {prepareStatementRevision} from '../dist/src/importers/revision-review.js';
import {emptyAssets,validateAssets} from '../dist/src/cloud/assets.js';
import {mizuhoFundingStatus} from '../dist/src/home/mizuho-funding.js';
const bill=(issuedOn='2026-12-12')=>({provider:'rakuten',cardId:'rakuten-mizuho',sourceKind:'pdf',sourceName:'synthetic.pdf',billingMonth:'2026-12',paymentDate:'2026-12-27',statedTotal:24245,confirmation:'unknown',issuedOn,issuerConfirmationDate:'2026-12-23',rows:[{id:'r',usedOn:'2026-11-01',merchant:'SAMPLE',amount:24245}],warnings:[]});
test('公開日・発行日・既存の確定を区別し、古いPDFを確定しない',()=>{
 const a=bill();applyPublicationConfirmation(a,{},'2026-12-13');assert.equal(a.confirmation,'unknown');
 applyPublicationConfirmation(a,{confirmAfterPublication:true},'2026-12-13');assert.equal(a.confirmation,'confirmed');assert.equal(a.confirmationBasis,'publication');
 for(const issued of ['2026-12-11','2026-11-12','2026-12-14']){const b=bill(issued);applyPublicationConfirmation(b,{confirmAfterPublication:true},'2026-12-13');assert.equal(b.confirmation,'unknown');}
 assert.equal(pdfCreationDay("D:20261211160000Z"),'2026-12-12');assert.equal(pdfCreationDay('D:20261212'),undefined);
 assert.equal(planStatementImport([a],bill()).kind,'duplicate');
 const fresh={...bill(),confirmation:'confirmed'};assert.equal(planStatementImport([a],fresh).kind,'revision');
 const revised=prepareStatementRevision({...a,debitAdjustment:{amount:0}},fresh);assert.equal(revised.statement.debitAdjustment.amount,0);assert.equal(revised.diff.confirmationOnly,true);assert.equal(debitTotal(revised.statement),0);assert.equal(revised.statement.statedTotal,24245);
});
test('実額25,000円を超えた不足のみ追加送金の対象とする',()=>{
 const assets=validateAssets({...emptyAssets(),mizuhoTransferPlan:{enabled:true,leadDays:3,extraForSmallBills:true},cardDebitAccounts:{'rakuten-mizuho':'mizuho-bank'},mizuhoFundingChecks:{'2026-12':{done:true,updatedAt:'2026-12-12T03:00:00.000Z',billAmount:24245,paymentDate:'2026-12-27',transferAmount:30000,billId:'bill-test',actualAmount:25000}}});
 const status=amount=>mizuhoFundingStatus({assets},{period:'2026-12',cardLines:[{id:'bill-test',cardId:'rakuten-mizuho',paymentDate:'2026-12-27',amount:24245,debitAmount:amount,confirmation:'confirmed'}]},'2026-12-13');
 for(const amount of [0,22245,24745]){assert.equal(status(amount).completed,true);assert.equal(status(amount).shortage,0);}
 assert.equal(status(26245).completed,false);assert.equal(status(26245).shortage,1245);assert.equal(status(26245).amount,5000);
 delete assets.mizuhoFundingChecks['2026-12'].actualAmount;assert.equal(status(22245).completed,true);assert.equal(status(26245).actualAmount,null);assert.equal(status(26245).changedSinceCheck,true);
});

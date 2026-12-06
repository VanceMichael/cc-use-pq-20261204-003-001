import {
    assertVersion,compare,conflict,distinct,find,forbid,invalid,save,
    type Actor,type Check,type Finding,type Reinspection,type ReinspectionDecision,
    type ReinspectionRelation,type ReleaseDecision,type Report,type State,
} from '../model.js';
import { openHolds } from './certificate.js';

const activeStates=['requested','accepted','sampled','reported','returned','reviewed'] as const;

function originalReport(state:State,r:Reinspection) {
    return find(state.reports,r.originalReport,'report');
}

function reinspectionReport(state:State,r:Reinspection) {
    return r.report?state.reports[r.report]:undefined;
}

function findingOf(report:Report|undefined,check:Check) {
    return report?.findings.find(row=>row.check===check);
}

export function openReinspections(state:State,item:string) {
    return Object.values(state.reinspections).filter(row=>row.item===item&&
        (activeStates as readonly string[]).includes(row.state));
}

/** Re-inspection never restores shipping by itself; concluded files still need an explicit desk release check. */
/** Concluded files that still block release: no counter decision, or a decision the current papers do not cover. */
export function blockingReinspections(state:State,item:string) {
    return Object.values(state.reinspections).filter(row=>row.item===item&&row.state==='concluded').filter(row=>{
        if (row.release?.allowed===true||row.release?.outcome==='merchant_confirmation') {
            return false;
        }
        const needsCertificateOnly=Boolean(row.release&&!row.release.allowed&&
            row.release.reasons.every(reason=>reason==='certificate_refresh_required'));
        if (needsCertificateOnly&&row.report) {
            const record=state.items[item].certificate?state.certificates[state.items[item].certificate]:undefined;
            if (record&&record.revokedAt===undefined&&record.findingsBasis?.length&&
                record.findingsBasis.some(entry=>entry.report===row.report)&&record.issuedAt>=row.release!.at) {
                return false;
            }
        }
        return true;
    });
}

export function shippingClearance(state:State,item:string) {
    const open=openReinspections(state,item);
    if (open.length) {
        return {clear:false,reasons:open.map(row=>'reinspection_open:'+row.id)};
    }
    const blocked=blockingReinspections(state,item);
    return {clear:!blocked.length,reasons:blocked.map(row=>'reinspection_not_released:'+row.id)};
}

/** A confirmed item can inform other pending checks, so a composite view exposes per-check facts. */
export function compositeReview(state:State,r:Reinspection) {
    const order=find(state.orders,r.order,'order');
    const item=find(state.items,r.item,'item');
    const original=originalReport(state,r);
    const rein=reinspectionReport(state,r);
    const rows=order.policy.required.map(check=>{
        const before=findingOf(original,check);
        const after=findingOf(rein,check);
        const decision=r.decisions.find(row=>row.check===check);
        const inScope=r.scope.includes(check);
        let source:'original'|'reinspection'|'none'='original';
        let resolved=!after;
        let outcome:Finding['outcome']=before?.outcome??'uncertain';
        if (!inScope) {
            // A check outside the re-inspection scope was never contested and keeps its original standing.
            source='original';
            resolved=Boolean(before);
            outcome=before?.outcome??'uncertain';
        } else if (after&&decision?.decision==='adopt') {
            source='reinspection';
            outcome=after.outcome;
            resolved=true;
        } else if (after&&decision?.decision==='keep') {
            source='original';
            outcome=before?.outcome??'uncertain';
            resolved=Boolean(before);
        } else {
            // Unless the desk explicitly adopts the re-inspection result, the contested
            // report stays alongside the original and cannot override it.
            source='original';
            outcome=before?.outcome??'uncertain';
            resolved=false;
        }
        return {check,source,resolved,before:before?.outcome,after:after?.outcome,
            outcome,decision:decision?.decision??'defer',relation:decision?.relation};
    });
    const definiteFail=rows.some(row=>row.resolved&&row.outcome==='fail');
    const pending=rows.some(row=>!row.resolved||row.outcome==='uncertain');
    return {order:{id:order.id,policy:order.policy.id,merchant:order.merchant},
        originalReport:r.originalReport,reinspectionReport:r.report,
        rows,conforming:!definiteFail&&!pending,
        definiteFail,pending,
        unresolved:rows.filter(row=>!row.resolved).map(row=>row.check),
        item};
}

export function requestReinspection(state:State,itemId:string,expected:number,input:{
    id:string;reason:string;checks?:Check[];report?:string;
},actor:Actor,at:number) {
    const item=find(state.items,itemId,'item');
    const order=find(state.orders,item.order,'order');
    assertVersion(item.revision,expected);
    if (actor.role==='merchant'&&actor.id!==order.merchant) {
        forbid('只有原商家可以提出复检异议');
    }
    if (!['merchant','desk'].includes(actor.role)) {
        forbid('复检异议由商家提出或柜台受理');
    }
    if (['expected','returned'].includes(item.status)||!item.intake) {
        conflict('reinspection_state','未入仓或已退回商家的物件不能提出复检');
    }
    if (openReinspections(state,itemId).length) {
        conflict('reinspection_open','该件已有尚未办结的复检');
    }
    const chosen=input.report?find(state.reports,input.report,'report'):undefined;
    const fallback=item.certificate&&state.certificates[item.certificate]?.report;
    const original=chosen??(fallback?find(state.reports,fallback,'report'):state.reports[item.reports.at(-1)??'']);
    if (!original||original.item!==itemId) {
        conflict('reinspection_basis','复检须指向该件的一份既有报告');
    }
    if (!original.conforms&&!original.findings.length) {
        conflict('reinspection_basis','原报告没有可核对的检查项');
    }
    const scope=distinct(input.checks??order.policy.required,'reinspection_scope','复检范围重复');
    if (!scope.length) {
        invalid('reinspection_scope','复检范围须至少包含一个检查项');
    }
    if (scope.some(check=>!order.policy.required.includes(check))) {
        invalid('reinspection_scope','复检范围不能超出原订单规则');
    }
    const lab=find(state.labs,original.lab,'lab');
    const row:Reinspection={id:input.id,item:itemId,order:order.id,requestedBy:actor.id,
        reason:input.reason,scope,originalReport:original.id,originalLab:original.lab,originalGroup:lab.group,
        certificate:item.certificate,priorStatus:item.status,state:'requested',requestedAt:at,decisions:[]};
    save(state.reinspections,row.id,row);
    item.revision+=1;
    return row;
}

export interface LabMatch {lab:string;group:string;due:number;blockers:string[]}

export function reinspectionOptions(state:State,id:string,at:number) {
    const r=find(state.reinspections,id,'reinspection');
    const item=find(state.items,r.item,'item');
    const order=find(state.orders,r.order,'order');
    const deadline=at+order.policy.deadlineMinutes;
    return Object.values(state.labs).map((lab):LabMatch=>{
        const load=Object.values(state.assignments).filter(row=>row.lab===lab.id&&
            (row.state==='created'||row.state==='working')).length;
        const blockers:string[]=[];
        if (lab.id===r.originalLab||lab.group===r.originalGroup) {
            blockers.push('original_lab_conflict');
        }
        if (lab.excludedMerchants.includes(order.merchant)) {
            blockers.push('seller_conflict');
        }
        if (!lab.materials.includes(item.definition.material)||!r.scope.every(check=>lab.checks.includes(check))) {
            blockers.push('out_of_scope');
        }
        if (!lab.windows.some(window=>at>=window.start&&at<window.end&&deadline<=window.end)) {
            blockers.push('no_office_window');
        }
        if (load>=lab.limit) {
            blockers.push('capacity');
        }
        return {lab:lab.id,group:lab.group,due:deadline,blockers};
    }).sort((a,b)=>compare(a.lab,b.lab));
}

export function acceptReinspection(state:State,id:string,expected:number,assignmentId:string,at:number) {
    const r=find(state.reinspections,id,'reinspection');
    const item=find(state.items,r.item,'item');
    assertVersion(item.revision,expected);
    if (r.state!=='requested') {
        conflict('reinspection_state','复检已受理或已办结');
    }
    const delivered=Object.values(state.deliveries).some(row=>row.items.some(line=>line.item===r.item));
    if (delivered) {
        conflict('reinspection_delivered','已签收的物件须先由商家确认换证或后续核对');
    }
    if (item.custodian!=='desk'||item.status==='shipped'||item.status==='returned') {
        conflict('reinspection_custody','复检须按当前封样核对柜台保管的实物，承运中的旧出库单不能继续办理');
    }
    if (item.status==='assigned') {
        conflict('reinspection_state','该件仍有在办检测任务');
    }
    if (item.intake?.seal!==undefined&&Object.values(state.returns).some(row=>row.item===r.item&&row.acknowledgedAt===undefined)) {
        conflict('pending_return','待商家签收的退回凭据尚未办结');
    }
    if (item.certificate&&Object.values(state.waybills).some(row=>
        row.rejectedAt===undefined&&row.items.includes(r.item)&&row.certificates.includes(item.certificate!)&&
        !Object.values(state.deliveries).some(receipt=>receipt.waybill===row.id))) {
        conflict('stale_waybill','原出库单仍占着该件，不能凭过期单据重新送样');
    }
    if (Object.values(state.assignments).some(row=>row.item===r.item&&row.reinspection===r.id&&
        (row.state==='created'||row.state==='working'))) {
        conflict('reinspection_state','复检任务已经登记');
    }
    const options=reinspectionOptions(state,id,at);
    const selected=options.find(row=>!row.blockers.length);
    if (!selected) {
        conflict('no_independent_lab','无与原机构及同集团无关且有能力的复检机构');
    }
    if (item.intake?.seal===undefined) {
        conflict('reinspection_seal','缺少原封样记录，不能受理复检');
    }
    const assignment={id:assignmentId,item:r.item,lab:selected.lab,openedAt:at,due:selected.due,
        state:'created' as const,purpose:'reinspection' as const,reinspection:id};
    save(state.assignments,assignmentId,assignment);
    r.assignment=assignmentId;
    r.state='accepted';
    r.acceptedAt=at;
    item.assignments.push(assignmentId);
    item.status='assigned';
    item.revision+=1;
    return {reinspection:r,assignment,seal:item.intake.seal};
}

export function noteReinspectionSample(state:State,assignmentId:string,at:number) {
    const job=state.assignments[assignmentId];
    if (!job||job.purpose!=='reinspection'||!job.reinspection) {
        return;
    }
    const r=state.reinspections[job.reinspection];
    if (!r||r.state!=='accepted') {
        return;
    }
    r.state='sampled';
    r.sampledAt=at;
}

export function noteReinspectionReturn(state:State,assignmentId:string,at:number) {
    const job=state.assignments[assignmentId];
    if (!job||job.purpose!=='reinspection'||!job.reinspection) {
        return;
    }
    const r=state.reinspections[job.reinspection];
    const item=state.items[job.item];
    if (!r||!['reported','sampled','accepted'].includes(r.state)) {
        return;
    }
    r.state='returned';
    r.returnedAt=at;
    item.status='held';
    item.issue='reinspection_review';
}

export function noteReinspectionReport(state:State,reinspectionId:string,reportId:string,at:number) {
    const r=state.reinspections[reinspectionId];
    if (!r) {
        return;
    }
    r.report=reportId;
    r.state='reported';
}

interface Range {min?:number;max?:number;value?:number;text?:string}

function measured(report:Report|undefined,check:Check):Range|undefined {
    if (!report) {
        return undefined;
    }
    const found=report.findings.find(row=>row.check===check);
    if (!found) {
        return undefined;
    }
    const m=found.measure;
    if (check==='weight') {
        if (m&&m.min!==undefined&&m.max!==undefined) {
            return {min:m.min,max:m.max};
        }
        if (m&&m.value!==undefined) {
            return {value:m.value};
        }
        if (report.measuredMinMg!==undefined&&report.measuredMaxMg!==undefined) {
            return {min:report.measuredMinMg,max:report.measuredMaxMg};
        }
        return {value:report.measuredMg};
    }
    if (check==='material') {
        return {text:report.identifiedMaterial};
    }
    if (m&&m.min!==undefined&&m.max!==undefined) {
        return {min:m.min,max:m.max};
    }
    if (m&&m.value!==undefined) {
        return {value:m.value};
    }
    return {text:found.result};
}

function rangesOverlap(a:Range,b:Range) {
    const low=(x:Range)=>x.min??x.value??x.max!;
    const high=(x:Range)=>x.max??x.value??x.min!;
    return low(a)<=high(b)&&low(b)<=high(a);
}

function sameRange(a:Range,b:Range) {
    return a.min===b.min&&a.max===b.max&&a.value===b.value;
}

function classify(original:Finding|undefined,rein:Finding|undefined,reportBefore:Report|undefined,
    reportAfter:Report|undefined,check:Check):ReinspectionRelation {
    if (!rein) {
        return 'missing';
    }
    if (!original) {
        return 'supports';
    }
    if (original.outcome!==rein.outcome) {
        return 'conflicts';
    }
    const a=measured(reportBefore,check);
    const b=measured(reportAfter,check);
    if (a&&b) {
        if (check==='material') {
            if (a.text!==b.text) {
                return 'conflicts';
            }
            return original.result===rein.result?'identical':'representation';
        }
        if ((a.min!==undefined||a.max!==undefined)||(b.min!==undefined||b.max!==undefined)) {
            if (!rangesOverlap(a,b)) {
                return 'conflicts';
            }
            if (sameRange(a,b)) {
                return original.result===rein.result?'identical':'representation';
            }
            return 'supports';
        }
        if (a.value!==undefined&&b.value!==undefined) {
            if (a.value===b.value) {
                return original.result===rein.result?'identical':'representation';
            }
            return original.result===rein.result?'supports':'representation';
        }
        if (a.text!==undefined&&b.text!==undefined&&a.text===b.text) {
            return original.result===rein.result?'identical':'representation';
        }
        return 'unresolved';
    }
    return original.result===rein.result?'identical':'representation';
}

export function comparison(state:State,id:string,actor:Actor) {
    const r=find(state.reinspections,id,'reinspection');
    const item=find(state.items,r.item,'item');
    const order=find(state.orders,r.order,'order');
    if (actor.role==='merchant'&&actor.id!==order.merchant) {
        forbid('只能核对本商家的复检资料');
    }
    if (actor.role==='lab'&&r.assignment!==undefined&&state.assignments[r.assignment]?.lab!==actor.id) {
        forbid('机构只能读取自己经办的复检比对');
    }
    if (!['merchant','desk','lab'].includes(actor.role)) {
        forbid('该岗位不能读取复检比对');
    }
    const original=originalReport(state,r);
    const rein=reinspectionReport(state,r);
    const checks=[...new Set([...order.policy.required,...r.scope])];
    const rows=checks.map(check=>{
        const before=findingOf(original,check);
        const after=findingOf(rein,check);
        // A check outside the re-inspection scope was not contested and keeps its original standing.
        const relation=r.scope.includes(check)?classify(before,after,original,rein,check):(before?'identical':'missing');
        const decision=r.decisions.find(row=>row.check===check);
        return {check,inPolicy:order.policy.required.includes(check),inScope:r.scope.includes(check),
            original:before?{outcome:before.outcome,result:before.result,measure:before.measure??null}:null,
            reinspection:after?{outcome:after.outcome,result:after.result,measure:after.measure??null}:null,
            relation,decision:decision?.decision??null,note:decision?.note??null,
            usable:relation!=='missing'&&!(decision?.decision==='defer')};
    });
    return {reinspection:r,order:{id:order.id,policy:order.policy.id,toleranceMg:order.policy.toleranceMg,
        required:order.policy.required,deadlineMinutes:order.policy.deadlineMinutes},
    seals:{intake:item.intake?.seal,original:original.seal,reinspection:rein?.seal,
        originalMatches:item.intake?.seal===original.seal,
        reinspectionMatches:rein!==undefined&&item.intake?.seal===rein.seal},
    scopes:{original:original.findings.map(row=>row.check),reinspection:r.scope,policy:order.policy.required,
        reinspectionWithinPolicy:r.scope.every(check=>order.policy.required.includes(check))},
    checks:rows};
}

export function reviewReinspection(state:State,id:string,expected:number,rows:{
    check:Check;decision:'adopt'|'keep'|'defer';note:string;
}[],actor:Actor,at:number) {
    const r=find(state.reinspections,id,'reinspection');
    const item=find(state.items,r.item,'item');
    assertVersion(item.revision,expected);
    if (r.state!=='returned') {
        conflict('reinspection_state','须待复检实物归柜台后才能核对两份报告');
    }
    const original=originalReport(state,r);
    const rein=reinspectionReport(state,r);
    if (!rein||rein.kind!=='reinspection') {
        conflict('reinspection_basis','缺少可核对的复检报告');
    }
    if (item.intake?.seal!==original.seal||item.intake?.seal!==rein.seal) {
        conflict('reinspection_seal','两份报告针对的封样不一致，不能直接采用复检结论');
    }
    const order=find(state.orders,r.order,'order');
    if (r.scope.some(check=>!order.policy.required.includes(check))) {
        conflict('reinspection_scope','复检范围超出原订单规则，不能直接采用');
    }
    const unique=distinct(rows.map(row=>row.check),'duplicate_decision','复检核对项重复');
    if (unique.some(check=>!r.scope.includes(check))) {
        invalid('reinspection_decision','核对项须属于复检范围');
    }
    const decisions:ReinspectionDecision[]=r.scope.map(check=>{
        const input=rows.find(row=>row.check===check);
        const before=findingOf(original,check);
        const after=findingOf(rein,check);
        const relation=classify(before,after,original,rein,check);
        if (!input) {
            return {check,decision:'defer',relation,note:'复检未覆盖该项，保留待核对',at,by:actor.id};
        }
        if (input.decision==='adopt'&&relation==='missing') {
            conflict('reinspection_missing','复检报告没有该项结果，不能采用');
        }
        return {check,decision:input.decision,relation,note:input.note,at,by:actor.id};
    });
    for (const row of decisions) {
        if (row.decision==='adopt'&&row.relation==='conflicts'&&!row.note.trim()) {
            invalid('reinspection_note','采用与原报告不一致的结果须登记核对依据');
        }
    }
    r.decisions=decisions;
    r.state='reviewed';
    r.reviewedAt=at;
    item.revision+=1;
    return {reinspection:r,composite:compositeReview(state,r)};
}

export function concludeReinspection(state:State,id:string,expected:number,note:string,actor:Actor,at:number) {
    const r=find(state.reinspections,id,'reinspection');
    const item=find(state.items,r.item,'item');
    assertVersion(item.revision,expected);
    if (r.state!=='reviewed') {
        conflict('reinspection_state','须先逐项核对并登记采用结果');
    }
    r.state='concluded';
    r.concludedAt=at;
    r.concludedBy=actor.id;
    r.note=note;
    item.revision+=1;
    return r;
}

function certificateActive(state:State,r:Reinspection) {
    const item=find(state.items,r.item,'item');
    const record=item.certificate?state.certificates[item.certificate]:undefined;
    return record&&record.revokedAt===undefined&&record.report===r.originalReport?record:undefined;
}

function activeWaybills(state:State,item:string) {
    return Object.values(state.waybills).filter(row=>row.rejectedAt===undefined&&row.items.includes(item)).map(row=>({
        id:row.id,state:row.acceptedAt===undefined?'awaiting_acceptance':'accepted',
    }));
}

export function releaseCheck(state:State,id:string,expected:number,note:string,actor:Actor,at:number) {
    const r=find(state.reinspections,id,'reinspection');
    const item=find(state.items,r.item,'item');
    assertVersion(item.revision,expected);
    if (r.state!=='concluded') {
        conflict('reinspection_state','复检尚未办结，不能核对能否继续走');
    }
    const review=compositeReview(state,r);
    const holds=openHolds(state,r.item);
    const bills=activeWaybills(state,r.item);
    const delivered=Object.values(state.deliveries).some(row=>row.items.some(line=>line.item===r.item));
    const cert=certificateActive(state,r);
    const reasons:string[]=[];
    let outcome:ReleaseDecision['outcome']='release';
    if (delivered) {
        outcome='merchant_confirmation';
        reasons.push('delivered');
    } else if (review.unresolved.length) {
        outcome='verify';
        reasons.push(...review.unresolved.map(check=>'unresolved:'+check));
    } else if (review.definiteFail) {
        outcome='hold';
        reasons.push('not_conforming');
    } else if (review.pending) {
        outcome='verify';
        reasons.push(...review.rows.filter(row=>row.outcome==='uncertain').map(row=>'unresolved:'+row.check));
    } else if (holds.length) {
        outcome='hold';
        reasons.push(...holds.map(row=>'independent_hold:'+row.id));
    } else if (bills.length) {
        outcome='verify';
        reasons.push(...bills.map(row=>'stale_waybill:'+row.id));
    } else if (item.custodian!=='desk'||item.status==='shipped') {
        outcome='verify';
        reasons.push('not_at_desk');
    } else if (item.intake?.seal===undefined||item.transfers.at(-1)?.seal!==item.intake.seal) {
        outcome='verify';
        reasons.push('seal_mismatch');
    } else if (cert&&review.rows.some(row=>row.decision==='adopt'&&row.relation!=='identical')&&
        !cert.findingsBasis?.some(entry=>review.rows.some(row=>row.decision==='adopt'&&row.check===entry.check))) {
        outcome='verify';
        reasons.push('certificate_refresh_required');
    }
    const decision:ReleaseDecision={outcome,allowed:outcome==='release',reasons,basis:{
        seal:item.intake?.seal,custodian:item.custodian,holds:holds.map(row=>row.id),waybills:bills,
        certificate:cert?.id,composite:review.rows.map(row=>row.check+':'+row.outcome+':'+row.source).join(','),
    },note,at,by:actor.id};
    if (outcome==='release') {
        item.status=cert?'certified':'inspected';
        item.issue=undefined;
    } else if (item.status==='certified') {
        item.status='held';
    }
    r.release=decision;
    item.revision+=1;
    return {reinspection:r,release:decision,review:review.rows};
}

export function compositeValues(state:State,r:Reinspection) {
    const review=compositeReview(state,r);
    const original=originalReport(state,r);
    const rein=reinspectionReport(state,r);
    const basisByCheck=new Map(review.rows.map(row=>[row.check,row]));
    const reports:Report[]=[];
    const basis:{check:Check;report:string}[]=[];
    for (const check of find(state.orders,r.order,'order').policy.required) {
        const row=basisByCheck.get(check)!;
        const report=row.source==='reinspection'&&rein?rein:original;
        if (!basis.some(entry=>entry.report===report.id)) {
            reports.push(report);
        }
        basis.push({check,report:report.id});
    }
    const materialRow=basisByCheck.get('material');
    const weightRow=basisByCheck.get('weight');
    const material=materialRow?.source==='reinspection'&&rein?rein.identifiedMaterial:original.identifiedMaterial;
    const weight=weightRow?.source==='reinspection'&&rein?rein.measuredMg:original.measuredMg;
    return {review,reports,basis,material,weight};
}

export function confirmReinspection(state:State,id:string,expected:number,choice:Reinspection['confirmation'],
    note:string,actor:Actor,at:number) {
    const r=find(state.reinspections,id,'reinspection');
    const item=find(state.items,r.item,'item');
    const order=find(state.orders,r.order,'order');
    assertVersion(item.revision,expected);
    if (actor.role==='merchant'&&actor.id!==order.merchant) {
        forbid('只能确认本商家的复检后续处理');
    }
    if (!['merchant','desk'].includes(actor.role)) {
        forbid('须由商家或柜台确认后续处理');
    }
    const receipt=Object.values(state.deliveries).find(row=>row.items.some(line=>line.item===r.item));
    const outstanding=r.release?.outcome==='merchant_confirmation';
    if (!receipt&&!outstanding) {
        conflict('confirmation_basis','只有已签收或需后续核对的复检才能登记商家确认');
    }
    if (r.confirmedAt!==undefined) {
        conflict('confirmation_sent','该复检的后续处理已经确认');
    }
    if (!r.release) {
        // A signed-for waybill keeps reflecting the object and certificate it handed over;
        // with the physical item out of the desk, the merchant decides what follows.
        r.release={outcome:'merchant_confirmation',allowed:false,reasons:['delivered'],basis:{
            seal:item.intake?.seal,custodian:item.custodian,holds:openHolds(state,r.item).map(row=>row.id),
            waybills:Object.values(state.waybills).filter(row=>row.items.includes(r.item)).map(row=>({
                id:row.id,state:row.rejectedAt!==undefined?'rejected':row.acceptedAt===undefined?'awaiting_acceptance':'accepted',
            })),certificate:receipt?.items.find(line=>line.item===r.item)?.certificate,composite:'',
        },note,at,by:actor.id};
    }
    if (!['concluded','cancelled'].includes(r.state)) {
        r.state='concluded';
        r.concludedAt=at;
        r.concludedBy=actor.id;
    }
    r.confirmedAt=at;
    r.confirmedBy=actor.id;
    r.confirmation=choice;
    r.confirmationNote=note;
    item.revision+=1;
    return r;
}

export function reinspectionList(state:State,actor:Actor,onlyOpen:boolean) {
    const rows=Object.values(state.reinspections).filter(row=>{
        const order=state.orders[row.order];
        return actor.role==='desk'||(actor.role==='merchant'&&order?.merchant===actor.id)||
            (actor.role==='lab'&&Object.values(state.assignments).some(job=>job.reinspection===row.id&&job.lab===actor.id));
    }).filter(row=>!onlyOpen||(activeStates as readonly string[]).includes(row.state))
        .sort((a,b)=>a.requestedAt-b.requestedAt||compare(a.id,b.id)).map(row=>({
            ...row,revision:state.items[row.item].revision,status:state.items[row.item].status,
            custodian:state.items[row.item].custodian,
        }));
    return {reinspections:rows};
}

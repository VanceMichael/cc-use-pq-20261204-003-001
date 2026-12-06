import {
    assertVersion,conflict,find,forbid,save,
    type Actor,type Certificate,type Item,type State,
} from '../model.js';
import { authorization } from '../orders/intake.js';
import { fingerprint } from '../store/journal.js';
import { openReinspections,compositeValues } from './reinspection.js';

export function openHolds(state:State,id:string) {
    return Object.values(state.holds).filter(row=>row.item===id&&row.resolvedAt===undefined);
}

export function activeCertificate(state:State,item:Item) {
    if (!item.certificate) {
        conflict('no_certificate','货品没有关联的生效证书');
    }
    const document=find(state.certificates,item.certificate,'certificate');
    if (document.revokedAt!==undefined||document.id!==item.certificate||document.item!==item.definition.id||document.order!==item.order
        || document.serial!==item.intake?.seal) {
        conflict('inactive_certificate','证书已撤销或无法与实物封条对应');
    }
    return document;
}

export function issue(state:State,id:string,expected:number,serial:string,reportId:string,actor:Actor,at:number) {
    const item=find(state.items,id,'item');
    const order=find(state.orders,item.order,'order');
    assertVersion(item.revision,expected);
    const candidate=find(state.reports,reportId,'report');
    if (candidate.kind==='reinspection') {
        if (openHolds(state,id).length) {
            conflict('active_hold','货品处于复核冻结');
        }
        return issueComposite(state,item,order,reportId,serial,actor,at);
    }
    if (item.status!=='inspected'||item.custodian!=='desk'||openHolds(state,id).length) {
        conflict('certificate_state','实物尚未归仓、仍有复核或未通过检查');
    }
    if (openReinspections(state,id).length) {
        conflict('reinspection_open','复检未办结时不能整份改用复检报告出证');
    }
    if (!candidate.conforms||candidate.item!==id||reportId!==item.reports.at(-1)||item.intake?.seal!==candidate.seal) {
        conflict('report_binding','证书只能依据该实物最新合格报告及封条');
    }
    const record:Certificate={id:serial,item:id,order:order.id,serial:candidate.seal,report:reportId,
        policy:order.policy.id,material:candidate.identifiedMaterial,weightMg:candidate.measuredMg,
        evidenceDigest:fingerprint({intake:item.intake,report:candidate,received:item.transfers.at(-1)}),issuedAt:at,issuedBy:actor.id};
    save(state.certificates,record.id,record);
    item.certificate=record.id;
    item.status='certified';
    item.revision+=1;
    return record;
}

function issueComposite(state:State,item:Item,order:State['orders'][string],reportId:string,serial:string,
    actor:Actor,at:number) {
    const rein=Object.values(state.reinspections).find(row=>row.item===item.definition.id&&row.report===reportId);
    if (!rein||rein.state!=='concluded') {
        conflict('reinspection_open','复检未办结时不能整份改用复检报告出证');
    }
    if (rein.release?.outcome==='merchant_confirmation') {
        conflict('reinspection_delivered','已签收的物件只能登记换证或后续核对');
    }
    const composite=compositeValues(state,rein);
    if (!composite.review.conforming||composite.review.unresolved.length) {
        conflict('reinspection_basis','仍有未核对的报告项，不能签发合并证书');
    }
    if (!rein.release||(!rein.release.allowed&&
        !rein.release.reasons.every(reason=>reason==='certificate_refresh_required'))) {
        conflict('reinspection_release','复检办结后须先按当前封样与交接核对能否放行');
    }
    if (item.status!=='held'&&item.status!=='inspected'&&item.status!=='certified') {
        conflict('certificate_state','实物尚未回到柜台，不能签发合并证书');
    }
    const report=find(state.reports,reportId,'report');
    if (item.intake?.seal!==report.seal||composite.reports.some(row=>row.item!==item.definition.id||row.seal!==report.seal)) {
        conflict('reinspection_seal','合并出证的报告未针对同一原封样');
    }
    const record:Certificate={id:serial,item:item.definition.id,order:order.id,serial:report.seal,report:reportId,
        policy:order.policy.id,material:composite.material,weightMg:composite.weight,
        evidenceDigest:fingerprint({intake:item.intake,reports:composite.reports,basis:composite.basis,
            received:item.transfers.at(-1)}),issuedAt:at,issuedBy:actor.id,findingsBasis:composite.basis};
    save(state.certificates,record.id,record);
    item.certificate=record.id;
    item.status='certified';
    item.revision+=1;
    return record;
}

export function revoke(state:State,id:string,expected:number,reason:string,at:number) {
    const record=find(state.certificates,id,'certificate');
    const item=find(state.items,record.item,'item');
    assertVersion(item.revision,expected);
    if (record.revokedAt!==undefined||item.certificate!==id) {
        conflict('certificate_revoked','证书已撤销或不是当前证书');
    }
    if (openReinspections(state,record.item).length) {
        conflict('reinspection_open','复检未办结时不能整份撤证，须逐项核对后再处理');
    }
    record.revokedAt=at;
    record.revokeReason=reason;
    if (item.status==='certified') {
        item.status='held';
    }
    item.issue=reason;
    item.revision+=1;
    return record;
}

export function certificateView(state:State,id:string,actor:Actor) {
    const record=find(state.certificates,id,'certificate');
    const item=find(state.items,record.item,'item');
    authorization(state,item,actor);
    if (actor.role==='lab'&&state.reports[record.report].lab!==actor.id) {
        forbid('本证书使用另一机构的报告');
    }
    return {certificate:record,effective:record.revokedAt===undefined&&item.certificate===id,
        held:openHolds(state,record.item).length>0,status:item.status};
}

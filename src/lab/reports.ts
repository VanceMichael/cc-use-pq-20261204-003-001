import {
    assertVersion,compare,conflict,distinct,find,forbid,save,
    type Actor,type Finding,type Material,type Measure,type Report,type State,
} from '../model.js';
import { usablePhotos } from '../orders/intake.js';
import { noteReinspectionReport } from '../release/reinspection.js';

interface EvidenceInput {
    id:string;
    seal:string;
    measuredMg:number;
    measuredMinMg?:number;
    measuredMaxMg?:number;
    identifiedMaterial:Material;
    findings:Finding[];
    measure?:Measure;
}

export function submitReport(state:State,id:string,expected:number,data:EvidenceInput,actor:Actor,at:number) {
    const assigned=find(state.assignments,id,'assignment');
    const item=find(state.items,assigned.item,'item');
    const order=find(state.orders,item.order,'order');
    assertVersion(item.revision,expected);
    if (assigned.lab!==actor.id) {
        forbid('报告须由获指派机构提供');
    }
    if (assigned.state!=='working'||item.custodian!=='lab:'+actor.id||item.transfers.at(-1)!.at>at) {
        conflict('report_state','机构尚未领样或已提交报告');
    }
    if (item.intake?.seal!==data.seal) {
        conflict('seal_mismatch','检测报告的封条与入仓凭证不符');
    }
    if (Object.values(state.incidents).some(incident=>incident.assignment===id&&incident.state!=='closed')) {
        conflict('lab_incident','该次送检正在处理现场异常');
    }
    const unique=distinct(data.findings.map(r=>r.check),'duplicate_finding','检查项重复登记');
    const lab=find(state.labs,actor.id,'lab');
    let scope=order.policy.required;
    let priorReport:string|undefined;
    if (assigned.purpose==='reinspection') {
        const rein=assigned.reinspection?state.reinspections[assigned.reinspection]:undefined;
        if (!rein) {
            conflict('reinspection_basis','复检任务缺少受理记录');
        }
        scope=rein.scope;
        priorReport=rein.originalReport;
        if (data.measuredMinMg!==undefined&&data.measuredMaxMg!==undefined&&data.measuredMinMg>data.measuredMaxMg) {
            conflict('weight_range','实测重量范围上下限颠倒');
        }
    }
    if (unique.some(value=>!lab.checks.includes(value))) {
        forbid('超出机构登记的检测范围');
    }
    if (unique.some(value=>!scope.includes(value))) {
        conflict('report_scope','报告检查项超出该次委托范围');
    }
    for (const row of data.findings) {
        usablePhotos(row.photos,order.policy.evidencePerFinding);
    }
    const reasons:string[]=[];
    const byCheck=new Map(data.findings.map(row=>[row.check,row]));
    for (const check of scope) {
        const result=byCheck.get(check);
        if (!result) {
            reasons.push('missing:'+check);
        } else if (result.outcome!=='pass') {
            reasons.push(result.outcome+':'+check);
        }
    }
    const low=data.measuredMinMg??data.measuredMg;
    const high=data.measuredMaxMg??data.measuredMg;
    if (item.definition.material!==data.identifiedMaterial&&unique.includes('material')) {
        reasons.push('material_mismatch');
    }
    if (unique.includes('weight')&&
        (Math.abs(item.intake.weightMg-low)>order.policy.toleranceMg ||
        Math.abs(item.definition.weightMg-low)>order.policy.toleranceMg ||
        Math.abs(item.intake.weightMg-high)>order.policy.toleranceMg ||
        Math.abs(item.definition.weightMg-high)>order.policy.toleranceMg)) {
        reasons.push('weight_mismatch');
    }
    const report:Report={...data,item:assigned.item,assignment:id,lab:actor.id,at,
        conforms:!reasons.length,reasons};
    if (assigned.purpose==='reinspection'&&assigned.reinspection) {
        report.kind='reinspection';
        report.scope=scope;
        report.priorReport=priorReport;
        report.measuredMinMg=data.measuredMinMg;
        report.measuredMaxMg=data.measuredMaxMg;
        noteReinspectionReport(state,assigned.reinspection,report.id,at);
    }
    save(state.reports,report.id,report);
    assigned.state='completed';
    assigned.reported=report.id;
    assigned.closedAt=at;
    item.reports.push(report.id);
    item.status=report.conforms?'inspected':'held';
    item.issue=report.conforms?undefined:reasons.join(',');
    item.revision+=1;
    return report;
}


export function labDesk(state:State,id:string,at:number,includeClosed:boolean) {
    const lab=find(state.labs,id,'lab');
    const entries=Object.values(state.assignments).filter(row=>row.lab===lab.id)
        .filter(row=>includeClosed||['working','created'].includes(row.state))
        .sort((a,b)=>a.due-b.due||compare(a.id,b.id));
    return {lab:lab.id,limit:lab.limit,assignments:entries.map(row=>{
        const item=find(state.items,row.item,'item');
        return {id:row.id,item:row.item,material:item.definition.material,state:row.state,
            purpose:row.purpose??'inspection',seal:item.intake?.seal,overdue:row.due<=at&&['created','working'].includes(row.state),
            due:row.due,report:row.reported,revision:item.revision};
    })};
}

import assert from 'node:assert/strict';
import test from 'node:test';
import { findings,intake,labs,object,photo,system,today } from './support.js';

const weigh=(extra={})=>findings().map(row=>row.check==='weight'
    ?{...row,result:'复核称重',measure:{value:8198,unit:'mg'},...extra}:row);

test('复检受理排除原机构与同集团，并按原封样交给独立机构',async t=>{
    const app=await system(t);
    await app.defaults();
    await app.doIt('/labs',{...labs,id:'lab-same',group:'g1'});
    await app.doIt('/labs',{...labs,id:'lab-peer',group:'g2'});
    await app.order(['a']);
    await app.receive('a');
    await app.assign('a');
    await app.submit('a');
    const bad=await app.report('a',{measuredMg:8240,identifiedMaterial:'jade',findings:findings('appearance')});
    assert.equal(bad.conforms,false);
    await app.back('a');
    const request=await app.doIt('/items/a/reinspections',{id:'recheck',expected:6,reason:'材质结论有异议',
        checks:['material','weight','appearance']},{role:'merchant'});
    assert.deepEqual(request.scope,['material','weight','appearance']);
    assert.equal(request.state,'requested');
    assert.equal(request.originalLab,'lab-a');
    const duplicate=await app.call('/items/a/reinspections',{id:'again',expected:7,reason:'再来一次'},{role:'merchant',expect:409});
    assert.equal(duplicate.code,'reinspection_open');
    const options=await app.query('/reinspections/recheck/labs');
    const byLab=new Map(options.map((row:{lab:string;blockers:string[]})=>[row.lab,row.blockers]));
    assert.deepEqual(byLab.get('lab-a'),['original_lab_conflict']);
    assert.deepEqual(byLab.get('lab-same'),['original_lab_conflict']);
    assert.deepEqual(byLab.get('lab-peer'),[]);
    const noDesk=await app.call('/reinspections/recheck/accept',{assignment:'wrong',expected:7},{role:'merchant',expect:403});
    assert.equal(noDesk.code,'forbidden');
    const accepted=await app.doIt('/reinspections/recheck/accept',{assignment:'second-lab',expected:7});
    assert.equal(accepted.assignment.lab,'lab-peer');
    assert.equal(accepted.assignment.purpose,'reinspection');
    assert.equal(accepted.seal,'seal-a');
    const reused=await app.call('/reinspections/recheck/accept',{assignment:'another',expected:8},{expect:409});
    assert.equal(reused.code,'reinspection_state');
    const hand=await app.doIt('/assignments/second-lab/sample',{expected:8,seal:'seal-a',photos:[photo('re-out')]});
    assert.equal(hand.assignment.state,'working');
    const listed=await app.query('/reinspections?open=1');
    assert.equal(listed.reinspections[0].state,'sampled');
});

test('复检结果与原报告只差表示方式时仍按份保留，确认后可签发合并证书',async t=>{
    const app=await system(t);
    await app.defaults({second:true});
    await app.order(['a']);
    await app.receive('a');
    await app.assign('a');
    await app.submit('a');
    await app.report('a',{measuredMg:8201,findings:findings().map(row=>row.check==='material'
        ?{...row,result:'折射率与玉石一致'}:row.check==='weight'?{...row,result:'称重 8201mg'}:row)});
    await app.back('a');
    await app.certify('a');
    const request=await app.doIt('/items/a/reinspections',{id:'recheck',expected:7,reason:'核对材质与重量',
        checks:['material','weight']},{role:'merchant'});
    assert.equal(request.originalReport,'report-a');
    const accepted=await app.doIt('/reinspections/recheck/accept',{assignment:'peer-job',expected:8});
    await app.doIt('/assignments/peer-job/sample',{expected:9,seal:'seal-a',photos:[photo('re-out')]});
    const rein=await app.doIt('/assignments/peer-job/report',{id:'re-report',expected:10,seal:'seal-a',
        measuredMg:8199,identifiedMaterial:'jade',findings:[
            {check:'material',outcome:'pass',result:'分光结果与玉石一致',photos:[photo('re-m')]},
            {check:'weight',outcome:'pass',result:'复核称重 8199mg',photos:[photo('re-w')],measure:{value:8199,unit:'mg'}},
        ]},{role:'lab',actor:'lab-b'});
    assert.equal(rein.conforms,true);
    assert.deepEqual(rein.scope,['material','weight']);
    assert.equal(rein.priorReport,'report-a');
    await app.doIt('/assignments/peer-job/return',{expected:11,seal:'seal-a',photos:[photo('re-back')]},{role:'lab',actor:'lab-b'});
    const compare=await app.query('/reinspections/recheck/comparison');
    assert.deepEqual(compare.seals,{intake:'seal-a',original:'seal-a',reinspection:'seal-a',
        originalMatches:true,reinspectionMatches:true});
    assert.deepEqual(compare.scopes.reinspection,['material','weight']);
    assert.equal(compare.scopes.reinspectionWithinPolicy,true);
    const rows=new Map(compare.checks.map((row:{check:string})=>[row.check,row]));
    assert.equal((rows.get('material') as {relation:string}).relation,'representation');
    assert.equal((rows.get('weight') as {relation:string}).relation,'representation');
    assert.equal((rows.get('identity') as {relation:string;inScope:boolean}).relation,'identical');
    assert.equal((rows.get('identity') as {relation:string;inScope:boolean}).inScope,false);
    const reviewed=await app.doIt('/reinspections/recheck/review',{expected:12,decisions:[
        {check:'material',decision:'adopt',note:'两种表述指同一种玉石'},
        {check:'weight',decision:'adopt',note:'称重读数在容差内'}]});
    assert.deepEqual(reviewed.composite.unresolved,[]);
    assert.equal(reviewed.composite.conforming,true);
    assert.deepEqual(reviewed.reinspection.decisions.map((row:{check:string;decision:string})=>[row.check,row.decision]),
        [['material','adopt'],['weight','adopt']]);
    const concluded=await app.doIt('/reinspections/recheck/conclude',{expected:13,note:'两项均可采用复检结果'});
    assert.equal(concluded.state,'concluded');
    const release=await app.doIt('/reinspections/recheck/release-check',{expected:14,note:'按当前封样核对'});
    assert.equal(release.release.allowed,false);
    assert.deepEqual(release.release.reasons,['certificate_refresh_required']);
    const composite=await app.doIt('/items/a/certificate',{id:'cert-merged',report:'re-report',expected:15});
    assert.deepEqual(composite.findingsBasis,[{check:'identity',report:'report-a'},{check:'material',report:'re-report'},
        {check:'weight',report:'re-report'},{check:'appearance',report:'report-a'}]);
    assert.equal(composite.weightMg,8199);
    assert.equal((await app.query('/desk/reconcile')).ok,true);
});

test('不同实测范围先保留争议，采用后无关报告项仍可用',async t=>{
    const app=await system(t);
    await app.defaults({second:true});
    await app.order(['a']);
    await app.receive('a');
    await app.assign('a');
    await app.submit('a');
    await app.report('a',{measuredMg:8201,findings:findings()});
    await app.back('a');
    await app.certify('a');
    await app.doIt('/items/a/reinspections',{id:'recheck',expected:7,reason:'重量实测范围不符',checks:['weight']},{role:'merchant'});
    await app.doIt('/reinspections/recheck/accept',{assignment:'peer-job',expected:8});
    await app.doIt('/assignments/peer-job/sample',{expected:9,seal:'seal-a',photos:[photo('re-out')]});
    const rein=await app.doIt('/assignments/peer-job/report',{id:'re-report',expected:10,seal:'seal-a',
        measuredMg:8160,measuredMinMg:8155,measuredMaxMg:8165,identifiedMaterial:'jade',
        findings:[{check:'weight',outcome:'fail',result:'复称低于声明重量',photos:[photo('re-w')],
            measure:{min:8155,max:8165,unit:'mg'}}]},{role:'lab',actor:'lab-b'});
    assert.deepEqual(rein.reasons,['fail:weight','weight_mismatch']);
    await app.doIt('/assignments/peer-job/return',{expected:11,seal:'seal-a',photos:[photo('re-back')]},{role:'lab',actor:'lab-b'});
    const compare=await app.query('/reinspections/recheck/comparison');
    const weight=compare.checks.find((row:{check:string})=>row.check==='weight') as {relation:string};
    assert.equal(weight.relation,'conflicts');
    const identity=compare.checks.find((row:{check:string})=>row.check==='identity') as {relation:string;inScope:boolean};
    assert.equal(identity.inScope,false);
    assert.equal(identity.relation,'identical');
    const partial=await app.doIt('/reinspections/recheck/review',{expected:12,decisions:[
        {check:'weight',decision:'defer',note:'实测范围与称重方式不同，保留争议待核对'}]});
    assert.deepEqual(partial.composite.unresolved,['weight']);
    assert.equal(partial.composite.conforming,false);
    const keep=await app.query('/reinspections/recheck/comparison');
    assert.equal((keep.checks.find((row:{check:string})=>row.check==='identity') as {usable:boolean}).usable,true);
    assert.equal((keep.checks.find((row:{check:string})=>row.check==='weight') as {usable:boolean}).usable,false);
    const holdOpen=await app.doIt('/reinspections/recheck/conclude',{expected:13,note:'先保留争议与需核对的依据'});
    assert.equal(holdOpen.state,'concluded');
    const stuck=await app.query('/items/a');
    assert.equal(stuck.item.status,'held');
    const release=await app.doIt('/reinspections/recheck/release-check',{expected:14,note:'重量争议未决'});
    assert.equal(release.release.outcome,'verify');
    assert.deepEqual(release.release.reasons,['unresolved:weight']);
    assert.equal((await app.call('/waybills',{id:'stop',carrier:'truck',items:[app.piece('a',15)]},{expect:409})).code,'release_state');
});

test('复检办结不自动恢复发运，需按当前封样与独立冻结核对，已签收旧运单转为商家确认',async t=>{
    const app=await system(t);
    await app.defaults({second:true});
    await app.order(['a']);
    await app.receive('a');
    await app.assign('a');
    await app.submit('a');
    await app.report('a',{measuredMg:8240,findings:findings()});
    await app.back('a');
    const hold=await app.doIt('/items/a/holds',{id:'other-issue',expected:6,reason:'另有待核对的独立问题'});
    const request=await app.doIt('/items/a/reinspections',{id:'recheck',expected:7,reason:'重量异议',checks:['weight']},{role:'merchant'});
    assert.equal(request.certificate,undefined);
    const accepted=await app.doIt('/reinspections/recheck/accept',{assignment:'peer-job',expected:8});
    assert.equal(accepted.assignment.lab,'lab-b');
    await app.doIt('/assignments/peer-job/sample',{expected:9,seal:'seal-a',photos:[photo('re-out')]});
    await app.doIt('/assignments/peer-job/report',{id:'re-report',expected:10,seal:'seal-a',measuredMg:8201,
        identifiedMaterial:'jade',findings:[{check:'weight',outcome:'pass',result:'独立观察确认',photos:[photo('re-w')],
            measure:{value:8201,unit:'mg'}}]},{role:'lab',actor:'lab-b'});
    await app.doIt('/assignments/peer-job/return',{expected:11,seal:'seal-a',photos:[photo('re-back')]},{role:'lab',actor:'lab-b'});
    const reviewed=await app.doIt('/reinspections/recheck/review',{expected:12,decisions:[
        {check:'weight',decision:'adopt',note:'复称值在容差内'}]});
    assert.equal(reviewed.composite.conforming,true);
    const cleared=await app.doIt('/reinspections/recheck/conclude',{expected:13,note:'重量项以复检为准'});
    assert.equal(cleared.state,'concluded');
    const unresolvedHold=await app.doIt('/holds/other-issue/resolve',{expected:14,resolution:'误报'});
    assert.equal(unresolvedHold.resolvedAt,today);
    const release=await app.doIt('/reinspections/recheck/release-check',{expected:15,note:'核对独立冻结已解除'});
    assert.equal(release.release.outcome,'release');
    assert.equal(release.release.allowed,true);
    assert.equal(release.release.basis.seal,'seal-a');
    const cert=await app.doIt('/items/a/certificate',{id:'cert-merged',report:'re-report',expected:16});
    assert.deepEqual(cert.findingsBasis.map((row:{check:string;report:string})=>[row.check,row.report]),
        [['identity','report-a'],['material','report-a'],['weight','re-report'],['appearance','report-a']]);
    const shipped=await app.doIt('/waybills',{id:'fresh',carrier:'truck',items:[app.piece('a',17)]});
    assert.deepEqual(shipped.items,['a']);
    assert.equal((await app.query('/desk/operations')).results.length,0);
});

test('已签收运单保留原证件，复检办结后登记商家换证确认且旧单不可复用',async t=>{
    const app=await system(t);
    await app.defaults({second:true});
    await app.order(['a']);
    await app.ready('a');
    await app.doIt('/waybills',{id:'old',carrier:'truck',items:[app.piece('a')]});
    await app.doIt('/waybills/old/accept',{seals:['seal-a']},{role:'carrier'});
    await app.doIt('/waybills/old/deliver',{id:'sent',recipient:'buyer',seals:['seal-a']},{role:'carrier'});
    app.set(today+4);
    const request=await app.doIt('/items/a/reinspections',{id:'recheck',expected:8,reason:'商家要求换证核对',checks:['material']},{role:'merchant'});
    assert.equal(request.state,'requested');
    const refused=await app.call('/reinspections/recheck/accept',{assignment:'peer-job',expected:9},{expect:409});
    assert.equal(refused.code,'reinspection_delivered');
    const confirm=await app.doIt('/reinspections/recheck/confirm',{expected:9,choice:'replace_certificate',
        note:'商家确认后续换证核对'},{role:'merchant'});
    assert.equal(confirm.state,'concluded');
    assert.equal(confirm.confirmation,'replace_certificate');
    assert.equal(confirm.release.outcome,'merchant_confirmation');
    assert.equal(confirm.release.allowed,false);
    const proof=await app.query('/waybills/old/proof');
    assert.deepEqual(proof.waybill.certificates,['cert-a']);
    assert.equal(proof.delivery.id,'sent');
    assert.deepEqual(proof.pieces[0].issues,[]);
    const second=await app.call('/reinspections/recheck/confirm',{expected:10,choice:'replace_certificate',note:'再确认'},{role:'merchant',expect:409});
    assert.equal(second.code,'confirmation_sent');
    const health=await app.query('/desk/orders/sale/status');
    assert.equal(health.complete,true);
    assert.deepEqual(health.delivered,['a']);
});

test('只做重量复检时原材质与外观证据仍支撑合并判断',async t=>{
    const app=await system(t);
    await app.defaults({second:true});
    await app.order(['a']);
    await app.receive('a');
    await app.assign('a');
    await app.submit('a');
    await app.report('a',{measuredMg:8300,findings:findings()});
    await app.back('a');
    await app.doIt('/items/a/reinspections',{id:'recheck',expected:6,reason:'仅重量有异议',checks:['weight']},{role:'merchant'});
    await app.doIt('/reinspections/recheck/accept',{assignment:'peer-job',expected:7});
    await app.doIt('/assignments/peer-job/sample',{expected:8,seal:'seal-a',photos:[photo('re-out')]});
    await app.doIt('/assignments/peer-job/report',{id:'re-report',expected:9,seal:'seal-a',measuredMg:8200,
        identifiedMaterial:'jade',findings:[{check:'weight',outcome:'pass',result:'复称与声明一致',photos:[photo('re-w')],measure:{value:8198,unit:'mg'}}]},{role:'lab',actor:'lab-b'});
    await app.doIt('/assignments/peer-job/return',{expected:10,seal:'seal-a',photos:[photo('re-back')]},{role:'lab',actor:'lab-b'});
    const reviewed=await app.doIt('/reinspections/recheck/review',{expected:11,decisions:[
        {check:'weight',decision:'adopt',note:'重量落在容差内'}]});
    const rows=new Map(reviewed.composite.rows.map((row:{check:string})=>[row.check,row]));
    assert.equal((rows.get('material') as {source:string;resolved:boolean;outcome:string}).source,'original');
    assert.equal((rows.get('material') as {source:string;resolved:boolean;outcome:string}).resolved,true);
    assert.equal((rows.get('material') as {source:string;resolved:boolean;outcome:string}).outcome,'pass');
    assert.equal((rows.get('appearance') as {source:string}).source,'original');
    assert.equal((rows.get('weight') as {source:string;outcome:string}).source,'reinspection');
    assert.equal(reviewed.composite.conforming,true);
    const concluded=await app.doIt('/reinspections/recheck/conclude',{expected:12,note:'仅采用重量复检'});
    assert.equal(concluded.state,'concluded');
    const release=await app.doIt('/reinspections/recheck/release-check',{expected:13,note:'按原封样核对'});
    assert.equal(release.release.outcome,'release');
    const cert=await app.doIt('/items/a/certificate',{id:'cert-new',report:'re-report',expected:14});
    assert.deepEqual(cert.findingsBasis,[{check:'identity',report:'report-a'},{check:'material',report:'report-a'},
        {check:'weight',report:'re-report'},{check:'appearance',report:'report-a'}]);
    assert.equal(cert.material,'jade');
    assert.equal(cert.weightMg,8200);
});

test('复检期间不能整份撤证，也不允许借用复检取消独立冻结',async t=>{
    const app=await system(t);
    await app.defaults({second:true});
    await app.order(['a']);
    await app.ready('a');
    const hold=await app.doIt('/items/a/holds',{id:'dispute',expected:7,reason:'另一个独立问题'});
    assert.equal(hold.id,'dispute');
    const request=await app.doIt('/items/a/reinspections',{id:'recheck',expected:8,reason:'重量异议',checks:['weight']},{role:'merchant'});
    assert.equal(request.certificate,'cert-a');
    const earlyRevoke=await app.call('/certificates/cert-a/revoke',{expected:9,reason:'复检期间直接撤销'},{expect:409});
    assert.equal(earlyRevoke.code,'reinspection_open');
    const accepted=await app.doIt('/reinspections/recheck/accept',{assignment:'peer-job',expected:9});
    assert.equal(accepted.assignment.lab,'lab-b');
    const holds=await app.query('/items/a');
    assert.equal(holds.holds.filter((row:{resolvedAt?:number})=>row.resolvedAt===undefined).length,1);
    assert.equal((await app.call('/holds/dispute/resolve',{expected:10,resolution:'复检处理'},{role:'merchant',expect:403})).code,'forbidden');
    await app.doIt('/assignments/peer-job/sample',{expected:10,seal:'seal-a',photos:[photo('re-out')]});
    const wrong=await app.call('/assignments/peer-job/report',{id:'re-report',expected:11,seal:'seal-a',measuredMg:8200,
        identifiedMaterial:'jade',findings:[{check:'material',outcome:'pass',result:'超范围',photos:[photo('re-m')]}]},
        {role:'lab',actor:'lab-b',expect:409});
    assert.equal(wrong.code,'report_scope');
});

test('承运中尚未接货时不能凭旧出库单复检，办结后按当前交接重新核对',async t=>{
    const app=await system(t);
    await app.defaults({second:true});
    await app.order(['a']);
    await app.ready('a');
    await app.doIt('/waybills',{id:'onroad',carrier:'truck',items:[app.piece('a')]});
    const request=await app.doIt('/items/a/reinspections',{id:'recheck',expected:8,reason:'称重异议',checks:['weight']},{role:'merchant'});
    assert.equal(request.certificate,'cert-a');
    const stale=await app.call('/reinspections/recheck/accept',{assignment:'peer-job',expected:9},{expect:409});
    assert.equal(stale.code,'reinspection_custody');
    const badAccept=await app.call('/waybills/onroad/accept',{seals:['seal-a']},{role:'carrier',expect:409});
    assert.equal(badAccept.code,'reinspection_open');
    const rejected=await app.doIt('/waybills/onroad/reject',{reason:'待柜台核对复检',items:[app.piece('a',9)]},{role:'carrier'});
    assert.equal(rejected.waybill.rejectedAt,today);
    const back=await app.query('/items/a');
    assert.equal(back.item.custodian,'desk');
    assert.equal(back.item.certificate,'cert-a');
    const accepted=await app.doIt('/reinspections/recheck/accept',{assignment:'peer-job',expected:10});
    assert.equal(accepted.assignment.lab,'lab-b');
    await app.doIt('/assignments/peer-job/sample',{expected:11,seal:'seal-a',photos:[photo('re-out')]});
    await app.doIt('/assignments/peer-job/report',{id:'re-report',expected:12,seal:'seal-a',measuredMg:8201,
        identifiedMaterial:'jade',findings:[{check:'weight',outcome:'pass',result:'独立观察确认',photos:[photo('re-w')],
            measure:{value:8201,unit:'mg'}}]},{role:'lab',actor:'lab-b'});
    await app.doIt('/assignments/peer-job/return',{expected:13,seal:'seal-a',photos:[photo('re-back')]},{role:'lab',actor:'lab-b'});
    await app.doIt('/reinspections/recheck/review',{expected:14,decisions:[
        {check:'weight',decision:'adopt',note:'复称一致'}]});
    await app.doIt('/reinspections/recheck/conclude',{expected:15,note:'重量项确认'});
    const release=await app.doIt('/reinspections/recheck/release-check',{expected:16,note:'旧出库单已拒收退交'});
    assert.equal(release.release.outcome,'release');
    assert.deepEqual(release.release.basis.waybills,[]);
    assert.equal(release.release.basis.custodian,'desk');
    const shipped=await app.doIt('/waybills',{id:'fresh',carrier:'truck',items:[app.piece('a',17)]});
    assert.deepEqual(shipped.certificates,['cert-a']);
    const reused=await app.call('/waybills/onroad/accept',{seals:['seal-a']},{role:'carrier',expect:409});
    assert.equal(reused.code,'waybill_state');
});

test('受理后未领样可撤销，原证书继续有效，独立在办问题另行处理',async t=>{
    const app=await system(t);
    await app.defaults({second:true});
    await app.order(['a']);
    await app.ready('a');
    const request=await app.doIt('/items/a/reinspections',{id:'recheck',expected:7,reason:'核对重量',checks:['weight']},{role:'merchant'});
    assert.equal(request.priorStatus,'certified');
    const accepted=await app.doIt('/reinspections/recheck/accept',{assignment:'peer-job',expected:8});
    assert.equal(accepted.assignment.lab,'lab-b');
    const withdrawn=await app.doIt('/assignments/peer-job/cancel',{expected:9});
    assert.equal(withdrawn.item.status,'certified');
    assert.equal(withdrawn.reinspection.state,'requested');
    assert.equal((await app.query('/certificates/cert-a')).effective,true);
    const again=await app.doIt('/reinspections/recheck/accept',{assignment:'peer-two',expected:10});
    assert.equal(again.assignment.lab,'lab-b');
    assert.equal((await app.query('/items/a')).item.status,'assigned');
});

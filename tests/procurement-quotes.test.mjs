import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zipSync, unzipSync, strToU8 } from 'fflate';
import { quoteVerdict } from '../backend/procurement-quote-result.mjs';

test('classifies a supplier row from explicit eligibility or sample unit price', () => {
  for (const raw of ['非6.8件：侧孔超出加工范围','不符合6.8打样','此零件不能参与活动','检测：NG','NG: 孔深超限','基础价待出 · 活动单价 ¥19.00']) assert.equal(quoteVerdict(raw),'issue',raw);
  for (const raw of ['符合6.8元打样','6.8元活动件','活动单价 ￥6.80']) assert.equal(quoteVerdict(raw),'pass',raw);
  for (const raw of ['数量 6 / 8 件','长 6.8 mm','总价：¥68.00','6.8起打样','报价中','材料费 ¥6.8']) assert.equal(quoteVerdict(raw),'pending',raw);
});

test('mixed STEP approval, supplier return, revision, re-approval and exact warehouse delivery', async t => {
  const folder=await mkdtemp(join(tmpdir(),'gitpolar-quote-test-'));
  const child=fork(new URL('./procurement-fixture.mjs',import.meta.url),[],{silent:true,windowsHide:true,execArgv:[],env:{...process.env,DATA_DIR:folder,FEISHU_APP_ID:'',FEISHU_APP_SECRET:''}});
  child.stdout.resume();child.stderr.resume();const exited=once(child,'exit');
  t.after(async()=>{if(child.connected)child.send('stop');await exited;await rm(folder,{recursive:true,force:true});});
  const origin=await Promise.race([once(child,'message').then(([url])=>url),exited.then(()=>{throw new Error('Fixture exited');})]);
  async function http(who,path,method='GET',data,expected=200) {
    const raw=data instanceof Uint8Array;
    const response=await fetch(origin+path,{method,headers:{Origin:origin,...(who?{Cookie:who}:{}),...(data&&!raw?{'Content-Type':'application/json'}:{})},body:data===undefined?undefined:raw?data:JSON.stringify(data)});
    const result=response.headers.get('content-type')?.includes('json')?await response.json():new Uint8Array(await response.arrayBuffer());
    assert.equal(response.status,expected,path+' '+JSON.stringify(result).slice(0,1000));return {result,cookie:response.headers.get('set-cookie')?.split(';')[0]};
  }
  const pc=async(who,path,...args)=>(await http(who,'/api/procurement'+path,...args)).result;
  const password='sampling-workflow-fixture';const pm=(await http(null,'/api/setup','POST',{username:'quotetest',name:'项管',password},201)).cookie;
  const current=(await pc(pm,'/meta')).procurementChief!==undefined;
  async function user(name,role){
    const {user}= (await http(pm,'/api/users','POST',{username:name,name,role:'writer',password},201)).result;
    if(current && role==='buyer')await pc(pm,'/chief','PUT',{userId:user.id});
    else await pc(pm,'/assignments','PUT',{userId:user.id,teamId:'mechanical',role});
    return (await http(null,'/api/login','POST',{username:name,password})).cookie;
  }
  const member=await user('worker','member'),lead=await user('reviewer','lead'),buyer=await user('buyer','buyer'),other=await user('other','member');
  const archive=zipSync({'图纸/铝方管加工/方管.step':strToU8('tube-model'),'图纸/FR4/玻纤.stp':strToU8('glass-model'),'图纸/碳板/支撑.step':strToU8('carbon-model'),'图纸/CNC 机加工/支撑.step':strToU8('cnc-model')});
  const parsed=await pc(member,'/imports?name=BOM.zip','POST',archive,201);assert.equal(parsed.items.length,4);
  const pick=(arr,name)=>arr.find(row=>(row.category||row.process)===name);
  const tube=pick(parsed.items,'铝方管'),glass=pick(parsed.items,current?'玻璃纤维':'玻纤板');assert.ok(tube.fileId&&glass.fileId);
  const tap={meshIndex:0,faceIndex:1,thread:'M4',through:true,depthMm:null,point:[1,2,3]};tube.quantity=7;
  const plainHole={meshIndex:0,faceIndex:3,point:[4,5,6]};
  const autoTap={meshIndex:0,faceIndex:6,point:[7,8,9],thread:'M4',depthMode:'supplier'};
  // 只有 CNC 件才能攻丝：碳纤维板和铝方管标注攻丝孔位必须被后端拒绝（400）
  await pc(member,'/requests','POST',{teamId:'mechanical',title:'禁止碳板攻丝',items:[{...pick(parsed.items,current?'碳纤维':'碳板'),threads:[autoTap]}]},400);
  await pc(member,'/requests','POST',{teamId:'mechanical',title:'禁止方管攻丝',items:[{...tube,threads:[tap]}]},400);
  const cncInput=pick(parsed.items,current?'CNC':'cnc');
  cncInput.plainHoles=[plainHole];
  cncInput.threads=[autoTap];
  const req=(await pc(member,'/requests','POST',{teamId:'mechanical',title:'试制',items:parsed.items},201)).request;
  const action=(who,id,action,extra={},status=200)=>pc(who,'/requests/'+id+'/actions','POST',{action,...extra},status);
  const detail=async(who,id)=>(await pc(who,'/requests/'+id)).request;
  const aluminum=pick(req.items,'铝方管');assert.equal(aluminum.quantity,7);assert.deepEqual(aluminum.threads,[]);
  const carbon=pick(req.items,current?'碳纤维':'碳板'),cnc=pick(req.items,current?'CNC':'cnc');
  assert.deepEqual(cnc.plainHoles,[plainHole]);
  assert.deepEqual(cnc.threads,[autoTap]);
  assert.deepEqual(carbon.threads,[]);
  const up=async(bytes)=>(await pc(member,'/files?name=revision.step','POST',strToU8(bytes),201)).file.id;
  const createQuote=(who,ids,status=201)=>pc(who,'/quotes','POST',{itemIds:ids},status);
  await createQuote(buyer,[cnc.id],409);await action(member,req.id,'submit');await action(lead,req.id,'approve');
  await createQuote(member,[cnc.id],403);await createQuote(buyer,[cnc.id,aluminum.id],409);
  const {batch}=await createQuote(buyer,[cnc.id,carbon.id]);assert.equal(new Set(batch.lines.map(row=>row.deliveryName)).size,2);
  await createQuote(buyer,[cnc.id],409);await pc(member,'/quotes/'+batch.id,'GET',undefined,403);
  const entries=unzipSync(await pc(buyer,'/quotes/'+batch.id+'/package'));assert.ok(Object.keys(entries).includes('BOM.csv'));const bom=Buffer.from(entries['BOM.csv']).toString('utf8');assert.match(bom,/不攻丝孔位/);assert.match(bom,/supplier/);assert.deepEqual(batch.lines.find(r=>r.id===cnc.id).plainHoles,[plainHole]);assert.deepEqual(batch.lines.find(r=>r.id===cnc.id).threads,[autoTap]);assert.deepEqual(batch.lines.find(r=>r.id===carbon.id).threads,[]);assert.equal(Object.keys(entries).filter(name=>name.startsWith('STEP/')).length,2);
  const extension=unzipSync(await pc(buyer,'/quote-bridge'));assert.ok(extension['bridge.js']);assert.ok(Buffer.from(extension['origin.js']).toString().includes(origin));
  const order=(id,status)=>action(buyer,id,current?'chiefApprove':'order',{orderReference:'QA-order'},status);
  await order(req.id,409);
  const result=(lines,expected=200)=>pc(buyer,'/quotes/'+batch.id+'/results','POST',{returnIssues:true,results:lines},expected);
  await result([{itemId:carbon.id,expectedState:'pending',activityPrice:'6.80'},{itemId:'bad',expectedState:'pending',verdict:'pass'}],400);
  assert.ok((await pc(buyer,'/quotes/'+batch.id)).batch.lines.every(line=>line.state==='pending'));
  const receipt=[{itemId:cnc.id,expectedState:'pending',reason:'非6.8件：侧孔需要修改'},{itemId:carbon.id,expectedState:'pending',activityPrice:'6.80'}];
  const returned=(await result(receipt)).batch.lines.find(row=>row.id===cnc.id);assert.equal(returned.state,'returned');await result(receipt,409);
  const original=await detail(member,req.id);assert.equal(original.activeItemCount,3);assert.equal(original.items.find(row=>row.id===cnc.id).fileId,cnc.fileId);
  const revision=await detail(member,returned.revisionId);assert.equal(revision.items.length,1);assert.deepEqual(revision.items[0].plainHoles,[plainHole]);assert.equal(revision.revisionOf.requestId,req.id);assert.match(revision.revisionOf.reason,/侧孔/);
  await pc(other,'/requests/'+revision.id,'GET',undefined,404);await action(member,revision.id,'submit',{},400);
  await order(req.id);
  if(current){
    const queue=(await http(buyer,'/api/warehouse')).result.pending;
    assert.ok(queue.some(r=>r.id===carbon.id));assert.ok(!queue.some(r=>r.id===cnc.id));assert.equal(queue.length,3);
    const {receivePhoto}=await import('./warehouse-photo-fixture.mjs');for(const row of queue)assert.equal((await receivePhoto({origin},buyer,row.id,'A01')).status,201);
    assert.equal((await detail(member,req.id)).state,'stocked');
  } else {await action(member,req.id,'receive');await action(pm,req.id,'stock',{location:'A01'});assert.equal((await pc(pm,'/inventory')).receipts.length,3);}
  const v2=await up('revision two'),v3=await up('revision three');
  async function revise(id,note) {await pc(member,'/requests/'+revision.id,'PATCH',{notes:note,items:[{...revision.items[0],fileId:id,quantity:3,threads:[tap]}]});await action(member,revision.id,'submit');}
  await revise(v2,'修改侧孔后重新选定 M4 攻丝');await action(lead,revision.id,'reject',{note:'补深度'});await revise(v3,'补齐深度');await action(lead,revision.id,'approve');
  const fixed=await detail(buyer,revision.id);assert.equal(fixed.revisions.length,2);assert.equal(fixed.revisions[0].fileId,v2);assert.deepEqual(fixed.revisions[0].snapshot.plainHoles,[plainHole]);assert.deepEqual(fixed.items[0].plainHoles,[plainHole]);assert.equal(fixed.items[0].fileId,v3);assert.equal(fixed.items[0].id,revision.items[0].id);
  assert.equal(Buffer.from(await pc(buyer,'/files/'+v2)).toString(),'revision two');await pc(other,'/files/'+v2,'GET',undefined,404);
  const second=(await createQuote(buyer,[fixed.items[0].id])).batch;assert.equal(second.lines[0].fileId,v3);
  assert.equal((await detail(member,req.id)).items.find(row=>row.id===cnc.id).revisionState,'approved');
});

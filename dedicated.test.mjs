import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {Readable} from 'node:stream';
import {createService} from './server.mjs';

async function fixture(t){
  let time=Date.now();const children=[];
  const service=createService({authLimit:100,clock:()=>time,dedicated:{executable:process.execPath,project:process.cwd(),address:'127.0.0.1',firstPort:7002,spawnProcess:(_file,_args,options)=>{const child=new EventEmitter();child.stdout=new EventEmitter();child.stderr=new EventEmitter();child.env=options.env;child.kill=()=>child.emit('exit',0);children.push(child);return child;}}});
  await new Promise(r=>service.server.listen(0,'127.0.0.1',r));t.after(()=>service.close());
  const base=`http://127.0.0.1:${service.server.address().port}`;
  const api=async(account,path,data={},expected=200,extra={})=>{const r=await fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json',...(account?{Authorization:`Bearer ${account.token}`}:{...extra})},body:JSON.stringify(data)});const d=await r.json();assert.equal(r.status,expected,JSON.stringify(d));return d;};
  const register=username=>api(null,'/v1/auth/register',{username,password:'dedicated-test-password'});
  const captain=await register('dedicated_captain'),friend=await register('dedicated_friend');
  const party=(await api(captain,'/v1/parties/create',{version:'1.5.5'})).party;await api(friend,'/v1/parties/join',{code:party.code});
  const match=(await api(captain,'/v1/matchmaking/join',{version:'1.5.5'})).match;
  time+=60000;await api(captain,'/v1/presence');assert.equal(children.length,1);
  const child=children[0];
  const worker=(action,data={},expected=200,key=child.env.MLP_WORKER_KEY)=>api(null,'/internal/match',{action,match_id:match.id,...data},expected,{'X-MLP-Worker':key});
  await worker('listening');
  async function playing(){for(const account of [captain,friend])await api(account,'/v1/matchmaking/ready');await worker('start');}
  return {api,worker,register,playing,captain,friend,match,service,child,advance:seconds=>{time+=seconds*1000;}};
}

test('hockey uses the shared account service, a separate ten-skater queue and a hockey worker',async t=>{
  const f=await fixture(t);
  const hockey=await f.register('hockey_captain');
  const party=(await f.api(hockey,'/v1/parties/create',{mode:'hockey',version:'1.6.2-hockey'})).party;
  assert.equal(party.mode,'hockey');assert.equal(party.max,5);
  const match=(await f.api(hockey,'/v1/matchmaking/join',{version:'1.6.2-hockey'})).match;
  assert.notEqual(match.id,f.match.id);assert.equal(match.mode,'hockey');assert.equal(match.max,10);assert.equal(match.bots,9);
  await f.playing();await f.worker('finish');
  f.advance(30);await f.api(hockey,'/v1/presence');f.advance(31);await f.api(hockey,'/v1/presence');
  const worker=[...f.service.pool.workers.values()][0];
  assert.ok(worker);assert.equal(worker.child.env.MLP_MATCH_MODE,'hockey');
});

test('dedicated identity uses one-use account-bound receipts, and clients cannot publish or start matches',async t=>{
  const f=await fixture(t);
  assert.equal(f.match.dedicated,true);assert.equal(f.match.host_id,'dedicated');
  await f.api(f.captain,'/v1/matchmaking/route',{port:7003},403);
  await f.api(f.captain,'/v1/matchmaking/start',{},403);
  await f.worker('state',{},403,'invalid');
  const ticket=(await f.api(f.friend,'/v1/tickets')).ticket;
  const proof=await f.worker('verify',{ticket});
  assert.equal(proof.user.id,f.friend.user.id);
  await f.worker('verify',{ticket},403);
  await f.api(f.captain,'/v1/dedicated/verify-server',{receipt:proof.receipt},403);
  assert.equal((await f.api(f.friend,'/v1/dedicated/verify-server',{receipt:proof.receipt})).verified,true);
  await f.api(f.friend,'/v1/dedicated/verify-server',{receipt:proof.receipt},403);
});

test('a party captain leaving does not end a dedicated match and the remaining friend becomes party leader',async t=>{
  const f=await fixture(t);await f.playing();
  await f.api(f.captain,'/v1/parties/leave');
  const state=await f.api(f.friend,'/v1/presence');
  assert.equal(state.match.id,f.match.id);assert.equal(state.match.phase,'playing');
  assert.equal(state.match.members.length,1);assert.equal(state.party.host_id,f.friend.user.id);
  assert.equal(f.service.pool.workers.size,1);
});

test('one disconnected party member does not remove their connected friends; worker failure returns parties safely',async t=>{
  const f=await fixture(t);await f.playing();
  await f.api(f.captain,'/v1/matchmaking/fail');
  const state=await f.api(f.friend,'/v1/presence');assert.equal(state.match.members.length,1);assert.equal(state.match.id,f.match.id);
  await f.api(f.captain,'/v1/matchmaking/join',{version:'1.5.5'},409);
  await f.api(f.captain,'/v1/parties/leave');
  assert.equal((await f.api(f.friend,'/v1/presence')).match.id,f.match.id);
  f.child.emit('exit',1);
  const after=await f.api(f.friend,'/v1/presence');assert.equal(after.match,null);assert.equal(after.party.members.length,1);assert.equal(f.service.pool.workers.size,0);
});

test('one-slot dedicated capacity queues another match and frees the slot after completion',async t=>{
  const f=await fixture(t);await f.playing();
  const waiting=await f.register('waiting_player');await f.api(waiting,'/v1/parties/create',{version:'1.5.5'});
  const next=(await f.api(waiting,'/v1/matchmaking/join',{version:'1.5.5'})).match;
  await f.api(f.captain,'/v1/presence');await f.api(f.friend,'/v1/presence');
  f.advance(60);
  const queued=(await f.api(waiting,'/v1/presence')).match;
  assert.equal(queued.phase,'searching');assert.equal(queued.port,0);assert.equal(f.service.pool.workers.size,1);
  await f.worker('finish');await f.api(waiting,'/v1/presence');
  const connecting=(await f.api(waiting,'/v1/presence')).match;
  assert.equal(connecting.id,next.id);assert.equal(connecting.phase,'connecting');assert.equal(f.service.pool.workers.size,1);
});

test('an existing party can use the new game patch without losing its members',async t=>{
  const f=await fixture(t);
  await f.worker('finish');
  f.service.db.prepare('UPDATE parties SET version=?').run('1.3.0');
  await f.api(f.friend,'/v1/presence');
  const updated=await f.api(f.captain,'/v1/matchmaking/join',{version:'1.5.5'});
  assert.equal(updated.party.version,'1.5.5');
  assert.equal(updated.party.members.length,2);
  assert.equal(updated.match.members.length,2);
});


test('football has six-player parties, twelve-player matches, isolated queues and football workers',async t=>{
  const f=await fixture(t),football=await f.register('football_captain');
  const party=(await f.api(football,'/v1/parties/create',{mode:'football',version:'1.7.2-football'})).party;
  assert.equal(party.mode,'football'); assert.equal(party.max,6);
  for(let i=0;i<5;i++){
    const friend=await f.register('football_friend_'+i);
    await f.api(friend,'/v1/parties/join',{code:party.code});
  }
  const extra=await f.register('football_extra');
  await f.api(extra,'/v1/parties/join',{code:party.code},409);
  await f.api(football,'/v1/matchmaking/join',{version:'1.6.2-hockey'},409);
  await f.api(football,'/v1/matchmaking/join',{version:'1.7.1-football'},409);
  const match=(await f.api(football,'/v1/matchmaking/join',{version:'1.7.2-football'})).match;
  assert.notEqual(match.id,f.match.id); assert.equal(match.mode,'football'); assert.equal(match.max,12); assert.equal(match.bots,6);
  await f.playing(); await f.worker('finish');
  f.advance(30); await f.api(football,'/v1/presence'); f.advance(31); await f.api(football,'/v1/presence');
  const worker=[...f.service.pool.workers.values()][0];
  assert.ok(worker); assert.equal(worker.child.env.MLP_MATCH_MODE,'football');
});

test('private minigames start a dedicated worker immediately for the party alone',async t=>{
  const service=createService({authLimit:100,dedicated:{
    executable:process.execPath,project:process.cwd(),address:'127.0.0.1',firstPort:7002,
    spawnProcess:(_file,_args,options)=>{
      const child=new EventEmitter();
      child.stdout=new EventEmitter();child.stderr=new EventEmitter();child.env=options.env;
      child.kill=()=>child.emit('exit',0);
      return child;
    }
  }});
  await new Promise(resolve=>service.server.listen(0,'127.0.0.1',resolve));
  t.after(()=>service.close());
  async function request(path,data={},account=null,status=200,headers={}){
    const req=Readable.from([Buffer.from(JSON.stringify(data))]);
    Object.assign(req,{method:'POST',url:path,socket:{remoteAddress:'127.0.0.1'},
      headers:{...headers,...(account?{authorization:'Bearer '+account.token}:{})}});
    return new Promise((resolve,reject)=>{
      service.server.emit('request',req,{writeHead(actual){
        return {end(body){
          try { assert.equal(actual,status,body);resolve(JSON.parse(body)); }
          catch(error){reject(error);}
        }};
      }});
    });
  }
  const register=username=>request('/v1/auth/register',{username,password:'private-minigames-password'});
  const leader=await register('arcade_leader');
  const friend=await register('arcade_friend');
  const extra=await register('arcade_extra');
  const version='1.9.0-minigames';
  const {party}=await request('/v1/parties/create',{mode:'minigames',version},leader);
  assert.equal(party.max,8);
  for(const member of [friend,extra])await request('/v1/parties/join',{code:party.code},member);
  const start='/v1/parties/minigame/start';
  await request(start,{version,minigame:'fighting',slots:4},friend,403);
  await request(start,{version,minigame:'basketball',slots:2},leader,409);
  await request('/v1/matchmaking/join',{version},leader,409);
  const {match}=await request(start,{version,minigame:'dash',slots:5},leader);
  assert.equal(match.phase,'connecting');
  assert.equal(match.bots,2);
  assert.deepEqual(new Set(match.members.map(member=>member.id)),new Set([leader.user.id,friend.user.id,extra.user.id]));
  assert.equal((await request(start,{version,minigame:'dash',slots:5},leader)).match.id,match.id);
  const worker=service.pool.workers.get(match.id);
  assert.equal(worker.child.env.MLP_MATCH_MODE,'minigames');
  const workerRequest=(action,data={},status=200)=>request('/internal/match',{match_id:match.id,action,...data},null,status,{'x-mlp-worker':worker.key});
  await workerRequest('listening');
  for(const member of [leader,friend,extra]){
    const {ticket}=await request('/v1/tickets',{},member);
    assert.equal((await workerRequest('verify',{ticket})).user.id,member.user.id);
    await request('/v1/matchmaking/ready',{},member);
  }
  assert.equal((await workerRequest('start')).match.phase,'playing');
  const reconnect=await request('/v1/tickets',{},friend);
  assert.equal((await workerRequest('verify',{ticket:reconnect.ticket})).user.id,friend.user.id);
  const left=await request('/v1/parties/minigame/leave',{},leader);
  assert.equal(left.party.id,party.id);
  assert.equal(left.match,null);
  const running=(await workerRequest('state')).match;
  assert.equal(running.members.length,2);
  assert.notEqual(running.round_leader_id,leader.user.id);
  await workerRequest('finish');
  const back=await request('/v1/presence',{},friend);
  assert.equal(back.party.id,party.id);
  assert.equal(back.match,null);
});

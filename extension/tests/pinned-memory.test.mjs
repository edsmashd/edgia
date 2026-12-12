import test from 'node:test';
import assert from 'node:assert/strict';
import { canWakePinned, runControlledPinnedPreloadQueue } from '../background/service-worker.js';

test('require both RAM and commit headroom, with recovery margin', () => {
  for (const v of [null, {}, {ramMiB: 30000, commitMiB: 1000}, {ramMiB: 9000, commitMiB: 20000}]) {
    assert.equal(canWakePinned(v), false);
  }
  const middle = {ramMiB: 11000, commitMiB: 7000};
  assert.equal(canWakePinned(middle), true);
  assert.equal(canWakePinned(middle, true), false);
  assert.equal(canWakePinned({ramMiB: 12288, commitMiB: 8192}, true), true);
});

test('pressure delays a wake, recovery rechecks the tab and each next page', async () => {
  const pinned = {pinned:true, discarded:true, active:false, url:'https://example.com/'};
  const tabs = [{...pinned,id:1}, {...pinned,id:2}, {...pinned,id:3,active:true},
    {...pinned,id:4,incognito:true}, {...pinned,id:5,pinned:false}, {...pinned,id:6,discarded:false,status:'complete'}];
  const mem = {ramMiB:16000,commitMiB:2000};
  const calls = [], alarms = [], state = {};
  let onSample;
  globalThis.chrome = {
    runtime: {sendNativeMessage: async (_, req) => {
      assert.equal(req.op, 'memory.status');
      onSample?.();
      return {ok:true,data:{...mem}};
    }},
    storage: {session:{get:async()=>state,set:async obj=>Object.assign(state,obj)}},
    alarms: {get:async()=>alarms[0],create:async name=>alarms.push(name)},
    tabs: {query:async()=>tabs,get:async id=>tabs.find(t=>t.id===id),onUpdated:{},
      reload:async id=>{calls.push(id);Object.assign(tabs[id-1],{discarded:false,status:'complete'});mem.commitMiB=1000;}}
  };
  try {
    await runControlledPinnedPreloadQueue();
    assert.equal(alarms.length,1);
    assert.equal(state.pinWakePaused,true);
    mem.commitMiB=7000;
    await runControlledPinnedPreloadQueue();
    assert.deepEqual(calls,[]);
    mem.commitMiB=10000;
    await runControlledPinnedPreloadQueue();
    assert.deepEqual(calls,[1]);
    assert.equal(state.pinWakePaused,true);
    mem.commitMiB=10000;
    onSample=()=>{tabs[1].active=true;};
    await runControlledPinnedPreloadQueue();
    assert.deepEqual(calls,[1]);
    tabs[1].active=false;onSample=null;
    await Promise.all([runControlledPinnedPreloadQueue(),runControlledPinnedPreloadQueue()]);
    assert.deepEqual(calls,[1,2]);
    assert.equal(tabs[0].pinned,true);
  } finally { delete globalThis.chrome; }
});

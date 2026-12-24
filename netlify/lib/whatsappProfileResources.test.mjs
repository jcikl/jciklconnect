import test from 'node:test';
import assert from 'node:assert/strict';
import { executeFlowAction, getFlowData } from './whatsappFlowActions.mjs';

function fakeDb(member) {
  const writes = [];
  return {
    writes,
    collection(name) {
      return {
        doc(id) {
          return {
            async get() { return { exists: true, data: () => member }; },
            async update(data) { writes.push({ name, id, action: 'update', data }); },
            async set(data) { writes.push({ name, id, action: 'set', data }); },
            async delete() { writes.push({ name, id, action: 'delete' }); },
          };
        },
        async add(data) { writes.push({ name, action: 'add', data }); },
      };
    },
  };
}

test('profile Flow prefill and preview use independent resource fields, not old referrals', async () => {
  const db = fakeDb({ role: 'MEMBER', general: { name: 'Example' }, business: { companyName: 'Example Co', whatIHave: 'A network', whatINeed: 'A partner', idealReferralTypes: ['Legacy'] } });
  const response = await getFlowData({ db, token: { memberId: 'example', flowKey: 'profile-entry-v1' }, action: 'INIT' });
  assert.equal(response.data.whatIHave, 'A network');
  assert.equal(response.data.whatINeed, 'A partner');
  assert.match(response.data.businessConnectInfo, /What I have.*A network/);
  assert.doesNotMatch(response.data.businessConnectInfo, /Legacy|Referral types/);
});

test('business Flow writes resource fields and synchronizes shared projections', async () => {
  const db = fakeDb({ role: 'MEMBER', loId: 'jcikl', general: { name: 'Example' }, privacy: { shareCardInternationally: true }, business: { companyName: 'Example Co', whatIHave: 'Old', whatINeed: 'Old' } });
  await executeFlowAction({ db, memberId: 'example', flowKey: 'profile-entry-v1', action: 'profile.business', payload: { whatIHave: 'A network', whatINeed: '' } });
  const memberWrite = db.writes.find(w => w.name === 'members' && w.action === 'update');
  assert.equal(memberWrite.data['business.whatIHave'], 'A network');
  assert.equal(memberWrite.data['business.whatINeed'], '');
  const listing = db.writes.find(w => w.name === 'publicBusinessListings' && w.action === 'set');
  assert.equal(listing.data.whatIHave, 'A network');
  assert.equal(listing.data.whatINeed, '');
  const card = db.writes.find(w => w.name === 'memberCards' && w.action === 'set');
  assert.equal(card.data.whatIHave, 'A network');
  assert.notEqual(card.data.whatINeed, 'Old');
});

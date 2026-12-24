// New free-text resource fields have the same values in the shared card and local directory.
import { describe, it, expect, vi } from 'vitest';

// Only the pure mapper is under test: stub the Firestore-backed modules the service imports.
vi.mock('../../config/firebase', () => ({ db: {}, auth: null, storage: null }));
vi.mock('../../services/membersService', () => ({ MembersService: {} }));

import { buildMemberCard } from '../../utils/memberCard.mjs';
import { mapMemberToBusinessProfile } from '../../services/businessDirectoryService';

describe('resource fields in the local directory and member card', () => {
  it('shares independent resource fields without interpreting old referrals', () => {
    const member = { role: 'MEMBER', general: { name: 'A' }, privacy: { shareCardInternationally: true }, business: { companyName: 'Co', whatIHave: 'A network', whatINeed: 'A partner', idealReferralTypes: ['Banks'] } };
    const card = buildMemberCard(member, '');
    const listing = mapMemberToBusinessProfile('x', member)!;
    expect(card.whatIHave).toBe(listing.whatIHave);
    expect(card.whatINeed).toBe(listing.whatINeed);
    expect(card).not.toHaveProperty('idealReferrals');
    expect(listing).not.toHaveProperty('idealReferralTypes');
  });
});

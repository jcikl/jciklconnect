import React, { useState, useEffect, useMemo } from 'react';
import { Gift, Users, Calendar, CheckCircle, Clock, Sparkles, Star, Plus, Upload } from 'lucide-react';
import { Button, Card, Badge, Modal, Drawer, useToast } from '../ui/Common';
import { MembersOnlyOverlay } from '../ui/MembersOnlyOverlay';
import { LoadingState } from '../ui/Loading';
import { useAdvertisements } from '../../hooks/useAdvertisements';
import { useAuth } from '../../hooks/useAuth';
import { useMembers } from '../../hooks/useMembers';
import { useSisterChapterMembers } from '../../hooks/useSisterChapterMembers';
import { Advertisement, BenefitUsage } from '../../services/advertisementService';
import { formatDate, toDate } from '../../utils/dateUtils';
import { getBenefitEligibility, getOfferEligibility, KL_COUNTRY, type BenefitViewer } from '../../utils/benefitEligibility';
import { isExternalRole } from '../../utils/externalAccess';
import { PartnershipDetailModal } from '../dashboard/PartnershipDetailModal';
import { getSpecialOfferSummary, SpecialOffer } from '../../types/member';
import { getMemberOffers, isOfferLive, todayIso } from '../../utils/specialOffers.mjs';
import { uploadMemberOfferLogoToCloudinary, uploadMemberOfferBannerToCloudinary } from '../../services/cloudinaryService';
import { RedeemAudienceFields } from '../shared/RedeemAudienceFields';
import './MemberBenefitsView.css';

const EMPTY_OFFER: SpecialOffer = { description: '', terms: '', expiryDate: '', status: 'Active' };

type BenefitItem = Advertisement & {
  _isMemberOffer?: boolean; _memberId?: string; _memberName?: string; _isSelf?: boolean;
  /** Member offers: who can redeem (offer.audiences / countries). */
  _offer?: Pick<SpecialOffer, 'audiences' | 'countries'>;
  /** The owner's own offer that is not live (others never see it). */
  _offerState?: 'Paused' | 'Expired';
};

/** A member offer (from a member doc or a public card) as a Benefits grid item. */
function toOfferItem(
  offer: SpecialOffer,
  idx: number,
  owner: { id: string; name: string; company: string; avatarUrl: string; createdAt?: any; updatedAt?: any },
  isSelf: boolean,
  today: string,
): BenefitItem {
  return {
    id: `member_offer_${owner.id}_${idx}`,
    title: getSpecialOfferSummary(offer),
    description: offer.description || '',
    type: 'Banner' as const,
    placement: [],
    imageUrl: offer.imageUrl || owner.avatarUrl,
    logoUrl: offer.logoUrl || owner.avatarUrl,
    status: 'Active' as const,
    impressions: 0,
    clicks: 0,
    priority: 0,
    startDate: owner.createdAt || new Date(),
    provider: owner.company,
    termsAndConditions: offer.terms,
    createdAt: owner.createdAt || new Date(),
    updatedAt: owner.updatedAt || new Date(),
    _isMemberOffer: true,
    _memberId: owner.id,
    _memberName: isSelf ? 'Your Offer' : owner.name,
    _offer: { audiences: offer.audiences, countries: offer.countries },
    ...(isSelf && !isOfferLive(offer, today) ? { _offerState: offer.status === 'Paused' ? 'Paused' as const : 'Expired' as const } : {}),
  } as BenefitItem;
}


function getDaysRemaining(endDate: Advertisement['endDate']): number | null {
  if (!endDate) return null;
  const end = toDate(endDate);
  const now = new Date();
  const diff = Math.ceil((end.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));
  return diff;
}

function isNewBenefit(startDate: Advertisement['startDate']): boolean {
  const start = toDate(startDate);
  const now = new Date();
  return (now.getTime() - start.getTime()) < 30 * 24 * 60 * 60 * 1000;
}

export const MemberBenefitsView: React.FC<{ searchQuery?: string }> = ({ searchQuery }) => {
  const [claimedBenefitIds, setClaimedBenefitIds] = useState<Set<string>>(new Set());
  const [selectedBenefitForDetail, setSelectedBenefitForDetail] = useState<BenefitItem | null>(null);
  const [selectedBenefitForUsage, setSelectedBenefitForUsage] = useState<BenefitItem | null>(null);
  const [isUsageModalOpen, setIsUsageModalOpen] = useState(false);

  const [recordedImpressions, setRecordedImpressions] = useState<Set<string>>(new Set());
  const { advertisements, loading, error, recordClick, recordImpression, getBenefitUsageHistory } = useAdvertisements({ loadPackages: false });
  const { member } = useAuth();
  const { members, updateMember } = useMembers();
  const { showToast } = useToast();

  // Externals (other chapters) cannot read other members' docs: their member offers come from the
  // public cards they may read (same queries + reciprocity as the directory); no offer editing.
  const isExternal = isExternalRole(member?.role);
  const { members: offerCards, canView: canViewCards } = useSisterChapterMembers({ enabled: isExternal });
  const today = todayIso();
  const viewer = useMemo((): BenefitViewer => isExternal
    ? { isKl: false, role: member?.role, tier: member?.tier as string | undefined, category: member?.affiliation?.category, country: member?.affiliation?.country }
    : { isKl: true, role: member?.role, tier: member?.tier as string | undefined, country: KL_COUNTRY },
    [isExternal, member?.role, member?.tier, member?.affiliation?.category, member?.affiliation?.country]);
  // Member offers use the same audience/country rule as partner benefits; your own offer is never greyed out.
  const eligibilityOf = (b: BenefitItem) => b._isMemberOffer
    ? (b._memberId === member?.id ? { eligible: true as const } : getOfferEligibility(b._offer ?? {}, viewer))
    : getBenefitEligibility(b, viewer);

  // ── Special offer drawer (current user's own offer) ──
  const [offerDrawerOpen, setOfferDrawerOpen] = useState(false);
  const [offerEditingIndex, setOfferEditingIndex] = useState<number | null>(null);
  const [draftOffer, setDraftOffer] = useState<SpecialOffer>({ ...EMPTY_OFFER });
  const [uploadingLogo, setUploadingLogo] = useState(false);
  const [uploadingBanner, setUploadingBanner] = useState(false);
  const [savingOffer, setSavingOffer] = useState(false);

  const selfMember = useMemo(() => members.find(m => m.id === member?.id), [members, member?.id]);
  const selfOffers: SpecialOffer[] = useMemo(
    () => (selfMember?.business?.specialOffers ?? []).filter((o: SpecialOffer) => o.description?.trim()),
    [selfMember]
  );

  useEffect(() => {
    if (!offerDrawerOpen) return;
    if (offerEditingIndex !== null) {
      const src = selfOffers[offerEditingIndex];
      if (src) setDraftOffer({ ...src });
    } else {
      setDraftOffer({ ...EMPTY_OFFER });
    }
  }, [offerDrawerOpen, offerEditingIndex]); // eslint-disable-line react-hooks/exhaustive-deps

  const updateDraft = (patch: Partial<SpecialOffer>) => setDraftOffer(prev => ({ ...prev, ...patch }));

  const handleOfferLogoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !member?.id) return;
    setUploadingLogo(true);
    try { updateDraft({ logoUrl: await uploadMemberOfferLogoToCloudinary(file, member.id) }); }
    catch { showToast('Failed to upload logo', 'error'); }
    finally { setUploadingLogo(false); }
  };

  const handleOfferBannerUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !member?.id) return;
    setUploadingBanner(true);
    try { updateDraft({ imageUrl: await uploadMemberOfferBannerToCloudinary(file, member.id) }); }
    catch { showToast('Failed to upload banner', 'error'); }
    finally { setUploadingBanner(false); }
  };

  const saveOfferDrawer = async () => {
    if (!draftOffer.description.trim() || !member?.id) return;
    const next = [...selfOffers];
    if (offerEditingIndex === null) next.push(draftOffer); else next[offerEditingIndex] = draftOffer;
    setSavingOffer(true);
    try {
      await updateMember(member.id, {
        specialOffers: next,
        specialOffer: next[0] ?? undefined,
      } as any);
      showToast('Special offer saved', 'success');
      setOfferDrawerOpen(false);
    } catch {
      showToast('Failed to save offer', 'error');
    } finally {
      setSavingOffer(false);
    }
  };

  const memberOffers = useMemo((): BenefitItem[] => {
    if (isExternal) {
      // Cards carry only live offers, but re-check: a card is rewritten only when its member saves.
      return offerCards.flatMap(card => (card.specialOffers ?? []).flatMap((offer, idx) =>
        isOfferLive(offer, today)
          ? [toOfferItem(offer, idx, { id: card.id, name: card.displayName, company: card.companyName ?? '', avatarUrl: card.avatarUrl ?? '' }, card.id === member?.id, today)]
          : []));
    }
    return members.flatMap(m => {
      const isSelf = m.id === member?.id;
      return (getMemberOffers(m) as SpecialOffer[]).flatMap((offer, idx) =>
        // Other members' paused / expired offers are hidden; the owner still sees theirs (labelled).
        isSelf || isOfferLive(offer, today)
          ? [toOfferItem(offer, idx, {
              id: m.id,
              name: m.general?.name || (m as any).name || '',
              company: m.companyName || '',
              avatarUrl: m.general?.avatarUrl || (m as any).avatarUrl || '',
              createdAt: m.createdAt,
              updatedAt: m.updatedAt,
            }, isSelf, today)]
          : []);
    });
  }, [members, offerCards, member?.id, isExternal, today]);

  useEffect(() => {
    if (member) loadClaimedBenefits();
  }, [member, advertisements]);

  const loadClaimedBenefits = async () => {
    if (!member) return;
    try {
      const history = await getBenefitUsageHistory(undefined, member.id);
      setClaimedBenefitIds(new Set<string>(history.map(h => h.benefitId)));
    } catch {}
  };

  const openDetail = (benefit: Advertisement) => {
    if (benefit.id) recordClick(benefit.id);
    setSelectedBenefitForDetail(benefit);
  };

  const allActive = useMemo((): BenefitItem[] => {
    let filtered: BenefitItem[] = advertisements.filter(ad => ad.status === 'Active') as BenefitItem[];
    const term = (searchQuery || '').toLowerCase();
    if (term) {
      const matchedAds = filtered.filter(b =>
        (b.title ?? '').toLowerCase().includes(term) ||
        (b.description ?? '').toLowerCase().includes(term) ||
        (b.provider ?? '').toLowerCase().includes(term)
      );
      const matchedOffers = memberOffers.filter(b =>
        (b.title ?? '').toLowerCase().includes(term) ||
        (b._memberName ?? '').toLowerCase().includes(term) ||
        (b.provider ?? '').toLowerCase().includes(term)
      );
      return [...matchedAds, ...matchedOffers].sort((a, b) => (b.priority || 0) - (a.priority || 0));
    }
    return [...filtered.sort((a, b) => (b.priority || 0) - (a.priority || 0)), ...memberOffers];
  }, [advertisements, memberOffers, searchQuery]);

  const featuredBenefits = useMemo(() =>
    allActive.filter(b => !b._isMemberOffer && (b.priority || 0) >= 5 && eligibilityOf(b).eligible).slice(0, 3),
    [allActive, viewer] // eslint-disable-line react-hooks/exhaustive-deps
  );

  const displayBenefits = useMemo(() => {
    // own offer first, then unclaimed before claimed
    return [...allActive].sort((a, b) => {
      const aInel = eligibilityOf(a).eligible ? 0 : 1;
      const bInel = eligibilityOf(b).eligible ? 0 : 1;
      if (aInel !== bInel) return aInel - bInel;
      const aIsSelf = a._isMemberOffer && a._memberId === member?.id ? -1 : 0;
      const bIsSelf = b._isMemberOffer && b._memberId === member?.id ? -1 : 0;
      if (aIsSelf !== bIsSelf) return aIsSelf - bIsSelf;
      const aClaimed = claimedBenefitIds.has(a.id!) ? 1 : 0;
      const bClaimed = claimedBenefitIds.has(b.id!) ? 1 : 0;
      return aClaimed - bClaimed;
    });
  }, [allActive, claimedBenefitIds, member?.id, viewer]); // eslint-disable-line react-hooks/exhaustive-deps

  const isGuest = (member?.role || '') === 'GUEST';

  return (
    <div className={`member-benefits-view space-y-6 relative${isGuest ? ' pt-px' : ''}`}>
      {/* Guest mask — benefits are visible only to members */}
      {isGuest && (
        <MembersOnlyOverlay
          member={member}
          description="Member benefits are exclusive to JCI Kuala Lumpur members. Join us to unlock discounts and privileges from our partners."
        />
      )}

      {/* Header */}
      <div className="benefits-heading">
        <div>
          <p className="benefits-eyebrow">JCI Kuala Lumpur members</p>
          <h2>Member Benefits</h2>
          <p>Exclusive privileges for JCI KL members.</p>
        </div>
        {isExternal && !canViewCards && (
          <p className="benefits-external-note">Share your card in the international directory to see offers from members.</p>
        )}
      </div>

      {/* Featured Strip — desktop only, top-priority benefits */}
      {featuredBenefits.length > 0 && !searchQuery && (
        <div className="benefits-featured hidden md:block">
          <div className="benefits-section-label">
            <Star size={14} />
            <span>Featured benefits</span>
          </div>
          <div className="benefits-featured-grid">
            {featuredBenefits.map(benefit => {
              const claimed = claimedBenefitIds.has(benefit.id!);
              const days = getDaysRemaining(benefit.endDate);
              return (
                <div
                  key={benefit.id}
                  className="benefits-featured-card"
                  onClick={() => openDetail(benefit)}
                >
                  <div className="aspect-[16/7] bg-slate-200">
                    <img
                      src={benefit.imageUrl || benefit.logoUrl || ''}
                      alt={benefit.title}
                      className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                    />
                  </div>
                  <div className="absolute inset-0 bg-gradient-to-t from-black/70 via-black/20 to-transparent" />
                  <div className="absolute bottom-0 left-0 right-0 p-4">
                    {benefit.provider && (
                      <p className="text-[10px] font-bold text-white/70 uppercase tracking-widest mb-1">{benefit.provider}</p>
                    )}
                    <h3 className="text-white font-bold text-base leading-tight">{benefit.title}</h3>
                    <div className="flex items-center gap-2 mt-2">
                      {claimed && (
                        <span className="flex items-center gap-1 text-[10px] font-bold bg-emerald-500 text-white px-2 py-0.5 rounded-full">
                          <CheckCircle size={10} /> Claimed
                        </span>
                      )}
                      {days !== null && days <= 30 && (
                        <span className="flex items-center gap-1 text-[10px] font-bold bg-red-500 text-white px-2 py-0.5 rounded-full">
                          <Clock size={10} /> {days}d left
                        </span>
                      )}
                      {!claimed && isNewBenefit(benefit.startDate) && (
                        <span className="flex items-center gap-1 text-[10px] font-bold bg-jci-blue text-white px-2 py-0.5 rounded-full">
                          <Sparkles size={10} /> New
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Grid */}
      <LoadingState loading={loading} error={error} empty={displayBenefits.length === 0 && isGuest} emptyMessage="No benefits match this filter">
        <div className="benefits-grid">
          {/* Add Special Offer card — visible to non-guests */}
          {!isGuest && !isExternal && (
            <div
              onClick={() => { setOfferEditingIndex(null); setOfferDrawerOpen(true); }}
              className="benefits-new-offer"
            >
              <div className="benefits-new-offer-art">
                <div className="flex flex-col items-center gap-2">
                  <div className="w-10 h-10 rounded-full bg-slate-100 group-hover:bg-jci-blue/10 transition-colors flex items-center justify-center">
                    <Plus size={20} className="text-slate-400 group-hover:text-jci-blue transition-colors" />
                  </div>
                </div>
              </div>
              <div className="benefits-new-offer-copy">
                <h3>New Special Offer</h3>
                <p>Share an exclusive deal with JCI KL members</p>
              </div>
            </div>
          )}
          {displayBenefits.map(benefit => {
            const b = benefit as BenefitItem;
            const claimed = claimedBenefitIds.has(b.id!);
            const days = getDaysRemaining(b.endDate);
            const isExpiringSoon = days !== null && days <= 30 && days > 0;
            const isNew = isNewBenefit(b.startDate);
            const elig = eligibilityOf(b);

            return (
              <div
                key={b.id}
                className={`benefits-card${elig.eligible ? '' : ' opacity-60 grayscale'}`}
                onClick={() => openDetail(b)}
              >
                {/* Image */}
                <div className="benefits-card-media">
                  {(b.imageUrl || b.logoUrl) ? (
                    <img
                      src={b.imageUrl || b.logoUrl}
                      alt={b.title}
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center">
                      <Gift size={32} className="text-slate-300" />
                    </div>
                  )}

                  {/* Claimed overlay */}
                  {claimed && (
                    <div className="absolute inset-0 bg-black/40 flex items-center justify-center">
                      <div className="flex flex-col items-center gap-1">
                        <CheckCircle size={28} className="text-emerald-400" />
                        <span className="text-[10px] font-black text-white uppercase tracking-wider">Claimed</span>
                      </div>
                    </div>
                  )}

                  {/* Badges on image */}
                  <div className="absolute top-2 left-2 flex flex-col gap-1">
                    {"label" in elig && (
                      <Badge variant="neutral">{elig.label}</Badge>
                    )}
                    {b._isMemberOffer && (
                      <span className="flex items-center gap-0.5 text-[9px] font-bold bg-violet-600 text-white px-1.5 py-0.5 rounded-full shadow">
                        <Users size={8} /> {b._memberId === member?.id ? 'Your Offer' : 'Member Offer'}
                      </span>
                    )}
                    {b._offerState && (
                      <Badge variant="neutral">{b._offerState}</Badge>
                    )}
                    {isExpiringSoon && !b._isMemberOffer && (
                      <span className="flex items-center gap-0.5 text-[9px] font-bold bg-red-500 text-white px-1.5 py-0.5 rounded-full shadow">
                        <Clock size={8} /> {days}d left
                      </span>
                    )}
                    {isNew && !claimed && !b._isMemberOffer && (
                      <span className="flex items-center gap-0.5 text-[9px] font-bold bg-jci-blue text-white px-1.5 py-0.5 rounded-full shadow">
                        <Sparkles size={8} /> New
                      </span>
                    )}
                  </div>
                </div>

                {/* Content */}
                <div className="benefits-card-copy">
                  {!b._isMemberOffer && b.provider && (
                    <p className="text-[9px] font-black text-slate-400 uppercase tracking-widest mb-0.5 truncate">{b.provider}</p>
                  )}
                  <h3 className="font-bold text-sm text-slate-900 leading-snug line-clamp-2 mb-1">
                    {b._isMemberOffer ? (b.provider || b.title) : b.title}
                  </h3>
                  <p className="text-[11px] text-slate-500 line-clamp-2 flex-1">
                    {b._isMemberOffer ? b.title : b.description}
                  </p>
                  <div className="flex items-center justify-between mt-2 pt-2 border-t border-slate-100">
                    {b._isMemberOffer ? (
                      <div className="flex items-center gap-1 text-[10px] text-violet-400">
                        <Users size={10} />
                        <span>Member offer</span>
                      </div>
                    ) : (
                      <div className="flex items-center gap-1 text-[10px] text-slate-400">
                        <Users size={10} />
                        <span>{b.clicks || 0} claims</span>
                      </div>
                    )}
                    <div className="flex items-center gap-1 text-[10px] text-slate-400">
                      <Calendar size={10} />
                      <span>{b.endDate ? formatDate(toDate(b.endDate).toISOString()) : 'Ongoing'}</span>
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </LoadingState>

      {/* Benefit Detail Modal */}
      {selectedBenefitForDetail && (
        <PartnershipDetailModal
          ad={selectedBenefitForDetail as Advertisement}
          ineligibleReason={(() => { const e = eligibilityOf(selectedBenefitForDetail); return "label" in e ? e.label : undefined; })()}
          onClose={() => setSelectedBenefitForDetail(null)}
        />
      )}

      {/* Usage History Modal */}
      {selectedBenefitForUsage && (
        <UsageHistoryModal
          isOpen={isUsageModalOpen}
          onClose={() => {
            setIsUsageModalOpen(false);
            setSelectedBenefitForUsage(null);
          }}
          benefit={selectedBenefitForUsage}
          getUsageHistory={getBenefitUsageHistory}
        />
      )}

      {/* ── New / Edit Special Offer Drawer ── */}
      <Drawer
        isOpen={offerDrawerOpen}
        onClose={() => setOfferDrawerOpen(false)}
        title={offerEditingIndex === null ? 'Add Special Offer' : 'Edit Offer'}
        position="bottom"
        size="xl"
        className="benefits-offer-drawer"
        footer={
          <div className="benefits-offer-actions">
            <button type="button" onClick={() => setOfferDrawerOpen(false)} className="benefits-offer-cancel">Cancel</button>
            <button type="button" onClick={saveOfferDrawer} disabled={!draftOffer.description.trim() || savingOffer} className="benefits-offer-save">
              {savingOffer ? 'Saving…' : 'Save'}
            </button>
          </div>
        }
      >
        <div className="benefits-offer-form">
          <div className="benefits-offer-field">
            <label>Offer description <span>*</span></label>
            <input
              type="text"
              placeholder="e.g. 10% off first order for JCI KL members"
              value={draftOffer.description}
              onChange={e => updateDraft({ description: e.target.value })}
              className="benefits-offer-input"
            />
          </div>
          <div className="benefits-offer-field">
            <label>Terms & conditions</label>
            <textarea
              rows={3}
              placeholder="Terms & conditions (optional)"
              value={draftOffer.terms ?? ''}
              onChange={e => updateDraft({ terms: e.target.value })}
              className="benefits-offer-input benefits-offer-textarea"
            />
          </div>
          <div className="benefits-offer-media-grid">
            <div className="benefits-offer-upload">
              <p>Company logo</p>
              <div className="benefits-offer-upload-preview">
                {draftOffer.logoUrl ? <img src={draftOffer.logoUrl} alt="Logo" className="w-full h-full object-contain p-1" /> : <Upload size={18} className="text-slate-300" />}
              </div>
              <div className="benefits-offer-upload-actions">
                <label className={`benefits-offer-upload-button ${uploadingLogo ? 'is-disabled' : ''}`}>
                  <Upload size={11} />{uploadingLogo ? 'Uploading…' : 'Upload'}
                  <input type="file" accept="image/*" className="hidden" disabled={uploadingLogo} onChange={handleOfferLogoUpload} />
                </label>
                {draftOffer.logoUrl && <button type="button" onClick={() => updateDraft({ logoUrl: '' })} className="benefits-offer-remove">Remove</button>}
              </div>
              <small>Recommended: 512 × 512 px (1:1).</small>
            </div>
            <div className="benefits-offer-upload">
              <p>Ad banner</p>
              <div className="benefits-offer-upload-preview">
                {draftOffer.imageUrl ? <img src={draftOffer.imageUrl} alt="Banner" className="w-full h-full object-cover" /> : <Upload size={18} className="text-slate-300" />}
              </div>
              <div className="benefits-offer-upload-actions">
                <label className={`benefits-offer-upload-button ${uploadingBanner ? 'is-disabled' : ''}`}>
                  <Upload size={11} />{uploadingBanner ? 'Uploading…' : 'Upload'}
                  <input type="file" accept="image/*" className="hidden" disabled={uploadingBanner} onChange={handleOfferBannerUpload} />
                </label>
                {draftOffer.imageUrl && <button type="button" onClick={() => updateDraft({ imageUrl: '' })} className="benefits-offer-remove">Remove</button>}
              </div>
              <small>Recommended: 1200 × 900 px (4:3). Keep key content centred; some views crop the image.</small>
            </div>
          </div>
          <div className="flex items-center gap-3 pt-1">
            <label className="text-xs text-slate-500 whitespace-nowrap">Status</label>
            <div className="flex gap-2">
              {(['Active', 'Paused'] as const).map(s => (
                <button key={s} type="button" onClick={() => updateDraft({ status: s })}
                  className={`px-3 py-1 rounded-full text-xs font-semibold border transition-colors ${
                    (draftOffer.status ?? 'Active') === s
                      ? s === 'Active' ? 'bg-emerald-500 text-white border-emerald-500' : 'bg-slate-400 text-white border-slate-400'
                      : 'bg-white text-slate-500 border-slate-300 hover:border-slate-400'
                  }`}>{s}</button>
              ))}
            </div>
            <label className="text-xs text-slate-500 whitespace-nowrap ml-auto">Expiry</label>
            <input
              type="date"
              value={draftOffer.expiryDate ?? ''}
              onChange={e => updateDraft({ expiryDate: e.target.value })}
              className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm focus:border-jci-blue focus:outline-none"
            />
          </div>
          <RedeemAudienceFields
            audiences={draftOffer.audiences ?? ['kl']}
            countries={draftOffer.countries ?? []}
            onAudiencesChange={audiences => updateDraft({ audiences })}
            onCountriesChange={countries => updateDraft({ countries })}
          />
        </div>
      </Drawer>
    </div>
  );
};

// Usage History Modal Component
interface UsageHistoryModalProps {
  isOpen: boolean;
  onClose: () => void;
  benefit: Advertisement;
  getUsageHistory: (benefitId?: string, memberId?: string) => Promise<BenefitUsage[]>;
}

const UsageHistoryModal: React.FC<UsageHistoryModalProps> = ({ isOpen, onClose, benefit, getUsageHistory }) => {
  const [usageHistory, setUsageHistory] = useState<BenefitUsage[]>([]);
  const [loading, setLoading] = useState(false);
  const { showToast } = useToast();
  const { members } = useMembers();

  useEffect(() => {
    if (isOpen && benefit.id) loadHistory();
  }, [isOpen, benefit.id]);

  const loadHistory = async () => {
    setLoading(true);
    try {
      const history = await getUsageHistory(benefit.id);
      setUsageHistory(history);
    } catch {
      showToast('Failed to load usage history', 'error');
    } finally {
      setLoading(false);
    }
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} title={`Usage History - ${benefit.title}`} size="lg" drawerOnMobile>
      <LoadingState loading={loading} error={null} empty={usageHistory.length === 0} emptyMessage="No usage history found">
        <div className="space-y-3 max-h-96 overflow-y-auto">
          {usageHistory.map(usage => {
            const m = members.find(m => m.id === usage.memberId);
            return (
              <Card key={usage.id} className="p-4">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="font-semibold text-slate-900">{m?.general?.name || 'Unknown Member'}</p>
                    <p className="text-sm text-slate-500">{formatDate(toDate(usage.usedAt).toISOString())}</p>
                    {usage.details && <p className="text-sm text-slate-600 mt-1">{usage.details}</p>}
                  </div>
                </div>
              </Card>
            );
          })}
        </div>
      </LoadingState>
    </Modal>
  );
};

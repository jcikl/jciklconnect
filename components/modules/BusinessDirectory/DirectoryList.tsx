import React, { useState } from 'react';
import { Bookmark, Gift, Globe, Info, LayoutList, Lock, Search, Send, SlidersHorizontal, Star } from 'lucide-react';
import { Button } from '../../ui/Common';
import { LoadingState } from '../../ui/Loading';
import { ShareCardNotice } from './ShareCardNotice';
import type { DirectoryItem } from './directoryFacets';

/** 0 = bookmarked, 1 = ideal match, 2 = everything else (list order and mobile tabs). */
export type DirectoryScore = 0 | 1 | 2;
type DirectoryQuickFilter = 'all' | 'bookmarked' | 'ideal' | 'global';

interface DirectoryListProps {
  /** Filtered and sorted items (local businesses and sister-chapter member cards). */
  items: DirectoryItem[];
  /** Size of the unfiltered list (sidebar stats). */
  totalCount: number;
  loading: boolean;
  error?: string | null;
  isGuest: boolean;
  /** The viewer's own chapter name; items from any other chapter show a chapter chip. */
  homeChapter?: string;
  searchTerm: string;
  onSearchTermChange: (value: string) => void;
  activeFiltersCount: number;
  onResetFilters: () => void;
  onFilterDrawerOpen: () => void;
  /** Desktop sidebar filter panel (the same panel the mobile drawer shows). */
  filterPanel: React.ReactNode;
  /** Reciprocity: the viewer cannot see sister cards yet; show a small banner offering to share. */
  showShareNotice: boolean;
  onShare: () => void;
  sharing: boolean;
  bookmarkedIds: Set<string>;
  getScore: (item: DirectoryItem) => DirectoryScore;
  onItemOpen: (item: DirectoryItem) => void;
  onGuestCta?: () => void;
  onBookmarkToggle: (event: React.MouseEvent, businessId: string) => void;
}

const chip = 'text-[10px] font-semibold border rounded-full';

/** Tags shared by the mobile row and the desktop card; the same for every source. */
const ItemTags: React.FC<{ item: DirectoryItem; size: 'row' | 'card'; homeChapter?: string }> = ({ item, size, homeChapter }) => {
  const pad = size === 'row' ? 'px-1.5 py-0.5' : 'px-2 py-0.5';
  return (
    <>
      {item.industry && <span className={`${chip} ${pad} bg-sky-50 text-sky-700 border-sky-100`}>{item.industry}</span>}
      {item.chapter && item.chapter !== homeChapter && <span className={`${chip} ${pad} bg-slate-50 text-slate-600 border-slate-200`}>{item.chapter}{item.country ? ` · ${item.country}` : ''}</span>}
      {item.acceptsInternationalBusiness && <span className={`${chip} ${pad} bg-emerald-50 text-emerald-700 border-emerald-100 flex items-center gap-0.5`}><Globe size={9} /> Intl</span>}
      {item.hasDeal && <span className={`${chip} ${pad} bg-amber-50 text-amber-700 border-amber-100 flex items-center gap-0.5`}><Gift size={9} /> Deal</span>}
    </>
  );
};

interface DirectoryProfileCardProps {
  item: DirectoryItem;
  score: DirectoryScore;
  isGuest: boolean;
  homeChapter?: string;
  bookmark: React.ReactNode;
  onOpen: () => void;
  onGuestCta?: () => void;
}

/** Business Connect's handbook hierarchy, condensed for the working directory. */
const DirectoryProfileCard: React.FC<DirectoryProfileCardProps> = ({
  item,
  score,
  isGuest,
  homeChapter,
  bookmark,
  onOpen,
  onGuestCta,
}) => (
  <article
    className="directory-profile-card group"
    tabIndex={0}
    role="button"
    aria-label={`View ${item.name}${item.company ? ` at ${item.company}` : ''}`}
    onClick={onOpen}
    onKeyDown={(event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        onOpen();
      }
    }}
  >
    <div className="directory-profile-masthead">
      <span>{item.source === 'sister' ? item.chapter || 'Global JCI member' : 'JCI Kuala Lumpur · Business Connect'}</span>
      <span>{item.source === 'sister' ? 'Global network' : 'Local business'}</span>
    </div>
    <div className="directory-profile-identity">
      <img src={item.avatarUrl} alt={item.name} className="directory-profile-avatar" />
      <div className="directory-profile-person">
        <div className="directory-profile-name-row">
          <h3>{item.name}</h3>
          {!isGuest && score === 1 && <span className="directory-ideal-mark">Ideal</span>}
        </div>
        {item.chineseName && <p className="directory-profile-chinese">{item.chineseName}</p>}
        {item.position && <p className="directory-profile-position">{item.position}</p>}
        <p className="directory-profile-company">{item.company || 'Company not provided'}</p>
      </div>
      {!isGuest && bookmark}
    </div>
    <div className="directory-profile-body">
      <div className="directory-profile-tags">
        <ItemTags item={item} size="card" homeChapter={homeChapter} />
      </div>
      <div className="directory-profile-about">
        <span>About the business</span>
        <p>{item.description || 'Business introduction not provided yet.'}</p>
      </div>
      {item.hasDeal && (
        <div className="directory-profile-offer">
          <span><Gift size={11} /> Member offer</span>
          <p>{item.dealSummary}</p>
        </div>
      )}
    </div>
    <footer className="directory-profile-footer">
      <div>
        <span>{item.website ? 'Website' : item.source === 'sister' ? 'JCI chapter' : 'Member profile'}</span>
        <strong>{item.website ? item.website.replace(/^https?:\/\//, '').replace(/\/$/, '') : item.chapter || 'JCI Kuala Lumpur'}</strong>
      </div>
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          if (isGuest) onGuestCta?.();
          else onOpen();
        }}
      >
        {isGuest ? <><Lock size={13} /> Join to contact</> : item.source === 'local' ? <><Send size={13} /> Contact</> : <><Info size={13} /> View details</>}
      </button>
    </footer>
  </article>
);

export const DirectoryList: React.FC<DirectoryListProps> = ({
  items,
  totalCount,
  loading,
  error,
  isGuest,
  homeChapter,
  searchTerm,
  onSearchTermChange,
  activeFiltersCount,
  onResetFilters,
  onFilterDrawerOpen,
  filterPanel,
  showShareNotice,
  onShare,
  sharing,
  bookmarkedIds,
  getScore,
  onItemOpen,
  onGuestCta,
  onBookmarkToggle,
}) => {
  const [quickFilter, setQuickFilter] = useState<DirectoryQuickFilter>('all');

  const mobileItems = isGuest ? items : quickFilter === 'bookmarked'
    ? items.filter(i => getScore(i) === 0)
    : quickFilter === 'ideal'
      ? items.filter(i => getScore(i) === 1)
      : quickFilter === 'global'
        ? items.filter(i => i.source === 'sister')
        : items.filter(i => getScore(i) === 2);

  const bookmarkButton = (item: DirectoryItem, size: number, extraCls: string) => (
    <button
      type="button"
      aria-pressed={bookmarkedIds.has(item.id)}
      className={`directory-bookmark flex-shrink-0 rounded-lg transition-colors hover:bg-slate-100 ${extraCls}`}
      onClick={(e) => onBookmarkToggle(e, item.id)}
      aria-label={bookmarkedIds.has(item.id) ? 'Remove bookmark' : 'Bookmark'}
    >
      <Bookmark size={size} className={bookmarkedIds.has(item.id) ? 'text-jci-blue fill-jci-blue' : 'text-slate-300 group-hover:text-slate-400'} />
    </button>
  );

  const shareBanner = showShareNotice && <ShareCardNotice compact onShare={onShare} sharing={sharing} />;

  return (
    <>
      <div className="directory-mobile md:hidden space-y-2">
        <div className="directory-search directory-search-mobile flex gap-3 items-center bg-white p-4 rounded-xl border border-slate-100 shadow-sm">
          <div className="relative flex-1 min-w-0">
            <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              aria-label="Search business directory"
              placeholder="Search members, companies…"
              value={searchTerm}
              onChange={(e) => onSearchTermChange(e.target.value)}
              className="pl-9 w-full rounded-lg border border-slate-200 px-3 py-2 text-xs focus:border-jci-blue focus:ring-2 focus:ring-jci-blue/20"
            />
          </div>
          <Button
            variant={activeFiltersCount > 0 ? "secondary" : "outline"}
            size="sm"
            className="flex items-center gap-2 !min-h-0 py-2 px-4 rounded-lg font-medium text-xs shadow-sm bg-white border-slate-200 shrink-0"
            onClick={onFilterDrawerOpen}
          >
            <SlidersHorizontal size={14} className={activeFiltersCount > 0 ? 'text-sky-600' : 'text-slate-500'} />
            <span>Filters</span>
            {activeFiltersCount > 0 && (
              <span className="flex items-center justify-center bg-jci-blue text-white text-[10px] font-bold rounded-full w-5 h-5 ml-1">
                {activeFiltersCount}
              </span>
            )}
          </Button>
        </div>
        {shareBanner}
        {/* Vertical icon sidebar + content panel */}
        {(() => {
          const TAB_CONFIG = [
            { id: 'all' as const, label: 'All', Icon: LayoutList },
            { id: 'bookmarked' as const, label: 'Bookmarked', Icon: Bookmark },
            { id: 'ideal' as const, label: 'Ideal', Icon: Star },
            { id: 'global' as const, label: 'Global', Icon: Globe },
          ];
          const counts = {
            all: items.filter(i => getScore(i) === 2).length,
            bookmarked: items.filter(i => getScore(i) === 0).length,
            ideal: items.filter(i => getScore(i) === 1).length,
            global: items.filter(i => i.source === 'sister').length,
          };
          const activeLabel = TAB_CONFIG.find(t => t.id === quickFilter)?.label ?? 'All';
          return (
            <div className="directory-browser flex rounded-xl border border-slate-200 overflow-hidden shadow-sm">
              {!isGuest && (
                <div className="directory-quick-tabs flex flex-col border-r border-slate-200 bg-slate-50 w-12 shrink-0" aria-label="Directory categories">
                  {TAB_CONFIG.map((tab, i) => {
                    const isActive = quickFilter === tab.id;
                    return (
                      <button
                        key={tab.id}
                        title={tab.label}
                        aria-pressed={isActive}
                        onClick={() => setQuickFilter(tab.id)}
                        className={`relative flex items-center justify-center py-5 w-full transition-all ${i > 0 ? 'border-t border-slate-200' : ''} ${isActive ? 'bg-white text-jci-blue' : 'text-slate-400 hover:text-slate-600 hover:bg-white/60'}`}
                      >
                        {isActive && <span className="directory-tab-indicator" />}
                        <tab.Icon size={15} className="shrink-0" />
                        <span>{tab.label}</span>
                      </button>
                    );
                  })}
                </div>
              )}
              <div className="flex-1 min-w-0">
                {!isGuest && (
                  <div className="px-4 py-2.5 border-b border-slate-100 bg-white flex items-center justify-between">
                    <span className="text-sm font-bold text-slate-700">{activeLabel}</span>
                    <span className="text-xs font-black text-slate-400 bg-slate-100 px-2 py-0.5 rounded-full">{counts[quickFilter]}</span>
                  </div>
                )}
                <LoadingState loading={loading} error={error} empty={mobileItems.length === 0} emptyMessage="No results found matching this category">
                  <div className="directory-mobile-cards">
                    {mobileItems.map((item, idx) => {
                      const prevScore = idx > 0 ? getScore(mobileItems[idx - 1]) : -1;
                      const thisScore = getScore(item);
                      const showDivider = !isGuest && idx > 0 && thisScore > prevScore;
                      return (
                        <React.Fragment key={item.key}>
                          {showDivider && (
                            <div className="flex items-center gap-2 px-4 py-2 bg-slate-50 border-t border-slate-100">
                              <span className={`text-[10px] font-black uppercase tracking-widest ${thisScore === 1 ? 'text-sky-500' : 'text-slate-400'}`}>{thisScore === 1 ? 'Suggested for You' : 'All Results'}</span>
                            </div>
                          )}
                          <DirectoryProfileCard
                            item={item}
                            score={thisScore}
                            isGuest={isGuest}
                            homeChapter={homeChapter}
                            bookmark={bookmarkButton(item, 16, '')}
                            onOpen={() => onItemOpen(item)}
                            onGuestCta={onGuestCta}
                          />
                        </React.Fragment>
                      );
                    })}
                  </div>
                </LoadingState>
              </div>
            </div>
          );
        })()}
      </div>

      <div className="directory-desktop hidden md:flex gap-6 pt-2 items-start">
        <aside className="directory-facets w-60 shrink-0 space-y-3 sticky top-4">
          <div className="bg-white rounded-xl border border-slate-200 p-4 dark:bg-slate-800 dark:border-slate-700">
            <p className="text-3xl font-black text-slate-900 dark:text-white">{items.length}</p>
            <p className="text-xs text-slate-500 mt-0.5 dark:text-slate-400">
              {items.length === totalCount ? 'in the directory' : `of ${totalCount} in the directory`}
            </p>
            {activeFiltersCount > 0 && (
              <button onClick={onResetFilters} className="mt-2 text-[10px] font-bold text-jci-blue hover:underline">
                Clear {activeFiltersCount} filter{activeFiltersCount > 1 ? 's' : ''}
              </button>
            )}
          </div>
          <div className="bg-white rounded-xl border border-slate-200 p-4 dark:bg-slate-800 dark:border-slate-700">
            {filterPanel}
          </div>
        </aside>

        <div className="flex-1 min-w-0 space-y-4">
          <div className="directory-search flex gap-3 items-center bg-white p-3 rounded-xl border border-slate-200">
            <Search size={15} className="text-slate-400 shrink-0" />
            <input
              type="text"
              aria-label="Search business directory"
              placeholder="Search by name, company, chapter, industry, category…"
              value={searchTerm}
              onChange={(e) => onSearchTermChange(e.target.value)}
              className="flex-1 text-sm bg-transparent outline-none text-slate-800 placeholder-slate-400"
            />
            {searchTerm && (
              <button aria-label="Clear directory search" onClick={() => onSearchTermChange('')} className="text-slate-400 hover:text-slate-600 text-lg leading-none">×</button>
            )}
          </div>

          {shareBanner}

          <LoadingState loading={loading} error={error} empty={items.length === 0} emptyMessage="No results found matching this filter">
            {!isGuest && items.length > 0 && (() => {
              const firstScore = getScore(items[0]);
              if (firstScore === 0) return <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1 flex items-center gap-1.5"><Bookmark size={10} className="fill-slate-400 text-slate-400" /> Bookmarked</p>;
              if (firstScore === 1) return <p className="text-[10px] font-black text-sky-500 uppercase tracking-widest mb-1 flex items-center gap-1.5">✦ Suggested for You</p>;
              return null;
            })()}
            <div className="directory-cards grid grid-cols-2 lg:grid-cols-3 gap-4">
              {items.map((item, idx) => {
                const prevScore = idx > 0 ? getScore(items[idx - 1]) : -1;
                const thisScore = getScore(item);
                const showDivider = !isGuest && idx > 0 && thisScore > prevScore;
                return (
                  <React.Fragment key={item.key}>
                    {showDivider && (
                      <div className="col-span-full flex items-center gap-3 pt-2">
                        <div className="flex-1 h-px bg-slate-200" />
                        <span className={`text-[10px] font-black uppercase tracking-widest ${thisScore === 1 ? 'text-sky-500' : 'text-slate-400'}`}>{thisScore === 1 ? 'Suggested for You' : 'All Results'}</span>
                        <div className="flex-1 h-px bg-slate-200" />
                      </div>
                    )}
                    <DirectoryProfileCard
                      item={item}
                      score={thisScore}
                      isGuest={isGuest}
                      homeChapter={homeChapter}
                      bookmark={bookmarkButton(item, 15, '')}
                      onOpen={() => onItemOpen(item)}
                      onGuestCta={onGuestCta}
                    />
                  </React.Fragment>
                );
              })}
            </div>
          </LoadingState>
        </div>
      </div>
    </>
  );
};

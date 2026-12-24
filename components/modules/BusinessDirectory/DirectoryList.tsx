import React, { useState } from 'react';
import { Bookmark, Gift, Globe, Info, LayoutList, Lock, Search, Send, SlidersHorizontal } from 'lucide-react';
import { Button } from '../../ui/Common';
import { LoadingState } from '../../ui/Loading';
import { ShareCardNotice } from './ShareCardNotice';
import type { DirectoryItem } from './directoryFacets';

/** 0 = bookmarked, 1 = ideal match, 2 = everything else (list order and mobile tabs). */
export type DirectoryScore = 0 | 1 | 2;
type DirectoryQuickFilter = 'all' | 'bookmarked' | 'global';

interface IndustryGroup {
  industry: string;
  items: DirectoryItem[];
}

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

/** Matches the public handbook: show the active result set under alphabetic industry headings. */
const groupByIndustry = (items: DirectoryItem[]): IndustryGroup[] => {
  const groups = new Map<string, DirectoryItem[]>();

  items.forEach((item) => {
    const industry = item.industry?.trim() || 'Other / Unclassified';
    const group = groups.get(industry) ?? [];
    group.push(item);
    groups.set(industry, group);
  });

  return [...groups.entries()]
    .sort(([left], [right]) => {
      if (left === 'Other / Unclassified') return 1;
      if (right === 'Other / Unclassified') return -1;
      return left.localeCompare(right);
    })
    .map(([industry, groupItems]) => ({ industry, items: groupItems }));
};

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
  const [selectedIndustry, setSelectedIndustry] = useState<string | null>(null);

  const mobileItems = isGuest ? items : quickFilter === 'bookmarked'
    ? items.filter(i => getScore(i) === 0)
    : quickFilter === 'global'
        ? items.filter(i => i.source === 'sister')
        : items;
  const mobileIndustryGroups = groupByIndustry(mobileItems);
  const desktopIndustryGroups = groupByIndustry(items);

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

  const renderIndustryNavigation = (groups: IndustryGroup[], count: number) => selectedIndustry === null ? (
    <section className="directory-catalogue" aria-label="Browse by industry">
      <button type="button" className="directory-catalogue-card directory-catalogue-all" onClick={() => setSelectedIndustry('__all__')}>
        <strong>All</strong><span>{count} {count === 1 ? 'member' : 'members'}</span><b aria-hidden="true">›</b>
      </button>
      {groups.map(group => (
        <button type="button" className="directory-catalogue-card" key={group.industry} onClick={() => setSelectedIndustry(group.industry)}>
          <strong>{group.industry}</strong><span>{group.items.length} {group.items.length === 1 ? 'member' : 'members'}</span><b aria-hidden="true">›</b>
        </button>
      ))}
    </section>
  ) : (
    <div className="directory-catalogue-controls">
      <button type="button" onClick={() => setSelectedIndustry(null)}>← Categories</button>
      <select aria-label="Select industry" value={selectedIndustry} onChange={event => setSelectedIndustry(event.target.value)}>
        <option value="__all__">All industries</option>
        {selectedIndustry !== '__all__' && !groups.some(group => group.industry === selectedIndustry) && <option value={selectedIndustry}>{selectedIndustry}</option>}
        {groups.map(group => <option key={group.industry} value={group.industry}>{group.industry}</option>)}
      </select>
    </div>
  );

  const renderIndustryGroups = (groups: IndustryGroup[], mobile: boolean) => {
    const visible = selectedIndustry === '__all__' ? groups : groups.filter(group => group.industry === selectedIndustry);
    if (!visible.length) return <p className="directory-catalogue-empty">No members match this industry and filter.</p>;
    return <div className={mobile ? 'directory-mobile-cards' : 'directory-industry-groups'}>
      {visible.map(group => (
        <section className="directory-industry-group" key={group.industry} aria-label={`${group.industry}, ${group.items.length} members`}>
          <header className="directory-industry-heading"><span>{group.industry}</span><strong>{group.items.length} {group.items.length === 1 ? 'member' : 'members'}</strong></header>
          <div className={mobile ? 'directory-industry-members' : 'directory-industry-members directory-cards grid grid-cols-2 lg:grid-cols-3 gap-4'}>
            {group.items.map(item => <DirectoryProfileCard key={item.key} item={item} score={getScore(item)} isGuest={isGuest} homeChapter={homeChapter} bookmark={bookmarkButton(item, mobile ? 16 : 15, '')} onOpen={() => onItemOpen(item)} onGuestCta={onGuestCta} />)}
          </div>
        </section>
      ))}
    </div>;
  };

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
            { id: 'global' as const, label: 'Global', Icon: Globe },
          ];
          const counts = {
            all: items.length,
            bookmarked: items.filter(i => getScore(i) === 0).length,
            global: items.filter(i => i.source === 'sister').length,
          };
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
                        onClick={() => { setQuickFilter(tab.id); setSelectedIndustry(null); }}
                        className={`relative flex items-center justify-center py-5 w-full transition-all ${i > 0 ? 'border-t border-slate-200' : ''} ${isActive ? 'bg-white text-jci-blue' : 'text-slate-400 hover:text-slate-600 hover:bg-white/60'}`}
                      >
                        {isActive && <span className="directory-tab-indicator" />}
                        <tab.Icon size={15} className="shrink-0" />
                        <span>{tab.label}</span>
                        <span className="directory-quick-tab-count">{counts[tab.id]}</span>
                      </button>
                    );
                  })}
                </div>
              )}
              <div className="flex-1 min-w-0">
                {!loading && !error && (mobileItems.length > 0 || selectedIndustry !== null) && renderIndustryNavigation(mobileIndustryGroups, mobileItems.length)}
                <LoadingState loading={loading} error={error} empty={mobileItems.length === 0} emptyMessage="No results found matching this category">
                  {selectedIndustry !== null && renderIndustryGroups(mobileIndustryGroups, true)}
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

          {!loading && !error && (items.length > 0 || selectedIndustry !== null) && renderIndustryNavigation(desktopIndustryGroups, items.length)}
          <LoadingState loading={loading} error={error} empty={items.length === 0} emptyMessage="No results found matching this filter">
            {selectedIndustry !== null && renderIndustryGroups(desktopIndustryGroups, false)}
          </LoadingState>
        </div>
      </div>
    </>
  );
};

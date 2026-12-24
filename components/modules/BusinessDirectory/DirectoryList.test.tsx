import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { DirectoryList } from './DirectoryList';
import type { DirectoryItem } from './directoryFacets';

const item = (id: string, industry: string): DirectoryItem => ({
  key: id, id, source: 'local', name: `Example ${id}`, avatarUrl: '', company: `Company ${id}`,
  position: '', chapter: '', country: '', industry, categories: [], hasDeal: false,
  dealSummary: '', acceptsInternationalBusiness: false, description: '', website: '',
});

describe('DirectoryList industry catalogue', () => {
  it('starts with the filtered industry catalogue and counts rather than profile cards', () => {
    const html = renderToStaticMarkup(<DirectoryList
      items={[item('1', 'Technology'), item('2', 'Food'), item('3', 'Food')]}
      totalCount={5} loading={false} isGuest={false} searchTerm="" onSearchTermChange={vi.fn()}
      activeFiltersCount={0} onResetFilters={vi.fn()} onFilterDrawerOpen={vi.fn()} filterPanel={null}
      showShareNotice={false} onShare={vi.fn()} sharing={false} bookmarkedIds={new Set()}
      getScore={() => 2} onItemOpen={vi.fn()} onBookmarkToggle={vi.fn()}
    />);
    expect(html).toContain('aria-label="Browse by industry"');
    expect(html).not.toContain('Choose All or an industry');
    expect(html).toContain('3 members');
    expect(html).toContain('2 members');
    expect(html).toContain('Technology');
    expect(html).toContain('Food');
    expect(html).not.toContain('View Example 1');
  });
});

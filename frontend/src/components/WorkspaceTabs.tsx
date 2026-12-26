import React from 'react';
import type { LucideIcon } from 'lucide-react';

export interface WorkspaceTab<Id extends string> {
  id: Id;
  /** Tabs at the top (md+). */
  label: React.ReactNode;
  /** Bottom tab bar (<md). */
  shortLabel: string;
  Icon: LucideIcon;
  /** Sits on the icon in the bottom bar. */
  badge?: React.ReactNode;
}

interface WorkspaceTabsProps<Id extends string> {
  tabs: ReadonlyArray<WorkspaceTab<Id>>;
  active: Id;
  onSelect: (id: Id) => void;
  /** Names the navigation for screen readers. */
  label: string;
  className?: string;
}

/** Underline tabs (one neutral style, accent underline when active). */
export const WorkspaceTopTabs = <Id extends string>({
  tabs,
  active,
  onSelect,
  label,
  className = '',
}: WorkspaceTabsProps<Id>): JSX.Element => (
  <nav className={className} aria-label={label}>
    {tabs.map((tab) => (
      <button
        key={tab.id}
        type="button"
        aria-current={active === tab.id ? 'page' : undefined}
        onClick={() => onSelect(tab.id)}
        className={`tm-tab ${active === tab.id ? 'tm-tab-active' : ''}`}
      >
        <tab.Icon className="h-3.5 w-3.5" />
        <span>{tab.label}</span>
      </button>
    ))}
  </nav>
);

/** Fixed bottom tab bar for phones (<md). Modals (z-50+) render above it. */
export const WorkspaceBottomTabs = <Id extends string>({
  tabs,
  active,
  onSelect,
  label,
}: WorkspaceTabsProps<Id>): JSX.Element => (
  <nav
    className="fixed inset-x-0 bottom-0 z-30 border-t border-line sky-chrome-low pb-[env(safe-area-inset-bottom)] md:hidden"
    aria-label={label}
  >
    <div
      className="mx-auto grid h-14 max-w-lg"
      style={{ gridTemplateColumns: `repeat(${tabs.length}, minmax(0, 1fr))` }}
    >
      {tabs.map((tab) => {
        const isActive = active === tab.id;
        return (
          <button
            key={tab.id}
            type="button"
            aria-current={isActive ? 'page' : undefined}
            onClick={() => onSelect(tab.id)}
            className={`relative flex min-w-0 flex-col items-center justify-center gap-1 px-0.5 text-[11px] font-semibold transition ${
              isActive ? 'text-ink' : 'text-ink-dim hover:text-ink-muted'
            }`}
          >
            {isActive && (
              <span className="absolute inset-x-4 top-0 h-0.5 rounded-full bg-brand" aria-hidden="true" />
            )}
            <span className="relative">
              <tab.Icon className={`h-5 w-5 ${isActive ? 'text-brand-highlight' : ''}`} />
              {tab.badge}
            </span>
            <span className="max-w-full truncate leading-none">{tab.shortLabel}</span>
          </button>
        );
      })}
    </div>
  </nav>
);

import React, { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ViewBoundary } from '../components/ViewBoundary';
import { useApp } from '../context/AppContext';
import { isMerchant } from '../features/identity/roles';
import { BecomeMerchantModal } from '../features/sales/components/BecomeMerchantModal';
import { lazyView } from '../lib/lazyView';
import { computeGlobalProfileStats } from './profile/profileStats';
import {
  EventAlbumsSection,
  MerchantStatsSection,
  ProfileIdentityHeader,
  TrophyBadgesSection,
  VisitorStatsSection,
} from './profile/ProfileSections';

// Only sellers who open the tab download it.
const ProfileBoothSetup = lazyView(() =>
  import('./profile/ProfileBoothSetup').then((m) => m.ProfileBoothSetup)
);

type ProfileTab = 'overview' | 'booth-setup';

const TABS: ReadonlyArray<{ value: ProfileTab; label: string }> = [
  { value: 'overview', label: 'Overview' },
  { value: 'booth-setup', label: 'Booth Setup' },
];

export const GlobalProfilePage: React.FC = () => {
  const { currentUser, activeViewMode, dataset, userParticipants, userTenants, userBooths } =
    useApp();
  const [merchantModalOpen, setMerchantModalOpen] = useState(false);
  const [params, setParams] = useSearchParams();

  const profileStats = useMemo(
    () => computeGlobalProfileStats(currentUser, dataset, userParticipants, userBooths),
    [currentUser, dataset, userParticipants, userBooths]
  );

  if (!currentUser) return null;

  // Booth Setup needs a brand to set up, whatever the address says.
  const hasBrand = userTenants.length > 0;
  const tab: ProfileTab = hasBrand && params.get('tab') === 'booth-setup' ? 'booth-setup' : 'overview';

  const merchantFirst = activeViewMode === 'merchant';
  const tenantBrandNames = userTenants.map((tenant) => tenant.brand_name);
  const merchantStatsNode = isMerchant(currentUser) ? (
    <MerchantStatsSection
      brandLabel={userTenants[0]?.brand_name ?? currentUser.username}
      boothEventsCount={userBooths.length}
      stats={profileStats}
    />
  ) : null;

  return (
    <div className="mx-auto max-w-6xl space-y-8 px-4 py-8">
      <ProfileIdentityHeader
        currentUser={currentUser}
        tenantBrandNames={tenantBrandNames}
        onOpenMerchantModal={() => setMerchantModalOpen(true)}
      />

      {hasBrand && (
        <div className="tm-seg flex w-full sm:inline-flex sm:w-auto" role="group" aria-label="Profile sections">
          {TABS.map((option) => (
            <button
              key={option.value}
              type="button"
              aria-pressed={tab === option.value}
              onClick={() =>
                setParams(option.value === 'overview' ? {} : { tab: option.value }, { replace: true })
              }
              className={`tm-seg-btn min-h-[44px] flex-1 px-4 sm:flex-none ${
                tab === option.value ? 'tm-seg-btn-active' : ''
              }`}
            >
              {option.label}
            </button>
          ))}
        </div>
      )}

      {tab === 'booth-setup' ? (
        <ViewBoundary resetKey={tab}>
          <ProfileBoothSetup />
        </ViewBoundary>
      ) : (
        <>
          {merchantFirst && merchantStatsNode}
          <VisitorStatsSection stats={profileStats} />
          <TrophyBadgesSection earnedBadgeSet={profileStats.earnedBadgeSet} />
          {!merchantFirst && merchantStatsNode}
          <EventAlbumsSection albums={profileStats.eventAlbums} />
        </>
      )}

      <BecomeMerchantModal
        isOpen={merchantModalOpen}
        onClose={() => setMerchantModalOpen(false)}
      />
    </div>
  );
};
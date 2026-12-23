import React, { useMemo, useState } from 'react';
import { useApp } from '../context/AppContext';
import { isMerchant } from '../features/identity/roles';
import { BecomeMerchantModal } from '../features/sales/components/BecomeMerchantModal';
import { computeGlobalProfileStats } from './profile/profileStats';
import {
  EventAlbumsSection,
  MerchantStatsSection,
  ProfileIdentityHeader,
  TrophyBadgesSection,
  VisitorStatsSection,
} from './profile/ProfileSections';

export const GlobalProfilePage: React.FC = () => {
  const { currentUser, activeViewMode, dataset, userParticipants, userTenants, userBooths } =
    useApp();
  const [merchantModalOpen, setMerchantModalOpen] = useState(false);

  const profileStats = useMemo(
    () => computeGlobalProfileStats(currentUser, dataset, userParticipants, userBooths),
    [currentUser, dataset, userParticipants, userBooths]
  );

  if (!currentUser) return null;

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

      {merchantFirst && merchantStatsNode}

      <VisitorStatsSection stats={profileStats} />

      <TrophyBadgesSection earnedBadgeSet={profileStats.earnedBadgeSet} />

      {!merchantFirst && merchantStatsNode}

      <EventAlbumsSection albums={profileStats.eventAlbums} />

      <BecomeMerchantModal
        isOpen={merchantModalOpen}
        onClose={() => setMerchantModalOpen(false)}
      />
    </div>
  );
};
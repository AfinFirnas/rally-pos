import React, { useState } from 'react';
import { useApp } from '../../context/AppContext';
import { BoothSetupPanel } from '../../features/sales/components/BoothSetupPanel';

/** Profile > Booth Setup: the Seller Console's panel, for one's own brand and without an event. */
export const ProfileBoothSetup: React.FC = () => {
  const { dataset, updateDataset, userTenants } = useApp();
  // Kept by id: a refresh that reorders the brands must not swap the open form.
  const [chosenId, setChosenId] = useState(userTenants[0]?.id);
  const brand = userTenants.find((t) => t.id === chosenId) ?? userTenants[0];
  if (!brand) return null;

  return (
    <div className="space-y-4">
      {userTenants.length > 1 && (
        <div className="sm:max-w-xs">
          <label htmlFor="profile-setup-brand" className="mb-1.5 block text-xs font-semibold text-ink">
            Brand
          </label>
          <select
            id="profile-setup-brand"
            value={brand.id}
            onChange={(e) => setChosenId(e.target.value)}
            className="tm-input min-h-[44px] w-full px-3 text-sm"
          >
            {userTenants.map((tenant) => (
              <option key={tenant.id} value={tenant.id}>
                {tenant.brand_name}
              </option>
            ))}
          </select>
        </div>
      )}
      <BoothSetupPanel key={brand.id} brand={brand} dataset={dataset} onDatasetChange={updateDataset} />
    </div>
  );
};

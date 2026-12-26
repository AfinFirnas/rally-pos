import React, { useRef, useState } from 'react';
import { Images, Minus, Package, PackagePlus } from 'lucide-react';
import type { TenantItem } from '../../../types/types';
import { itemTypeTag } from '../../digital/digitalContracts';
import { isSoldOut, stockLevel, stockTileLabel } from '../itemStock';
import { formatIdr } from '../ledgerEngine';

/** A minus that appears under a thumb still tapping must not take the item back out. */
const DOUBLE_TAP_MS = 350;

const CHIP = 'inline-flex max-w-full items-center gap-1 whitespace-nowrap rounded-md px-1.5 py-1 font-semibold leading-none';

interface PosCatalogCardProps {
  item: TenantItem;
  /** How many are in the cart. */
  quantity: number;
  compact?: boolean;
  /** "Max stock (3)", shown for a moment instead of the stock pill. */
  capNote?: string | null;
  onAdd: (item: TenantItem) => void;
  onRemoveOne: (item: TenantItem) => void;
}

/** Stands in for a missing photo: the same square, with an icon for what is sold. */
const PhotoPlaceholder: React.FC<{ type: TenantItem['item_type'] }> = ({ type }) => {
  const Icon = type === 'digital' ? Images : type === 'bundle' ? PackagePlus : Package;
  return (
    <span
      aria-hidden="true"
      data-placeholder={type ?? 'physical'}
      className={`absolute inset-0 flex items-center justify-center bg-gradient-to-br ${
        type === 'digital' || type === 'bundle'
          ? 'from-accent-500/25 to-brand/10 text-accent-300'
          : 'from-brand/15 to-recess text-brand-highlight'
      }`}
    >
      <Icon className="h-1/3 w-1/3" strokeWidth={1.25} />
    </span>
  );
};

/**
 * One item of the POS catalog: a 1:1 photo to tap, with the cart count, a
 * one-tap minus and the stock laid over it, so nothing moves when they change.
 */
export const PosCatalogCard: React.FC<PosCatalogCardProps> = ({
  item,
  quantity,
  compact = false,
  capNote = null,
  onAdd,
  onRemoveOne,
}) => {
  const [brokenUrl, setBrokenUrl] = useState<string | null>(null);
  const lastAddAt = useRef(Number.NEGATIVE_INFINITY);
  const soldOut = isSoldOut(item);
  const inCart = quantity > 0;
  const stock = stockTileLabel(item.stock_qty);
  const typeTag = itemTypeTag(item.item_type);
  const photo = item.image_url && item.image_url !== brokenUrl ? item.image_url : null;

  const add = (e: React.MouseEvent) => {
    lastAddAt.current = e.timeStamp;
    onAdd(item);
  };

  return (
    <div
      data-pos-card={item.id}
      className={`relative overflow-hidden rounded-2xl border bg-raised transition-[border-color,box-shadow] duration-150 ${
        inCart
          ? 'border-brand ring-2 ring-brand/60'
          : soldOut
            ? 'border-dashed border-line'
            : 'border-line hover:border-line-strong'
      }`}
    >
      <button
        type="button"
        onClick={add}
        disabled={soldOut}
        aria-label={`${item.item_name}, ${formatIdr(item.price_idr)}${typeTag ? `, ${typeTag}` : ''}${
          soldOut ? ', sold out' : stock ? `, ${stock}` : ''
        }${inCart ? `, ${quantity} in cart` : ''}`}
        className={`flex h-full w-full touch-manipulation select-none flex-col text-left [-webkit-tap-highlight-color:transparent] focus-visible:-outline-offset-2 ${
          soldOut ? 'cursor-not-allowed' : 'active:brightness-90'
        }`}
      >
        <span className="relative block aspect-square w-full shrink-0 overflow-hidden bg-recess">
          <span className={`absolute inset-0 ${soldOut ? 'opacity-40 grayscale' : ''}`}>
            {photo ? (
              <img
                src={photo}
                alt=""
                loading="lazy"
                decoding="async"
                draggable={false}
                onError={() => setBrokenUrl(photo)}
                className="h-full w-full object-cover"
              />
            ) : (
              <PhotoPlaceholder type={item.item_type} />
            )}
          </span>

          <span
            className={`absolute inset-x-1.5 bottom-1.5 flex flex-wrap items-end gap-1 ${
              compact ? 'text-[10px]' : 'text-[11px]'
            }`}
          >
            {typeTag && (
              <span className={`${CHIP} bg-overlay text-ink`}>
                <Images className="h-3 w-3 shrink-0 text-accent-strong" aria-hidden="true" />
                {typeTag}
              </span>
            )}
            {capNote ? (
              <span role="status" className={`${CHIP} bg-warning-500 text-on-gold`}>
                {capNote}
              </span>
            ) : (
              stock && (
                <span
                  className={`${CHIP} tabular-nums ${
                    soldOut
                      ? 'bg-danger-700 text-on-brand'
                      : stockLevel(item.stock_qty) === 'low'
                        ? 'bg-warning-500 text-on-gold'
                        : 'bg-overlay text-ink'
                  }`}
                >
                  {stock}
                </span>
              )
            )}
          </span>

          {inCart && (
            <span
              className={`absolute right-1.5 top-1.5 flex items-center justify-center rounded-full bg-brand font-semibold tabular-nums text-on-brand ring-2 ring-overlay ${
                compact ? 'h-7 min-w-[28px] px-1.5 text-sm' : 'h-8 min-w-[32px] px-2 text-base'
              }`}
            >
              ×{quantity}
            </span>
          )}
        </span>

        <span className={`flex w-full flex-1 flex-col gap-1 ${compact ? 'p-2' : 'p-2.5 sm:p-3'}`}>
          <span
            className={`line-clamp-2 font-semibold leading-snug [overflow-wrap:anywhere] ${
              soldOut ? 'text-ink-muted' : 'text-ink'
            } ${compact ? 'text-xs' : 'text-sm'}`}
          >
            {item.item_name}
          </span>
          <span
            className={`mt-auto whitespace-nowrap font-semibold tabular-nums ${
              soldOut ? 'text-ink-muted line-through decoration-ink-dim' : 'text-ink'
            } ${compact ? 'text-sm' : 'text-base'}`}
          >
            {formatIdr(item.price_idr)}
          </span>
        </span>
      </button>

      {inCart && (
        // A 44px target around a smaller mark. Not inside the card's own button.
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            if (e.timeStamp - lastAddAt.current < DOUBLE_TAP_MS) add(e);
            else onRemoveOne(item);
          }}
          aria-label={`Remove one ${item.item_name}`}
          className="group absolute left-0 top-0 flex h-11 w-11 touch-manipulation items-center justify-center rounded-br-2xl focus-visible:-outline-offset-2"
        >
          <span className="flex h-8 w-8 items-center justify-center rounded-full border border-line-strong bg-overlay text-ink transition-transform group-active:scale-90">
            <Minus className="h-4 w-4" strokeWidth={2.5} aria-hidden="true" />
          </span>
        </button>
      )}
    </div>
  );
};

/** Two big cards on a phone, three on a tablet; compact fits a fourth on wide screens. */
export function catalogGridClass(compact: boolean): string {
  return compact
    ? 'grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-4'
    : 'grid grid-cols-2 gap-2.5 sm:grid-cols-3 sm:gap-3';
}

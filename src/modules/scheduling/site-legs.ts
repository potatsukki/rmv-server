import { computeSiteLeg } from '../maps/maps.service.js';
import { logger } from '../../utils/logger.js';
import {
  siteLegKey,
  siteLegsNeeded,
  type LatLng,
  type ScheduledVisit,
  type SiteLeg,
  type SiteLegLookup,
} from './travel-time.js';

/**
 * Most drives between sites looked up for one request. They are cached (route cache), but the
 * route service has a per-minute limit; past this, the rest fall back to "back to the shop".
 */
export const MAX_SITE_LEG_LOOKUPS = 30;

/**
 * Looks up the drives between ocular sites (route service, cached) and returns a lookup for
 * directChainFits. A drive that can't be found is left out: those two oculars then go through the
 * shop, as before chaining (never a looser check).
 */
export async function loadSiteLegs(pairs: Array<{ from: LatLng; to: LatLng }>): Promise<SiteLegLookup | undefined> {
  if (!pairs.length) return undefined;
  const legs = new Map<string, SiteLeg>();
  await Promise.all(pairs.slice(0, MAX_SITE_LEG_LOOKUPS).map(async ({ from, to }) => {
    try {
      const leg = await computeSiteLeg(from, to);
      if (Number.isFinite(leg?.travelMinutes) && leg.travelMinutes >= 0) legs.set(siteLegKey(from, to), leg);
    } catch (error) {
      logger.warn('Site-to-site route lookup failed; the ocular visits go through the shop', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }));
  return (from, to) => legs.get(siteLegKey(from, to));
}

/** The drives a chain check of these incoming visits against the staff's other appointments needs. */
export async function siteLegsFor(incoming: ScheduledVisit[], others: ScheduledVisit[]): Promise<SiteLegLookup | undefined> {
  return loadSiteLegs(siteLegsNeeded(incoming, others));
}

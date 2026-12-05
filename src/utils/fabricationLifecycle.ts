import { DeliveryType, FabricationStatus } from './constants.js';

// Installation is the last workshop-to-site step: the work is finished and checked in the shop
// first, then installed (user decision 2026-11-27, QA "pa-ayos").
export const ON_SITE_FABRICATION_STAGES = [
  FabricationStatus.FABRICATION,
  FabricationStatus.WELDING_ASSEMBLY,
  FabricationStatus.FINISHING,
  FabricationStatus.QUALITY_CHECK,
  FabricationStatus.INSTALLATION,
  FabricationStatus.DONE,
];

// Keep stored history intact while exposing the new stages for existing on-site work.
const LEGACY_ON_SITE_STATUSES: Partial<Record<FabricationStatus, FabricationStatus>> = {
  [FabricationStatus.SITE_PREPARATION]: FabricationStatus.FABRICATION,
  [FabricationStatus.MEASUREMENT_LAYOUT]: FabricationStatus.FABRICATION,
  [FabricationStatus.MATERIAL_PREP]: FabricationStatus.FABRICATION,
  [FabricationStatus.CUTTING]: FabricationStatus.FABRICATION,
  [FabricationStatus.FABRICATION_INSTALLATION]: FabricationStatus.FABRICATION,
  [FabricationStatus.WELDING]: FabricationStatus.WELDING_ASSEMBLY,
  [FabricationStatus.ASSEMBLY]: FabricationStatus.WELDING_ASSEMBLY,
  [FabricationStatus.READY_FOR_DELIVERY]: FabricationStatus.QUALITY_CHECK,
  [FabricationStatus.TURNOVER]: FabricationStatus.DONE,
};

export const SHOP_FABRICATION_STAGES = [
  FabricationStatus.MATERIAL_PREP,
  FabricationStatus.CUTTING,
  FabricationStatus.WELDING,
  FabricationStatus.ASSEMBLY,
  FabricationStatus.FINISHING,
  FabricationStatus.QUALITY_CHECK,
  FabricationStatus.READY_FOR_DELIVERY,
  FabricationStatus.DONE,
];

export function fabricationStageOrder(deliveryType?: string) {
  return deliveryType === DeliveryType.ON_SITE_INSTALLATION ? ON_SITE_FABRICATION_STAGES : SHOP_FABRICATION_STAGES;
}

/**
 * Fixed progress of each stage (team chat 2026-12-05): Quality Check reads 75% on both
 * lifecycles. Not started = 0%.
 */
export const SHOP_STAGE_PERCENT: Partial<Record<FabricationStatus, number>> = {
  [FabricationStatus.MATERIAL_PREP]: 10,
  [FabricationStatus.CUTTING]: 20,
  [FabricationStatus.WELDING]: 35,
  [FabricationStatus.ASSEMBLY]: 50,
  [FabricationStatus.FINISHING]: 65,
  [FabricationStatus.QUALITY_CHECK]: 75,
  [FabricationStatus.READY_FOR_DELIVERY]: 90,
  [FabricationStatus.DONE]: 100,
};

export const ON_SITE_STAGE_PERCENT: Partial<Record<FabricationStatus, number>> = {
  [FabricationStatus.FABRICATION]: 10,
  [FabricationStatus.WELDING_ASSEMBLY]: 40,
  [FabricationStatus.FINISHING]: 65,
  [FabricationStatus.QUALITY_CHECK]: 75,
  [FabricationStatus.INSTALLATION]: 90,
  [FabricationStatus.DONE]: 100,
};

export function fabricationStagePercent(stage: FabricationStatus | null | undefined, deliveryType?: string) {
  if (!stage) return 0;
  const table = deliveryType === DeliveryType.ON_SITE_INSTALLATION ? ON_SITE_STAGE_PERCENT : SHOP_STAGE_PERCENT;
  return table[stage] ?? 0;
}

/**
 * How far a track's fabrication is: the number of stages reached (0 before the first update) out
 * of the stage count, and the stage's fixed percent, with legacy on-site history normalized.
 */
export function fabricationProgress(latestStatus: string | undefined, deliveryType?: string) {
  const order = fabricationStageOrder(deliveryType);
  const stage = latestStatus ? normalizeFabricationStatus(latestStatus as FabricationStatus, deliveryType) : null;
  const index = stage ? order.indexOf(stage) : -1;
  const currentStage = stage && index >= 0 ? stage : null;
  return {
    currentStage,
    stageIndex: index + 1,
    stageCount: order.length,
    progressPercent: fabricationStagePercent(currentStage, deliveryType),
  };
}

/**
 * Overall percent of several tracks: their average, never 100 unless every track is Done.
 * Tracks marked `shared` (items reading the same project-level update) count once.
 */
export function overallFabricationPercent(tracks: Array<{ progressPercent: number; shared?: boolean }>) {
  const own = tracks.filter((track) => !track.shared);
  const shared = tracks.find((track) => track.shared);
  const counted = shared ? [...own, shared] : own;
  if (!counted.length) return 0;
  const average = Math.round(counted.reduce((sum, track) => sum + track.progressPercent, 0) / counted.length);
  return tracks.every((track) => track.progressPercent >= 100) ? 100 : Math.min(average, 99);
}

export function normalizeFabricationStatus(status: FabricationStatus, deliveryType?: string): FabricationStatus {
  return deliveryType === DeliveryType.ON_SITE_INSTALLATION
    ? LEGACY_ON_SITE_STATUSES[status] ?? status
    : status;
}

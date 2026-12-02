import type { Types } from 'mongoose';
import { Payment, PaymentPlan, Project, User } from '../../models/index.js';
import { AppError } from '../../utils/appError.js';
import { PaymentStageStatus, ProjectStatus, StaffAvailabilityStatus } from '../../utils/constants.js';
import { logger } from '../../utils/logger.js';
import { deadlineTime } from './fabrication-deadline.js';
import {
  announceReservedProjectStart, hasRequiredInitialFabricationPayment, paidAutoReservations, paidReservations, reconcileFabricationStart,
} from './fabrication-start.js';
import {
  autoAssignFabricationLead,
  listFabricationStaffWorkload,
  moveAutoReservation,
  type FabricationAutoAssignReason,
} from './projects.service.js';

// Panel note 2026-11-27: "Project assigned to fabricator nearest the completion", automatically.
// A paid project with no team gets a lead: someone free first, otherwise the fabricator whose
// eligible project has the earliest deadline. Quality Check also qualifies regardless of date.
// QA 2026-11-30: a team chosen by hand before the start is a reservation. Once paid, the project
// waits for its lead and is that lead's next project, before anything in the general line.
// 2026-12-02 ("nearest sa deadline", deadline = start + engineer working days): when nobody is
// free, the project is reserved at once for the busy fabricator whose workshop project has the
// nearest deadline. It starts at that deadline or Quality Check, or moves to someone free first.

type WorkloadMember = Awaited<ReturnType<typeof listFabricationStaffWorkload>>[number];

const isAway = (member: WorkloadMember) => member.workloadStatus === 'on_leave' || member.workloadStatus === 'unavailable';

const isTeamProject = (project: WorkloadMember['activeProjects'][number]) => project.roles.some((role) => role !== 'delivery_crew');

function fromProject(project: WorkloadMember['activeProjects'][number] | undefined) {
  return { _id: project?._id ?? '', projectNumber: project?.projectNumber, title: project?.title, stage: project?.currentStage ?? null, estimatedCompletionDate: project?.estimatedCompletionDate ?? null };
}

/**
 * The next lead from the workload list (already sorted free → nearest completion → busy by deadline
 * → away): the first person not on leave / unavailable whose team projects all qualify by deadline
 * or QC and who has no paid reservation waiting for them (that one is their next project).
 * `allowBusy` (a paid project nobody free can take): otherwise the busy one whose workshop project
 * has the nearest deadline (undated last); the project is reserved for them.
 */
export function pickAutoAssignLead(
  staff: WorkloadMember[],
  options: { allowBusy?: boolean } = {},
): { member: WorkloadMember; reason: FabricationAutoAssignReason } | null {
  const candidates = staff.filter((candidate) => !isAway(candidate) && !candidate.hasPaidReservation);
  const member = candidates.find((candidate) => candidate.teamStatus !== 'busy');
  if (!member) {
    const busy = options.allowBusy ? candidates[0] : undefined;
    if (!busy) return null;
    // The workshop project holding them: the latest deadline among those not yet eligible.
    const holding = busy.activeProjects
      .filter((project) => !project.nearCompletion && isTeamProject(project))
      .sort((a, b) => deadlineTime(b.estimatedCompletionDate) - deadlineTime(a.estimatedCompletionDate))[0];
    return { member: busy, reason: { kind: 'nearest_deadline', fromProject: fromProject(holding) } };
  }
  if (member.teamStatus === 'free') return { member, reason: { kind: 'free' } };

  const from = member.activeProjects
    .filter((project) => project.nearCompletion && isTeamProject(project))
    .sort((a, b) => deadlineTime(a.estimatedCompletionDate) - deadlineTime(b.estimatedCompletionDate))[0];
  return { member, reason: { kind: 'nearest_completion', fromProject: fromProject(from) } };
}

/**
 * When each project became ready: the latest verification among the payments of its required
 * first stage(s), else when its payment plan was created, else the project itself.
 */
async function readyTimes(projects: Array<{ _id: Types.ObjectId; createdAt?: Date }>) {
  const ids = projects.map((project) => project._id);
  const plans = await PaymentPlan.find({ projectId: { $in: ids } }).select('projectId stages.stageId createdAt').lean();
  const projectByStage = new Map<string, string>();
  const planCreated = new Map<string, number>();
  for (const plan of plans) {
    const projectId = String(plan.projectId);
    const firstStageId = plan.stages?.[0]?.stageId;
    if (firstStageId) projectByStage.set(firstStageId, projectId);
    const created = plan.createdAt ? new Date(plan.createdAt).getTime() : 0;
    planCreated.set(projectId, Math.max(planCreated.get(projectId) ?? 0, created));
  }

  const payments = projectByStage.size
    ? await Payment.find({ stageId: { $in: [...projectByStage.keys()] }, status: PaymentStageStatus.VERIFIED })
      .select('stageId verifiedAt').lean()
    : [];
  const verified = new Map<string, number>();
  for (const payment of payments) {
    const projectId = projectByStage.get(payment.stageId);
    if (!projectId || !payment.verifiedAt) continue;
    verified.set(projectId, Math.max(verified.get(projectId) ?? 0, new Date(payment.verifiedAt).getTime()));
  }

  return new Map(projects.map((project) => {
    const id = String(project._id);
    return [id, verified.get(id) || planCreated.get(id) || (project.createdAt ? new Date(project.createdAt).getTime() : 0)];
  }));
}

/** First in, first out: the project that became ready first at the front. */
async function inReadyOrder<T extends { _id: Types.ObjectId; createdAt?: Date }>(projects: T[]): Promise<T[]> {
  if (projects.length < 2) return projects;
  const readyAt = await readyTimes(projects);
  return projects
    .map((project, index) => ({ project, index, at: readyAt.get(String(project._id)) ?? 0 }))
    .sort((a, b) => (a.at - b.at) || (a.index - b.index))
    .map(({ project }) => project);
}

/** Paid projects without a lead, the one that became ready first at the front (first in, first out). */
export async function listProjectsWaitingForFabricator() {
  const candidates = await Project.find({ status: ProjectStatus.PAYMENT_PENDING, fabricationLeadId: null })
    .select('_id projectNumber title createdAt')
    .lean();
  const paid = [];
  for (const project of candidates) {
    if (await hasRequiredInitialFabricationPayment(project._id)) paid.push(project);
  }
  return inReadyOrder(paid);
}

/**
 * Paid reservations whose lead is free (or finishing) start now, each lead's earliest paid first.
 * A lead still busy, or locked at this moment, keeps all their reservations waiting in that order.
 */
export async function startReadyReservations(trigger: string): Promise<number> {
  const ordered = await inReadyOrder(await paidReservations());
  const passedLeads = new Set<string>();
  let started = 0;
  for (const reserved of ordered) {
    const leadId = String(reserved.fabricationLeadId);
    if (passedLeads.has(leadId)) continue;
    try {
      const result = await reconcileFabricationStart(reserved._id);
      if (result.activated && result.project) {
        started += 1;
        await announceReservedProjectStart(result.project);
        logger.info(`Started reserved project ${reserved.projectNumber || reserved._id} for its lead ${leadId} (${trigger})`);
      }
      if (result.activated || result.waitingFor || result.lockBusy) passedLeads.add(leadId);
    } catch (error) {
      passedLeads.add(leadId);
      logger.warn(`Reserved project ${reserved.projectNumber || reserved._id} could not start (${trigger})`, error);
    }
  }
  return started;
}

/**
 * Paid projects the system reserved for a busy lead, oldest first, go to someone who became free
 * (or reached a deadline / QC) first. Their old lead is still in the workshop at this point:
 * startReadyReservations just ran and started the ones whose lead is free.
 */
export async function moveAutoReservationsToFreeLeads(trigger: string): Promise<number> {
  const reserved = await inReadyOrder(await paidAutoReservations());
  let moved = 0;
  for (const project of reserved) {
    const fromLeadId = String(project.fabricationLeadId);
    const staff = await listFabricationStaffWorkload();
    if (staff.find((member) => member._id === fromLeadId)?.teamStatus !== 'busy') continue;
    const pick = pickAutoAssignLead(staff);
    if (!pick) break; // Nobody free: every reservation keeps its lead.
    try {
      if (await moveAutoReservation(String(project._id), fromLeadId, pick.member._id, pick.reason)) {
        moved += 1;
        logger.info(`Moved ${project.projectNumber || project._id} from ${fromLeadId} to ${pick.member._id} (${trigger}, ${pick.reason.kind})`);
      }
    } catch (error) {
      logger.warn(`Could not move the reservation of ${project.projectNumber || project._id} (${trigger})`, error);
    }
  }
  return moved;
}

/**
 * Starts the paid reservations whose lead is free, then gives every waiting paid project a lead
 * while someone qualifies. Safe to call any time and from several places at once (each start or
 * assignment re-checks under the fabricator's lock and only fills an empty lead). Never throws: a
 * failed auto-assign must not undo the payment or update that ran it.
 */
export async function autoAssignWaitingFabricationProjects(trigger: string): Promise<number> {
  let assigned = 0;
  try {
    assigned += await startReadyReservations(trigger);
    assigned += await moveAutoReservationsToFreeLeads(trigger);
    const waiting = await listProjectsWaitingForFabricator();
    for (const project of waiting) {
      // Fresh each time: the previous pick is now busy with the project it just got.
      const pick = pickAutoAssignLead(await listFabricationStaffWorkload(), { allowBusy: true });
      if (!pick) break; // Nobody left (away, or each already has a paid next project): the rest wait.
      try {
        const result = await autoAssignFabricationLead(String(project._id), pick.member._id, pick.reason);
        if (result) {
          assigned += 1;
          logger.info(`Auto-assigned ${pick.member._id} as lead of ${project.projectNumber || project._id} (${trigger}, ${pick.reason.kind})`);
        }
      } catch (error) {
        logger.warn(`Auto-assign skipped ${project.projectNumber || project._id} (${trigger})`, error);
      }
    }
  } catch (error) {
    logger.error(`Fabrication auto-assign failed (${trigger}):`, error);
  }
  return assigned;
}

// ── Where a project waiting for a fabricator stands (the engineer's / admin's waiting card) ──

/** The workshop project a busy fabricator is on: its stage and target finish. */
export interface QueueBlockingProject {
  projectId: string;
  projectNumber?: string;
  title?: string;
  currentStage: string | null;
  stageIndex: number;
  stageCount: number;
  estimatedCompletionDate: Date | string | null;
}

export type FabricationQueueStatus =
  | { kind: 'none' }
  | {
    kind: 'general';
    /** 1 = the next free fabricator takes it. */
    position: number;
    total: number;
    /** Who is expected to be free first (not away, no paid reservation of their own), or null. */
    nextFree: { staffId: string; name: string; canTakeNow: boolean; project: QueueBlockingProject | null } | null;
  }
  | {
    kind: 'reserved';
    paid: boolean;
    lead: { staffId: string; name: string; availability: 'available' | 'on_leave' | 'unavailable' | 'inactive' };
    /** Among the lead's paid reservations (1 = their next project); null while unpaid. */
    position: number | null;
    total: number;
    /** The lead's project still in the workshop, which this one waits for (null when they are free). */
    blocking: QueueBlockingProject | null;
  };

const memberName = (member: { firstName?: string; lastName?: string }) => `${member.firstName ?? ''} ${member.lastName ?? ''}`.trim() || 'A fabricator';

/** The project a member is still on in the workshop (lead or assistant, not yet at Quality Check). */
function workshopProjectOf(member: WorkloadMember | undefined): QueueBlockingProject | null {
  const project = member?.activeProjects.find((item) => !item.nearCompletion && item.roles.some((role) => role !== 'delivery_crew'));
  return project ? {
    projectId: project._id,
    projectNumber: project.projectNumber,
    title: project.title,
    currentStage: project.currentStage ?? null,
    stageIndex: project.stageIndex,
    stageCount: project.stageCount,
    estimatedCompletionDate: project.estimatedCompletionDate ?? null,
  } : null;
}

/**
 * For the waiting card (QA 2026-11-30, "pila + ipakita ang posisyon"): a paid project without a
 * lead gets its place in the line and who should be free first; a reserved project gets its place
 * among its lead's paid reservations and the workshop project it waits for.
 */
export async function getFabricationQueueStatus(projectId: string): Promise<FabricationQueueStatus> {
  const project = await Project.findById(projectId).select('status fabricationLeadId').lean();
  if (!project) throw AppError.notFound('Project not found');
  if (project.status !== ProjectStatus.PAYMENT_PENDING) return { kind: 'none' };

  if (!project.fabricationLeadId) {
    const waiting = await listProjectsWaitingForFabricator();
    const index = waiting.findIndex((item) => String(item._id) === projectId);
    if (index < 0) return { kind: 'none' };
    const next = (await listFabricationStaffWorkload()).find((member) => !isAway(member) && !member.hasPaidReservation);
    return {
      kind: 'general',
      position: index + 1,
      total: waiting.length,
      nextFree: next
        ? { staffId: next._id, name: memberName(next), canTakeNow: next.teamStatus !== 'busy', project: workshopProjectOf(next) }
        : null,
    };
  }

  const leadId = String(project.fabricationLeadId);
  const lead = await User.findById(leadId).select('firstName lastName isActive availabilityStatus').lean();
  const availability = !lead?.isActive ? 'inactive' as const
    : lead.availabilityStatus === StaffAvailabilityStatus.ON_LEAVE ? 'on_leave' as const
      : lead.availabilityStatus === StaffAvailabilityStatus.UNAVAILABLE ? 'unavailable' as const : 'available' as const;
  const leadInfo = { staffId: leadId, name: lead ? memberName(lead) : 'A fabricator', availability };
  const ordered = await inReadyOrder(await paidReservations([leadId]));
  const index = ordered.findIndex((item) => String(item._id) === projectId);
  const workload = (await listFabricationStaffWorkload()).find((member) => member._id === leadId);
  return {
    kind: 'reserved',
    paid: index >= 0,
    lead: leadInfo,
    position: index >= 0 ? index + 1 : null,
    total: ordered.length,
    blocking: workshopProjectOf(workload),
  };
}

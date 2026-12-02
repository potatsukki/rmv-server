import type { HydratedDocument, Types } from 'mongoose';
import { PaymentPlan } from '../../models/Payment.js';
import { AuditLog, Project, ProjectItem } from '../../models/index.js';
import type { IProject } from '../../models/Project.js';
import { AppError, ErrorCode } from '../../utils/appError.js';
import { AuditAction, DeliveryType, NotificationCategory, PaymentStageStatus, ProjectStatus } from '../../utils/constants.js';
import { logger } from '../../utils/logger.js';
import { projectStateMachine } from '../../utils/stateMachine.js';
import { withSalesDayLocks, type SalesDayLocks } from '../appointments/sales-day-lock.js';
import { createAndSendNotification, emitUserEvent, notifyUsers } from '../notifications/socket.service.js';
import { emitFabricationTeamChanged } from './fabrication-realtime.js';
import { findWorkshopConflicts, lockFabricators, type WorkshopConflict } from './fabrication-scheduling.js';
import { applyTargetFinishDate } from './target-finish.js';

type ProjectDocument = HydratedDocument<IProject>;

export async function hasRequiredInitialFabricationPayment(projectId: string | Types.ObjectId) {
  // A project-level plan covers the entire project, including combined plans for multiple items.
  const projectPlan = await PaymentPlan.findOne({ projectId, projectItemId: { $exists: false } });
  if (projectPlan) return projectPlan.stages[0]?.status === PaymentStageStatus.VERIFIED;

  const items = await ProjectItem.find({ projectId }).select('_id');
  if (!items.length) return false;

  const plans = await PaymentPlan.find({ projectId, projectItemId: { $in: items.map((item) => item._id) } });
  const verifiedItemIds = new Set(plans
    .filter((plan) => plan.stages[0]?.status === PaymentStageStatus.VERIFIED)
    .map((plan) => String(plan.projectItemId)));
  return plans.length === items.length && items.every((item) => verifiedItemIds.has(String(item._id)));
}

/**
 * The same rule as `hasRequiredInitialFabricationPayment` for many projects in two queries: the ids
 * of the projects whose required downpayment or full payment is verified.
 */
export async function paidProjectIds(projectIds: Array<string | Types.ObjectId>): Promise<Set<string>> {
  if (!projectIds.length) return new Set();
  const [plans, items] = await Promise.all([
    PaymentPlan.find({ projectId: { $in: projectIds } }).select('projectId projectItemId stages.status').lean(),
    ProjectItem.find({ projectId: { $in: projectIds } }).select('_id projectId').lean(),
  ]);
  const paid = new Set<string>();
  for (const projectId of new Set(projectIds.map(String))) {
    const own = plans.filter((plan) => String(plan.projectId) === projectId);
    const projectPlan = own.find((plan) => !plan.projectItemId);
    if (projectPlan) {
      if (projectPlan.stages?.[0]?.status === PaymentStageStatus.VERIFIED) paid.add(projectId);
      continue;
    }
    const itemIds = items.filter((item) => String(item.projectId) === projectId).map((item) => String(item._id));
    if (!itemIds.length) continue;
    const itemPlans = own.filter((plan) => plan.projectItemId && itemIds.includes(String(plan.projectItemId)));
    const verified = new Set(itemPlans
      .filter((plan) => plan.stages?.[0]?.status === PaymentStageStatus.VERIFIED)
      .map((plan) => String(plan.projectItemId)));
    if (itemPlans.length === itemIds.length && itemIds.every((id) => verified.has(id))) paid.add(projectId);
  }
  return paid;
}

/**
 * Reserved projects (QA 2026-11-30): payment pending with a lead chosen before the start, whose
 * required payment is verified. Each waits for its lead and is that lead's next project.
 */
export async function paidReservations(leadIds?: string[]) {
  const reserved = await Project.find({
    status: ProjectStatus.PAYMENT_PENDING,
    fabricationLeadId: leadIds ? { $in: leadIds } : { $ne: null },
  }).select('_id projectNumber title fabricationLeadId createdAt').lean();
  if (!reserved.length) return [];
  const paid = await paidProjectIds(reserved.map((project) => project._id));
  return reserved.filter((project) => paid.has(String(project._id)));
}

/** Paid reservations the SYSTEM made (nearest deadline), which may move to someone free first. */
export async function paidAutoReservations() {
  const reserved = await Project.find({
    status: ProjectStatus.PAYMENT_PENDING,
    fabricationLeadId: { $ne: null },
    fabricationAutoAssignedAt: { $ne: null },
  }).select('_id projectNumber title fabricationLeadId createdAt').lean();
  if (!reserved.length) return [];
  const paid = await paidProjectIds(reserved.map((project) => project._id));
  return reserved.filter((project) => paid.has(String(project._id)));
}

export async function enterPaymentPending(project: { _id: Types.ObjectId; status: ProjectStatus }) {
  if (project.status === ProjectStatus.PAYMENT_PENDING) return;
  projectStateMachine.assertTransition(project.status, ProjectStatus.PAYMENT_PENDING);
  await Project.updateOne(
    { _id: project._id, status: project.status },
    { $set: { status: ProjectStatus.PAYMENT_PENDING } },
  );
}

export interface FabricationStartResult {
  project: ProjectDocument | null;
  paymentReady: boolean;
  activated: boolean;
  /** Paid, but its lead is still on another project in the workshop: the project waits for them. */
  waitingFor?: WorkshopConflict;
  /** Assistants taken off at the start because they are still on another project in the workshop. */
  droppedAssistants?: WorkshopConflict[];
  /** One of the team's fabricators was being saved elsewhere: the next trigger (or sweep) starts it. */
  lockBusy?: boolean;
}

const sameIds = (a: unknown[] = [], b: unknown[] = []) => a.length === b.length
  && a.map(String).every((id) => b.map(String).includes(id));

/** Matches the assistants exactly as they were read (an empty list also matches a missing field). */
const assistantsAsRead = (assistantIds: unknown[] | undefined) => (assistantIds?.length
  ? { fabricationAssistantIds: assistantIds }
  : { $or: [{ fabricationAssistantIds: { $size: 0 } }, { fabricationAssistantIds: { $exists: false } }] });

/**
 * Starts a paid project whose team was chosen before the start, under the team's fabricator locks
 * (no overlap): only when its lead is free, i.e. not on another project in the workshop. A busy lead
 * keeps the project waiting for them; busy assistants come off the team.
 */
async function startReservedProject(projectId: string | Types.ObjectId, locks: SalesDayLocks)
  : Promise<Pick<FabricationStartResult, 'project' | 'activated' | 'waitingFor' | 'droppedAssistants'>> {
  // Read, lock the team, read again: the team may change while its locks are taken.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const project = await Project.findById(projectId);
    if (!project || project.status !== ProjectStatus.PAYMENT_PENDING || !project.fabricationLeadId) {
      return { project, activated: false };
    }
    const leadId = String(project.fabricationLeadId);
    const assistantIds = (project.fabricationAssistantIds || []).map(String);
    await lockFabricators(locks, [leadId, ...assistantIds], leadId);
    const fresh = await Project.findById(projectId);
    if (!fresh || fresh.status !== ProjectStatus.PAYMENT_PENDING || !fresh.fabricationLeadId) {
      return { project: fresh, activated: false };
    }
    if (String(fresh.fabricationLeadId) !== leadId || !sameIds(fresh.fabricationAssistantIds, assistantIds)) continue;

    const conflicts = await findWorkshopConflicts(String(fresh._id), [leadId, ...assistantIds]);
    const waitingFor = conflicts.find((conflict) => conflict.staffId === leadId);
    if (waitingFor) return { project: fresh, activated: false, waitingFor };

    const droppedAssistants = conflicts.filter((conflict, index) => conflict.staffId !== leadId
      && conflicts.findIndex((other) => other.staffId === conflict.staffId) === index);
    let ready: ProjectDocument | null = fresh;
    if (droppedAssistants.length) {
      const busy = new Set(droppedAssistants.map((conflict) => conflict.staffId));
      ready = await Project.findOneAndUpdate(
        { _id: fresh._id, status: ProjectStatus.PAYMENT_PENDING, fabricationLeadId: leadId, ...assistantsAsRead(fresh.fabricationAssistantIds) },
        { $set: { fabricationAssistantIds: assistantIds.filter((id) => !busy.has(id)) } },
        { returnDocument: 'after' },
      );
      if (!ready) continue;
    }

    projectStateMachine.assertTransition(ready.status, ProjectStatus.FABRICATION);
    const finishDateWasSet = Boolean(ready.estimatedCompletionDate);
    await applyTargetFinishDate(ready);
    const started = await Project.findOneAndUpdate(
      { _id: ready._id, status: ProjectStatus.PAYMENT_PENDING, fabricationLeadId: leadId },
      { $set: {
        status: ProjectStatus.FABRICATION,
        ...(!finishDateWasSet && ready.estimatedCompletionDate ? { estimatedCompletionDate: ready.estimatedCompletionDate } : {}),
      } },
      { returnDocument: 'after' },
    );
    return { project: started ?? await Project.findById(projectId), activated: Boolean(started), droppedAssistants };
  }
  return { project: await Project.findById(projectId), activated: false };
}

/** Tells the assistants taken off at the start why, and records it (System). */
async function announceDroppedAssistants(project: ProjectDocument, dropped: WorkshopConflict[]) {
  await AuditLog.create({
    action: AuditAction.FABRICATION_ASSIGNED,
    targetType: 'project',
    targetId: project._id,
    details: {
      change: 'assistants_dropped_at_start',
      removed: dropped.map((conflict) => ({ staffId: conflict.staffId, onProjectNumber: conflict.projectNumber })),
    },
  });
  for (const conflict of dropped) {
    await createAndSendNotification(
      conflict.staffId,
      NotificationCategory.FABRICATION,
      'Fabrication Assignment Changed',
      `You were taken off the team of "${project.title}" when it started, because you are still on ${conflict.projectNumber || conflict.title || 'another project'} in the workshop. The lead can add you again once that project reaches its target completion date or reaches Quality Check.`,
      `/projects/${project._id}`,
    );
  }
}

/**
 * Moves a project from payment pending to fabrication once its required payment is verified and it
 * has a lead who is free (no overlap; see `startReservedProject`). Safe to repeat, and never throws
 * because a fabricator is being saved elsewhere at the same moment (the next trigger starts it).
 * `locks`: the caller already holds fabricator locks (a team save), so they are reused.
 */
export async function reconcileFabricationStart(
  projectId: string | Types.ObjectId,
  options: { locks?: SalesDayLocks } = {},
): Promise<FabricationStartResult> {
  let project = await Project.findById(projectId);
  if (!project || ![ProjectStatus.PAYMENT_PENDING, ProjectStatus.FABRICATION].includes(project.status)) {
    return { project, paymentReady: false, activated: false };
  }

  const paymentReady = await hasRequiredInitialFabricationPayment(projectId);
  if (!paymentReady || !project.fabricationLeadId) return { project, paymentReady, activated: false };

  let activated = false;
  let waitingFor: WorkshopConflict | undefined;
  let droppedAssistants: WorkshopConflict[] = [];
  if (project.status === ProjectStatus.PAYMENT_PENDING) {
    try {
      const outcome = options.locks
        ? await startReservedProject(projectId, options.locks)
        : await withSalesDayLocks((locks) => startReservedProject(projectId, locks));
      activated = outcome.activated;
      waitingFor = outcome.waitingFor;
      droppedAssistants = outcome.droppedAssistants ?? [];
      project = outcome.project ?? await Project.findById(projectId);
    } catch (error) {
      if (error instanceof AppError && error.code === ErrorCode.SLOT_LOCKED) {
        logger.info(`Fabrication start of project ${String(projectId)} postponed: a fabricator lock is held`);
        return { project, paymentReady, activated: false, lockBusy: true };
      }
      throw error;
    }
  }

  if (project?.status === ProjectStatus.FABRICATION) {
    // Repeatable if a prior attempt saved the project phase but did not finish updating its items.
    await ProjectItem.updateMany(
      { projectId, status: ProjectStatus.PAYMENT_PENDING },
      { $set: { status: ProjectStatus.FABRICATION } },
    );
    if (activated) {
      const viewers = [project.customerId, project.fabricationLeadId, ...project.fabricationAssistantIds, ...project.engineerIds];
      for (const userId of new Set(viewers.filter(Boolean).map(String))) {
        emitUserEvent(userId, 'fabrication:update', { projectId: String(project._id) });
      }
      // Payment Pending → Fabrication changes the "waiting for payment" line in every picker.
      emitFabricationTeamChanged(project);
    }
  }
  if (project && droppedAssistants.length) {
    await announceDroppedAssistants(project, droppedAssistants);
    if (!activated) emitFabricationTeamChanged(project);
  }
  return { project, paymentReady, activated, waitingFor, droppedAssistants };
}

/**
 * A reserved project starts later than its payment (its lead finished the project before it): the
 * customer, the engineers and the team hear it now. The team's payment notice came with the payment.
 */
export async function announceReservedProjectStart(project: ProjectDocument) {
  const link = `/projects/${project._id}`;
  await notifyUsers(
    [project.customerId, ...(project.engineerIds || [])],
    NotificationCategory.FABRICATION,
    'Fabrication Updates Unlocked',
    `Fabrication of "${project.title}" has started with its reserved fabricator. Work updates can now be posted.`,
    link,
  );
  await notifyUsers(
    fabricationTeamOf(project),
    NotificationCategory.FABRICATION,
    'Fabrication Updates Unlocked',
    `Your reserved project "${project.title}" starts now. You can post the fabrication updates.`,
    `${link}/fabrication`,
  );
}

/**
 * Paid while its reserved lead is still busy (QA 2026-11-30, "isusunod siya pag bayad na"): the
 * project waits for that lead and is their next project. Lead, engineers and customer are told.
 */
async function announceReservationPaid(project: ProjectDocument, waitingFor: WorkshopConflict) {
  const link = `/projects/${project._id}`;
  const current = waitingFor.projectNumber || waitingFor.title || 'their current project';
  await createAndSendNotification(
    String(project.fabricationLeadId),
    NotificationCategory.FABRICATION,
    'Reserved Project Paid',
    `The required payment for ${project.projectNumber ? `${project.projectNumber} ` : ''}"${project.title}" is verified. It is your next project and starts automatically when ${current} reaches its target completion date or reaches Quality Check.`,
    link,
  );
  await notifyUsers(
    project.engineerIds || [],
    NotificationCategory.FABRICATION,
    'Waiting for the Reserved Fabricator',
    `The required payment for "${project.title}" is verified. ${waitingFor.name} starts it as soon as ${current} reaches its target completion date or reaches Quality Check. You can change the team in the project.`,
    link,
  );
  await createAndSendNotification(
    project.customerId,
    NotificationCategory.FABRICATION,
    'Fabrication Scheduled',
    `The required payment for "${project.title}" is verified. Your fabricator starts your project as soon as they finish their current project.`,
    link,
  );
  emitFabricationTeamChanged(project);
}

export async function handleInitialFabricationPaymentVerified(
  projectId: Types.ObjectId,
  plan: { stages: ReadonlyArray<{ status: PaymentStageStatus }> },
) {
  const { project, paymentReady, activated, waitingFor, lockBusy } = await reconcileFabricationStart(projectId);
  if (!project) return project;

  const link = `/projects/${project._id}`;
  if (activated) {
    await notifyUsers(
      [project.customerId, ...project.engineerIds],
      NotificationCategory.FABRICATION,
      'Fabrication Updates Unlocked',
      `The required payment for "${project.title}" is verified. The assigned fabrication team can now post work updates.`,
      link,
    );
    // The fabrication team's own notice is a payment notice (2026-11-28): it shows under Payments.
    const fullPayment = plan.stages.length === 1;
    await notifyUsers(
      fabricationTeamOf(project),
      NotificationCategory.PAYMENT,
      fullPayment ? 'Full Payment Verified' : '1st Payment Verified',
      fullPayment
        ? `The full payment for "${project.title}" is verified. You can start the fabrication updates; no stage will wait for payment.`
        : `The required downpayment for "${project.title}" is verified. You can start the fabrication updates.`,
      `${link}/fabrication`,
    );
  } else if (project.status === ProjectStatus.PAYMENT_PENDING && plan.stages[0]?.status === PaymentStageStatus.VERIFIED) {
    if (paymentReady && project.fabricationLeadId) {
      // A team chosen before the start: it waits for its lead (or for a fabricator lock held right
      // now, then the next trigger starts it and announces it).
      if (waitingFor) await announceReservationPaid(project, waitingFor);
      else if (lockBusy) logger.info(`Project ${project._id} is paid; its start waits for a fabricator lock`);
      return project;
    }
    if (paymentReady && !project.fabricationLeadId) {
      // Paid and waiting for a team: the system assigns the next free fabricator, or the one whose
      // project reached Quality Check (panel note 2026-11-27). The assignment sends its own notices.
      // Loaded lazily because projects.service imports this file.
      try {
        const { autoAssignWaitingFabricationProjects } = await import('./fabrication-auto-assign.js');
        await autoAssignWaitingFabricationProjects('payment_verified');
      } catch (error) {
        logger.error(`Fabrication auto-assign after payment failed for project ${project._id}`, error);
      }
      const latest = await Project.findById(project._id);
      if (latest?.fabricationLeadId) return latest;
    }
    await createAndSendNotification(
      project.customerId,
      NotificationCategory.SYSTEM,
      paymentReady ? 'Fabrication Team Assignment Pending' : 'Item Payment Verified',
      paymentReady
        ? `The required payment for "${project.title}" is verified. Your project is next in line for a fabricator, who is assigned as soon as one is available.`
        : `Payment for one item in "${project.title}" has been verified. Other items still need their required first payment.`,
      link,
    );
    if (paymentReady && !project.fabricationLeadId) {
      await notifyUsers(
        project.engineerIds,
        NotificationCategory.FABRICATION,
        'Waiting for a Fabricator',
        `The required payment for "${project.title}" is verified, but no fabricator is free yet. The system assigns a lead automatically when a fabricator is free or their project reaches its target completion date or reaches Quality Check. You can also assign the team now.`,
        link,
      );
      // A new project in line changes the "N projects waiting" of every open waiting card.
      emitFabricationTeamChanged(project);
    }
  }

  return project;
}

function fabricationTeamOf(project: { fabricationLeadId?: unknown; fabricationAssistantIds?: unknown[] }) {
  return [project.fabricationLeadId, ...(project.fabricationAssistantIds || [])] as Array<string | Types.ObjectId | null | undefined>;
}

/**
 * Payments (2026-11-28): the fabrication team hears, the moment the cashier verifies it, that a later
 * payment opened the next part of the lifecycle: the 2nd payment (Installation, or Ready for
 * Delivery for shop work) and the last one (Done). Same counting as the fabrication payment gate.
 * The downpayment has its own notice above. Shows under Payments.
 */
export async function notifyFabricationTeamPaymentVerified(
  projectId: string | Types.ObjectId,
  plan: {
    projectItemId?: unknown;
    stages: ReadonlyArray<{ stageId: string; label: string; status: PaymentStageStatus }>;
  },
  stageId: string | undefined,
) {
  const index = plan.stages.findIndex((stage) => stage.stageId === stageId);
  const stage = plan.stages[index];
  // Not a later payment, or only partly paid: nothing opened yet.
  if (index < 1 || !stage || stage.status !== PaymentStageStatus.VERIFIED) return;
  const total = plan.stages.length;
  const paid = plan.stages.filter((entry) => entry.status === PaymentStageStatus.VERIFIED).length;
  if (paid < Math.min(total, 2)) return;

  const project = await Project.findById(projectId).select('title deliveryType fabricationLeadId fabricationAssistantIds');
  if (!project?.fabricationLeadId) return;
  const item = plan.projectItemId ? await ProjectItem.findById(plan.projectItemId).select('title') : null;
  const what = `"${project.title}"${item?.title ? ` (${item.title})` : ''}`;
  const allPaid = paid === total;
  const nextStage = project.deliveryType === DeliveryType.ON_SITE_INSTALLATION ? 'Installation' : 'Ready for Delivery';
  await notifyUsers(
    fabricationTeamOf(project),
    NotificationCategory.PAYMENT,
    allPaid ? 'All Payments Verified' : '2nd Payment Verified',
    allPaid
      ? `All payments for ${what} are verified. No stage waits for payment any more, so you can continue up to Done.`
      : `The 2nd payment (${stage.label}) for ${what} is verified. You can continue to ${nextStage}.`,
    `/projects/${String(project._id)}/fabrication${plan.projectItemId ? `?projectItemId=${String(plan.projectItemId)}` : ''}`,
  );
}

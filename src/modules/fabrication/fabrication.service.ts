import {
  FabricationUpdate, FabricationItem, Project, ProjectItem, User, AuditLog, VisitReport,
} from '../../models/index.js';
import { PaymentPlan } from '../../models/Payment.js';
import { AppError, ErrorCode } from '../../utils/appError.js';
import {
  DeliveryType, FabricationStatus, PaymentStageStatus, ProjectStatus, AuditAction, NotificationCategory, Role,
} from '../../utils/constants.js';
import { getFabricationStateMachine, projectStateMachine } from '../../utils/stateMachine.js';
import { fabricationStageOrder, normalizeFabricationStatus } from '../../utils/fabricationLifecycle.js';
import type { IFabricationUpdate } from '../../models/FabricationUpdate.js';
import { VisitReportStatus } from '../../models/VisitReport.js';
import { createAndSendNotification, getIO, notifyUsers } from '../notifications/socket.service.js';
import { sendFabricationUpdateEmail, sendPaymentHeadsUpEmail, sendPaymentDueEmail, sendReadyForDeliveryEmail, sendProjectCompletedEmail } from '../notifications/email.service.js';
import { getPaymentActivationConfig } from '../config/config.service.js';
import { formatCurrency } from '../../utils/helpers.js';
import { logger } from '../../utils/logger.js';
import { assertFabricatorProjectAccess, isAssignedFabricationMember, usesFabricationProjectScope } from '../projects/projects.list-policy.js';
import { announceReservedProjectStart, hasRequiredInitialFabricationPayment, reconcileFabricationStart } from '../projects/fabrication-start.js';
import { assertProjectStaysOutOfWorkshop, stageIsNearCompletion } from '../projects/fabrication-scheduling.js';
import { emitFabricationTeamChanged } from '../projects/fabrication-realtime.js';
import { emitPaymentStagesUpdated } from '../reports/payment-stages-realtime.js';
import { withSalesDayLocks } from '../appointments/sales-day-lock.js';
import type { CreateFabricationUpdateInput, UpdateFabricationUpdateInput } from './fabrication.validation.js';

// ── Per-stage payment gating helpers ──

function getFabricationStageOrder(deliveryType?: string) {
  return fabricationStageOrder(deliveryType);
}

function normalizeFabricationUpdate(update: IFabricationUpdate, deliveryType?: string) {
  const status = normalizeFabricationStatus(update.status, deliveryType);
  return status === update.status ? update : { ...update.toObject(), status };
}

/**
 * For a given target fabrication status and total number of payment stages,
 * return the minimum number of payment stages that must be verified:
 * the down payment unlocks fabrication, the second payment is needed before
 * Installation (Ready for Delivery for shop work), and every stage before Done.
 */
function getRequiredPaidStages(targetStatus: FabricationStatus, totalPaymentStages: number, deliveryType?: string): number {
  if (totalPaymentStages <= 0) return 0;

  const stageOrder = getFabricationStageOrder(deliveryType);
  const targetIdx = stageOrder.indexOf(targetStatus);
  if (targetIdx === -1) return 0;
  if (targetStatus === FabricationStatus.DONE) return totalPaymentStages;

  const secondPaymentIdx = stageOrder.indexOf(deliveryType === DeliveryType.ON_SITE_INSTALLATION
    ? FabricationStatus.INSTALLATION
    : FabricationStatus.READY_FOR_DELIVERY);
  return Math.min(totalPaymentStages, targetIdx >= secondPaymentIdx ? 2 : 1);
}

/** Stages that take the work out of the shop, so a delivery / installation crew must be assigned first. */
export const CREW_GATED_STATUSES: FabricationStatus[] = [
  FabricationStatus.INSTALLATION,
  FabricationStatus.FABRICATION_INSTALLATION,
  FabricationStatus.READY_FOR_DELIVERY,
];

/** Only installation stages need RMV's own crew; Ready for Delivery goes out with a third-party courier. */
/**
 * The stage that waits for the customer's confirmation: Installation for on-site work (they confirm
 * the installation schedule; Installation follows Quality Check, so the banner only shows there), Done for a delivery (they confirm the order was received) and for
 * legacy projects without a delivery type.
 */
export function customerConfirmationGateStatus(deliveryType?: string): FabricationStatus {
  return deliveryType === DeliveryType.ON_SITE_INSTALLATION
    ? FabricationStatus.INSTALLATION
    : FabricationStatus.DONE;
}

export function deliveryCrewRequired(status: string) {
  return status === FabricationStatus.INSTALLATION || status === FabricationStatus.FABRICATION_INSTALLATION;
}

function itemScopedQuery(projectId: string, projectItemId?: string) {
  return projectItemId
    ? { projectId, projectItemId }
    : { projectId, projectItemId: { $exists: false } };
}

/**
 * The newest update of one track. An item without updates of its own continues from the
 * project-level stage (older projects posted their stages before they had items), the same way
 * the workshop rule reads it, so an item never starts over and sends its project back into the
 * workshop.
 */
async function findLatestTrackUpdate(projectId: string, projectItemId?: string) {
  const own = await FabricationUpdate.findOne(itemScopedQuery(projectId, projectItemId)).sort({ createdAt: -1 });
  if (own || !projectItemId) return own;
  return FabricationUpdate.findOne(itemScopedQuery(projectId)).sort({ createdAt: -1 });
}

// Multi-item projects pay through one combined project-level plan, so an item without its own plan uses that one.
async function findScopedPaymentPlan(projectId: string, projectItemId?: string) {
  return await PaymentPlan.findOne(itemScopedQuery(projectId, projectItemId))
    ?? (projectItemId ? PaymentPlan.findOne(itemScopedQuery(projectId)) : null);
}

// ── Fabrication Staff: Create Update ──

export async function createFabricationUpdate(
  input: CreateFabricationUpdateInput,
  actorId: string,
  actorRoles: Role[],
  ip?: string,
  ua?: string,
) {
  let project = await Project.findById(input.projectId);
  if (!project) throw AppError.notFound('Project not found');

  // Admins can post updates to any project. Engineers and the fabrication or delivery team must be assigned.
  const isAdmin = actorRoles.includes(Role.ADMIN);
  const isEngineer = actorRoles.includes(Role.ENGINEER)
    && project.engineerIds?.some((id) => id.toString() === actorId);
  if (!isAdmin && !isEngineer && !isAssignedFabricationMember(project, actorId)) {
    throw AppError.forbidden('You are not assigned to this project');
  }

  let projectItem: any = null;
  if (input.projectItemId) {
    projectItem = await ProjectItem.findOne({ _id: input.projectItemId, projectId: project._id });
    if (!projectItem) throw AppError.notFound('Project item not found');
  }

  let waitingFor: { projectNumber?: string; title?: string } | undefined;
  if (project.status === ProjectStatus.PAYMENT_PENDING && project.fabricationLeadId) {
    // A normal update can resume a paid project stranded before the phase transition, or start a
    // paid reservation whose lead is free now (QA 2026-11-30); a busy lead keeps it waiting.
    const start = await reconcileFabricationStart(input.projectId);
    project = start.project ?? project;
    waitingFor = start.waitingFor;
    if (start.activated && start.project) await announceReservedProjectStart(start.project);
  }

  const itemReadyForFabrication = Boolean(
    projectItem && [ProjectStatus.FABRICATION, ProjectStatus.COMPLETED].includes(projectItem.status),
  );

  if (project.status !== ProjectStatus.FABRICATION && !itemReadyForFabrication) {
    throw AppError.badRequest(
      waitingFor
        ? `This project starts when ${waitingFor.projectNumber || waitingFor.title || 'the lead\'s current project'} reaches Quality Check. Finish that project first.`
        : input.projectItemId ? 'This project item is not in fabrication phase' : 'Project is not in fabrication phase',
      ErrorCode.FABRICATION_NOT_IN_PHASE,
      { helpPath: '/help/projects-fabrication/fabrication-gates-and-payments#overview' },
    );
  }

  // Get current fabrication status (from latest update or queued)
  const latestUpdate = await findLatestTrackUpdate(input.projectId, input.projectItemId);

  const deliveryType = project.deliveryType;
  const currentStatus = normalizeFabricationStatus(latestUpdate?.status || FabricationStatus.QUEUED, deliveryType);
  const terminalStatus = FabricationStatus.DONE;

  // Validate status transition (forward-only)
  getFabricationStateMachine(deliveryType).assertTransition(currentStatus, input.status);

  // Per-stage payment gate: require proportional payment stages to be verified
  const plan = await findScopedPaymentPlan(input.projectId, input.projectItemId);
  if (plan && plan.stages.length > 0) {
    const requiredPaid = getRequiredPaidStages(input.status, plan.stages.length, deliveryType);
    const actualPaid = plan.stages.filter(s => s.status === PaymentStageStatus.VERIFIED).length;
    if (actualPaid < requiredPaid) {
      const nextUnpaid = plan.stages.find(s => s.status !== PaymentStageStatus.VERIFIED);
      throw AppError.badRequest(
        `Cannot advance to ${input.status.replace(/_/g, ' ')} — payment stage "${nextUnpaid?.label || `Stage ${actualPaid + 1}`}" must be verified first (${actualPaid}/${requiredPaid} required stages paid)`,
        ErrorCode.FABRICATION_PAYMENT_GATE,
        { helpPath: '/help/projects-fabrication/fabrication-gates-and-payments#checklist' },
      );
    }
  }

  // Workshop stages run without a schedule. Installation needs RMV's crew and the date; a delivery
  // (third-party courier) needs the date only.
  const crewRequired = deliveryCrewRequired(input.status);
  if (
    CREW_GATED_STATUSES.includes(input.status as FabricationStatus)
    && ((crewRequired && !(project.deliveryCrewIds || []).length) || !project.deliverySchedule?.date)
  ) {
    throw AppError.badRequest(
      crewRequired
        ? `Assign the installation crew and date before moving to ${input.status.replace(/_/g, ' ')}.`
        : `Set the delivery date before moving to ${input.status.replace(/_/g, ' ')}.`,
      ErrorCode.FABRICATION_CREW_REQUIRED,
      { helpPath: '/help/projects-fabrication/fabrication-gates-and-payments#checklist' },
    );
  }

  // Customer confirmation gate: on-site work waits for the customer to confirm the installation
  // schedule before Installation; a delivery waits for the customer to confirm the order was
  // received before Done. Legacy projects without a delivery type keep the gate at Done.
  if (input.status === customerConfirmationGateStatus(deliveryType)) {
    const projectItem = input.projectItemId
      ? await ProjectItem.findOne({ _id: input.projectItemId, projectId: input.projectId })
      : null;
    const customerConfirmed = projectItem
      ? Boolean((projectItem as any).installationConfirmedAt)
      : Boolean((project as any).installationConfirmedAt);

    if (!customerConfirmed) {
      throw AppError.badRequest(
        deliveryType === DeliveryType.ON_SITE_INSTALLATION
          ? 'Customer must confirm the installation schedule before moving to Installation'
          : deliveryType === DeliveryType.SHOP_FABRICATED
            ? 'Customer must confirm they received the order before marking it as Done'
            : 'Customer must confirm the installation schedule before marking the project as Done',
        ErrorCode.FABRICATION_INSTALLATION_NOT_CONFIRMED,
        { helpPath: '/help/projects-fabrication/fabrication-lifecycle#checklist' },
      );
    }
  }

  // Saved under the team's locks when it would send a near-complete project back into the workshop
  // (refused if a team member already took the next project); the locks end before the notices.
  const update = await withSalesDayLocks(async (locks) => {
    await assertProjectStaysOutOfWorkshop(
      project,
      { withLatest: { projectId: project._id, projectItemId: input.projectItemId, status: input.status } },
      locks,
      actorId,
      'post',
    );
    return FabricationUpdate.create({
      projectId: input.projectId,
      projectItemId: input.projectItemId,
      status: input.status,
      notes: input.notes,
      photoKeys: input.photoKeys,
      updatedBy: actorId,
    });
  });

  await AuditLog.create({
    action: AuditAction.FABRICATION_UPDATED,
    actorId,
    targetType: 'fabrication_update',
    targetId: update._id,
    details: { projectId: input.projectId, from: currentStatus, to: input.status },
    ipAddress: ip,
    userAgent: ua,
  });
  let shouldCompleteParentProject = input.status === terminalStatus && !input.projectItemId;
  if (input.projectItemId) {
    await ProjectItem.findByIdAndUpdate(input.projectItemId, {
      $set: {
        status: input.status === terminalStatus
          ? ProjectStatus.COMPLETED
          : ProjectStatus.FABRICATION,
      },
    });
    if (input.status === terminalStatus) {
      const remainingOpenItems = await ProjectItem.countDocuments({
        projectId: project._id,
        _id: { $ne: input.projectItemId },
        status: { $ne: ProjectStatus.COMPLETED },
      });
      shouldCompleteParentProject = remainingOpenItems === 0;
    }
  }

  // Notify customer
  const customer = await User.findById(project.customerId);
  if (customer) {
    const statusLabels: Record<string, string> = {
      [FabricationStatus.MATERIAL_PREP]: 'Material Preparation',
      [FabricationStatus.CUTTING]: 'Cutting',
      [FabricationStatus.WELDING]: 'Welding',
      [FabricationStatus.ASSEMBLY]: 'Assembly',
      [FabricationStatus.FABRICATION]: 'Preparing Materials',
      [FabricationStatus.WELDING_ASSEMBLY]: 'Welding / Assembly',
      [FabricationStatus.INSTALLATION]: 'Installation',
      [FabricationStatus.FINISHING]: 'Finishing',
      [FabricationStatus.QUALITY_CHECK]: 'Quality Check',
      [FabricationStatus.READY_FOR_DELIVERY]: 'Ready for Delivery',
      [FabricationStatus.DONE]: 'Done',
    };

    if (input.status === FabricationStatus.READY_FOR_DELIVERY && deliveryType === DeliveryType.SHOP_FABRICATED) {
      // The customer confirms receipt in the project before the order can be marked Done.
      await createAndSendNotification(
        project.customerId,
        NotificationCategory.FABRICATION,
        'Your Order Is On Its Way',
        `"${project.title}" is ready for delivery. Please confirm in the project once you receive your order.`,
        `/projects/${project._id}/fabrication`,
      );
      await sendFabricationUpdateEmail(customer.email, {
        projectTitle: project.title,
        status: statusLabels[input.status] || input.status,
        notes: input.notes,
        projectId: project._id.toString(),
      });
    } else if (input.status === FabricationStatus.READY_FOR_DELIVERY && !deliveryType) {
      // Dedicated high-priority notification + email with CTA
      await createAndSendNotification(
        project.customerId,
        NotificationCategory.PROJECT,
        'Your Project is Ready for Delivery!',
        `"${project.title}" has completed fabrication. Please confirm your installation schedule to proceed.`,
        `/projects/${project._id}/fabrication`,
      );
      await sendReadyForDeliveryEmail(customer.email, {
        projectTitle: project.title,
        projectId: project._id.toString(),
      });
    } else if (input.status === terminalStatus && shouldCompleteParentProject) {
      // Completion notification + email
      await createAndSendNotification(
        project.customerId,
        NotificationCategory.PROJECT,
        'Project Complete!',
        deliveryType === DeliveryType.SHOP_FABRICATED
          ? `Your project "${project.title}" has been successfully delivered and is now complete.`
          : `Your project "${project.title}" has been successfully installed and turned over.`,
        `/projects/${project._id}`,
      );
      await sendProjectCompletedEmail(customer.email, {
        projectTitle: project.title,
        projectId: project._id.toString(),
      });
    } else {
      // Generic fabrication progress update
      await createAndSendNotification(
        project.customerId,
        NotificationCategory.FABRICATION,
        'Fabrication Update',
        `Your project "${project.title}" is now in: ${statusLabels[input.status] || input.status}`,
        `/projects/${project._id}/fabrication`,
      );
      await sendFabricationUpdateEmail(customer.email, {
        projectTitle: project.title,
        status: statusLabels[input.status] || input.status,
        notes: input.notes,
        projectId: project._id.toString(),
      });
    }
  }

  // ── Emit real-time event to all project stakeholders ──
  try {
    const io = getIO();
    const projectIdStr = String(project._id);
    const rooms = new Set<string>();
    rooms.add(`user:${project.customerId}`);
    if (project.fabricationLeadId && project.fabricationLeadId.toString() !== actorId) {
      rooms.add(`user:${project.fabricationLeadId}`);
    }
    for (const id of [...(project.fabricationAssistantIds || []), ...(project.deliveryCrewIds || [])]) {
      if (id.toString() !== actorId) rooms.add(`user:${id}`);
    }
    for (const id of ((project as any).engineerIds || [])) {
      if (id.toString() !== actorId) rooms.add(`user:${id}`);
    }
    for (const room of rooms) {
      io.to(room).emit('fabrication:update', { projectId: projectIdStr });
    }
  } catch (err) {
    logger.warn('Failed to emit fabrication:update socket event', err);
  }

  // ── Payment Activation: check if this fabrication status triggers payment stages ──
  if (plan && plan.stages.length > 1) {
    try {
      const activationCfg = await getPaymentActivationConfig();
      const { activationMap, headsUpMap } = activationCfg;
      let planDirty = false;
      let stageActivated = false;

      for (let i = 0; i < plan.stages.length; i++) {
        const stage = plan.stages[i];

        // Skip already activated, verified, or proof-submitted stages
        if (stage.activatedAt || stage.status === PaymentStageStatus.VERIFIED || stage.status === PaymentStageStatus.PROOF_SUBMITTED) {
          continue;
        }

        // ── Activation trigger: stage becomes due ──
        const activationTrigger = activationMap[i] ?? null;
        const normalizedActivationTrigger = activationTrigger
          ? normalizeFabricationStatus(activationTrigger as FabricationStatus, deliveryType)
          : null;
        if (normalizedActivationTrigger && normalizedActivationTrigger === input.status) {
          stage.activatedAt = new Date();
          planDirty = true;
          stageActivated = true;

          // Notify customer: payment is now due
          if (customer) {
            await createAndSendNotification(
              project.customerId,
              NotificationCategory.PAYMENT,
              'Payment Now Due',
              `Payment for "${stage.label}" (${formatCurrency(stage.amount)}) is now due for project "${project.title}".`,
              `/projects/${project._id}/payments`,
            );
            await sendPaymentDueEmail(customer.email, {
              projectTitle: project.title,
              stageLabel: stage.label,
              amount: formatCurrency(stage.amount),
              projectId: project._id.toString(),
              paymentStageId: stage.stageId,
            });
          }

          logger.info(`Payment stage ${i} (${stage.label}) activated for project ${project._id} at fabrication status ${input.status}`);
        }

        // ── Heads-up trigger: advance notice (stage stays locked) ──
        const headsUpTrigger = headsUpMap[i] ?? null;
        const normalizedHeadsUpTrigger = headsUpTrigger
          ? normalizeFabricationStatus(headsUpTrigger as FabricationStatus, deliveryType)
          : null;
        if (normalizedHeadsUpTrigger && normalizedHeadsUpTrigger === input.status && !stage.headsUpSentAt) {
          stage.headsUpSentAt = new Date();
          planDirty = true;

          if (customer) {
            const statusLabel = input.status === FabricationStatus.WELDING_ASSEMBLY
              ? 'Welding / Assembly'
              : input.status.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
            await createAndSendNotification(
              project.customerId,
              NotificationCategory.PAYMENT,
              'Upcoming Payment Notice',
              `Heads up! Payment for "${stage.label}" (${formatCurrency(stage.amount)}) will be due soon for project "${project.title}".`,
              `/projects/${project._id}/payments`,
            );
            await sendPaymentHeadsUpEmail(customer.email, {
              projectTitle: project.title,
              stageLabel: stage.label,
              amount: formatCurrency(stage.amount),
              fabricationStatus: statusLabel,
              projectId: project._id.toString(),
              paymentStageId: stage.stageId,
            });
          }

          logger.info(`Heads-up sent for payment stage ${i} (${stage.label}) of project ${project._id} at fabrication status ${input.status}`);
        }
      }

      if (planDirty) {
        await plan.save();
        // A stage that just became due moves from Not Yet Due to Due Now on the Payment Stages chart.
        if (stageActivated) emitPaymentStagesUpdated('payment_stage_activated', project._id);
      }
    } catch (err) {
      // Payment activation errors should NOT block fabrication updates
      logger.error('Payment activation check failed', err);
    }
  }

  // The final lifecycle marker transitions the parent project to completed.
  if (input.status === terminalStatus && shouldCompleteParentProject) {
    projectStateMachine.assertTransition(project.status, ProjectStatus.COMPLETED);
    project.status = ProjectStatus.COMPLETED;
    await project.save();

    await AuditLog.create({
      action: AuditAction.PROJECT_COMPLETED,
      actorId,
      targetType: 'project',
      targetId: project._id,
      ipAddress: ip,
      userAgent: ua,
    });
  }

  // Staff on the project follow fabrication too (the customer is told above), except whoever posted it.
  await notifyUsers(
    [project.salesStaffId, ...(project.engineerIds || []), project.fabricationLeadId],
    NotificationCategory.FABRICATION,
    'Fabrication Update',
    `"${project.title}" moved to ${String(input.status).replace(/_/g, ' ')}${projectItem?.label ? ` (${projectItem.label})` : ''}.`,
    `/projects/${project._id}/fabrication`,
    { excludeUserId: actorId },
  );

  // Every picker shows this project's stage, and Quality Check / Done frees its team: realtime.
  emitFabricationTeamChanged(project);

  // Quality Check or later can free this team for the next paid project waiting for a fabricator
  // (panel note 2026-11-27). Loaded lazily because projects.service imports this file; a failure
  // is logged and never undoes the update.
  if (stageIsNearCompletion(input.status, deliveryType)) {
    try {
      const { autoAssignWaitingFabricationProjects } = await import('../projects/fabrication-auto-assign.js');
      await autoAssignWaitingFabricationProjects('fabrication_update');
    } catch (error) {
      logger.error(`Fabrication auto-assign after an update of project ${project._id} failed`, error);
    }
  }

  return update;
}

// ── Edit a Fabrication Update (notes + photos only, author or admin) ──

export async function updateFabricationUpdate(
  id: string,
  input: UpdateFabricationUpdateInput,
  actorId: string,
  actorRoles: Role[],
) {
  const update = await FabricationUpdate.findById(id);
  if (!update) throw AppError.notFound('Fabrication update not found');

  const isAdmin = actorRoles.includes(Role.ADMIN);
  if (!isAdmin && update.updatedBy.toString() !== actorId) {
    throw AppError.forbidden('You can only edit your own updates');
  }

  const project = await Project.findById(update.projectId)
    .select('customerId fabricationLeadId fabricationAssistantIds deliveryCrewIds engineerIds deliveryType');
  assertFabricatorProjectAccess(project ?? {}, actorId, actorRoles);

  if (input.notes !== undefined) update.notes = input.notes;
  if (input.photoKeys !== undefined) update.photoKeys = input.photoKeys;
  await update.save();

  await AuditLog.create({
    action: AuditAction.FABRICATION_UPDATED,
    actorId,
    targetType: 'fabrication_update',
    targetId: update._id,
    details: { edited: true, changes: input },
  });

  // Notify stakeholders in real-time
  try {
    const io = getIO();
    if (project) {
      const rooms = new Set<string>();
      rooms.add(`user:${project.customerId}`);
      if (project.fabricationLeadId) rooms.add(`user:${project.fabricationLeadId}`);
      for (const sid of [...(project.fabricationAssistantIds || []), ...(project.deliveryCrewIds || [])]) rooms.add(`user:${sid}`);
      for (const sid of ((project as any).engineerIds || [])) rooms.add(`user:${sid}`);
      rooms.delete(`user:${actorId}`);
      for (const room of rooms) io.to(room).emit('fabrication:update', { projectId: String(update.projectId) });
    }
  } catch (err) {
    logger.warn('Failed to emit fabrication:update on edit', err);
  }

  return normalizeFabricationUpdate(update, project?.deliveryType);
}

// ── Delete a Fabrication Update (author or admin only) ──

export async function deleteFabricationUpdate(
  id: string,
  actorId: string,
  actorRoles: Role[],
) {
  const update = await FabricationUpdate.findById(id);
  if (!update) throw AppError.notFound('Fabrication update not found');

  const isAdmin = actorRoles.includes(Role.ADMIN);
  if (!isAdmin && update.updatedBy.toString() !== actorId) {
    throw AppError.forbidden('You can only delete your own updates');
  }

  const projectId = String(update.projectId);
  if (usesFabricationProjectScope(actorRoles)) {
    await assertFabricationProjectAccess(projectId, actorId, actorRoles);
  }
  // No overlap: deleting the update that took a project to Quality Check sends it back into the
  // workshop, which is refused while its team already took the next project (checked under the
  // team's locks, so an auto-assign for them can't slip in between).
  const teamProject = await Project.findById(projectId)
    .select('projectNumber title status deliveryType customerId salesStaffId fabricationLeadId fabricationAssistantIds');
  await withSalesDayLocks(async (locks) => {
    if (teamProject) {
      await assertProjectStaysOutOfWorkshop(teamProject, { excludeUpdateIds: [update._id] }, locks, actorId, 'delete');
    }
    await FabricationUpdate.findByIdAndDelete(id);
  });
  if (teamProject) emitFabricationTeamChanged(teamProject);

  await AuditLog.create({
    action: AuditAction.FABRICATION_UPDATED,
    actorId,
    targetType: 'fabrication_update',
    targetId: update._id,
    details: { deleted: true },
  });

  // Notify stakeholders in real-time
  try {
    const io = getIO();
    const project = await Project.findById(projectId)
      .select('customerId fabricationLeadId fabricationAssistantIds deliveryCrewIds engineerIds');
    if (project) {
      const rooms = new Set<string>();
      rooms.add(`user:${project.customerId}`);
      if (project.fabricationLeadId) rooms.add(`user:${project.fabricationLeadId}`);
      for (const sid of [...(project.fabricationAssistantIds || []), ...(project.deliveryCrewIds || [])]) rooms.add(`user:${sid}`);
      for (const sid of ((project as any).engineerIds || [])) rooms.add(`user:${sid}`);
      rooms.delete(`user:${actorId}`);
      for (const room of rooms) io.to(room).emit('fabrication:update', { projectId });
    }
  } catch (err) {
    logger.warn('Failed to emit fabrication:update on delete', err);
  }

  return { id };
}

// ── List Fabrication Updates for a Project ──

async function assertFabricationProjectAccess(
  projectId: string,
  actorId: string,
  actorRoles: Role[],
): Promise<DeliveryType | undefined> {
  const project = await Project.findById(projectId)
    .select('customerId salesStaffId engineerIds fabricationLeadId fabricationAssistantIds deliveryCrewIds status deliveryType');
  if (!project) throw AppError.notFound('Project not found');
  assertFabricatorProjectAccess(project, actorId, actorRoles);

  if (actorRoles.includes(Role.ADMIN)) return project.deliveryType;

  if (actorRoles.includes(Role.CUSTOMER) && project.customerId.toString() === actorId) return project.deliveryType;
  if (actorRoles.includes(Role.SALES_STAFF) && project.salesStaffId?.toString() === actorId) return project.deliveryType;

  if (actorRoles.includes(Role.ENGINEER)) return project.deliveryType;
  // Cashiers follow the project's progress (read-only); posting updates stays fabrication/engineer/admin.
  if (actorRoles.includes(Role.CASHIER)) return project.deliveryType;

  if (actorRoles.includes(Role.FABRICATION_STAFF) && isAssignedFabricationMember(project, actorId)) return project.deliveryType;

  throw AppError.forbidden('Access denied');
}

/**
 * Seeds fabrication items for a project based on its latest approved VisitReport.
 * If no report is found, it creates a single generic "Main Fabrication Task".
 */
export async function seedFabricationItems(projectId: string) {
  const project = await Project.findById(projectId);
  if (!project) {
    logger.error(`Cannot seed fabrication items: Project ${projectId} not found`);
    return;
  }

  // Check if items already exist to avoid double seeding
  const existingCount = await FabricationItem.countDocuments({ projectId });
  if (existingCount > 0) {
    logger.info(`Fabrication items already exist for project ${projectId}. Skipping seeding.`);
    return;
  }

  // Use only reports explicitly linked to this project.
  const latestReport = await VisitReport.findOne({
    $or: [
      { linkedProjectId: project._id },
      ...(project.visitReportId ? [{ _id: project.visitReportId }] : []),
    ],
    status: { $in: [VisitReportStatus.SUBMITTED, VisitReportStatus.COMPLETED] },
  }).sort({ createdAt: -1 });

  const lineItems = project.lineItems?.length ? project.lineItems : latestReport?.lineItems;
  if (lineItems?.length) {
    // Generate items from line items
    const items = lineItems.map(li => ({
      projectId: project._id,
      title: li.label,
      description: li.notes || '',
      quantity: li.quantity || 1,
      isCompleted: false,
    }));

    await FabricationItem.insertMany(items);
    logger.info(`Seeded ${items.length} fabrication items for project ${projectId} from its component measurements`);
  } else {
    // Fallback: create generic item
    await FabricationItem.create({
      projectId: project._id,
      title: 'Main Fabrication Task',
      description: project.description || 'General fabrication and assembly',
      quantity: project.quantity || 1,
      isCompleted: false,
    });
    logger.warn(`No VisitReport line items found for project ${projectId}. Seeded generic fabrication task.`);
  }
}

export async function listFabricationUpdates(
  projectId: string,
  actorId: string,
  actorRoles: Role[],
  projectItemId?: string,
) {
  const deliveryType = await assertFabricationProjectAccess(projectId, actorId, actorRoles);
  const updates = await FabricationUpdate.find(itemScopedQuery(projectId, projectItemId))
    .populate('updatedBy', 'firstName lastName')
    .sort({ createdAt: 1 });
  return updates.map((update) => normalizeFabricationUpdate(update, deliveryType));
}

// ── Get Latest Fabrication Status ──

export async function getLatestFabricationStatus(
  projectId: string,
  actorId: string,
  actorRoles: Role[],
  projectItemId?: string,
) {
  const deliveryType = await assertFabricationProjectAccess(projectId, actorId, actorRoles);
  // Same reading as a new update: an item without its own updates continues from the project level.
  const ownLatest = await FabricationUpdate.findOne(itemScopedQuery(projectId, projectItemId))
    .sort({ createdAt: -1 })
    .populate('updatedBy', 'firstName lastName');
  const latest = ownLatest ?? (projectItemId
    ? await FabricationUpdate.findOne(itemScopedQuery(projectId))
      .sort({ createdAt: -1 })
      .populate('updatedBy', 'firstName lastName')
    : null);

  // Check payment gate — per-stage info
  const plan = await findScopedPaymentPlan(projectId, projectItemId);
  const crewProject = await Project.findById(projectId).select('deliveryCrewIds deliverySchedule status fabricationLeadId');
  const hasCrew = Boolean(crewProject?.deliveryCrewIds?.length);
  const hasDeliveryDate = Boolean(crewProject?.deliverySchedule?.date);
  const totalStages = plan ? plan.stages.length : 0;
  const paidCount = plan ? plan.stages.filter(s => s.status === PaymentStageStatus.VERIFIED).length : 0;
  const allPaid = totalStages > 0 && paidCount === totalStages;
  const unpaidCount = totalStages - paidCount;
  const readyToStart = crewProject?.status === ProjectStatus.PAYMENT_PENDING
    && Boolean(crewProject.fabricationLeadId)
    && await hasRequiredInitialFabricationPayment(projectId);

  // Build per-transition gate requirements
  const currentStatus = normalizeFabricationStatus(latest?.status || FabricationStatus.QUEUED, deliveryType);
  const allowedTransitions = getFabricationStateMachine(deliveryType).getAllowed(currentStatus);

  const stageGates: Record<string, { requiredPaid: number; currentPaid: number; blocked: boolean; nextUnpaidLabel?: string }> = {};
  if (totalStages > 0) {
    for (const transition of allowedTransitions) {
      const requiredPaid = getRequiredPaidStages(transition as FabricationStatus, totalStages, deliveryType);
      const blocked = paidCount < requiredPaid;
      const nextUnpaid = blocked ? plan!.stages.find(s => s.status !== PaymentStageStatus.VERIFIED) : undefined;
      stageGates[transition] = {
        requiredPaid,
        currentPaid: paidCount,
        blocked,
        nextUnpaidLabel: nextUnpaid?.label,
      };
    }
  }

  return {
    deliveryType: deliveryType || DeliveryType.SHOP_FABRICATED,
    lifecycleStatuses: getFabricationStageOrder(deliveryType),
    requiresInstallationConfirmation: deliveryType !== DeliveryType.SHOP_FABRICATED,
    confirmationGateStatus: customerConfirmationGateStatus(deliveryType),
    currentStatus,
    latestUpdate: latest ? normalizeFabricationUpdate(latest, deliveryType) : null,
    allowedTransitions,
    crewGate: {
      hasCrew,
      hasDeliveryDate,
      gatedStatuses: CREW_GATED_STATUSES,
      crewRequired: deliveryType === DeliveryType.ON_SITE_INSTALLATION,
    },
    paymentGate: {
      readyToStart,
      allPaid,
      unpaidCount,
      paidCount,
      totalStages,
      stageGates,
    },
  };
}

// ── Get Fabrication Update by ID ──

export async function getFabricationUpdateById(
  updateId: string,
  actorId: string,
  actorRoles: Role[],
) {
  const update = await FabricationUpdate.findById(updateId)
    .populate('updatedBy', 'firstName lastName');
  if (!update) throw AppError.notFound('Fabrication update not found');
  const deliveryType = await assertFabricationProjectAccess(update.projectId.toString(), actorId, actorRoles);
  return normalizeFabricationUpdate(update, deliveryType);
}

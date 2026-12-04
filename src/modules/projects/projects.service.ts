import {
  Project, ProjectItem, Appointment, User, AuditLog, VisitReport, FabricationUpdate,
} from '../../models/index.js';
import { fabricationProgress } from '../../utils/fabricationLifecycle.js';
import { PaymentPlan } from '../../models/Payment.js';
import { Blueprint } from '../../models/Blueprint.js';
import { AppError, ErrorCode } from '../../utils/appError.js';
import {
  ContractStatus, DeliveryType, FabricationStatus, ProjectStatus, AppointmentStatus, AppointmentAttendanceStatus, AppointmentType, Role, AuditAction, NotificationCategory, StaffAvailabilityStatus, ServiceType,
} from '../../utils/constants.js';
import { VisitReportStatus } from '../../models/VisitReport.js';
import { projectStateMachine } from '../../utils/stateMachine.js';
import { createAndSendNotification, notifyBookingAgents, notifyRole, notifyRoleExcept, notifyUsers } from '../notifications/socket.service.js';
import { formatNotificationDate } from '../../utils/notification-format.js';
import { generateAndUploadContract, type ContractData } from '../../services/contract.service.js';
import { generateDownloadUrl, verifyFileExists } from '../uploads/upload.service.js';
import { logger } from '../../utils/logger.js';
import { getActivityHistory } from '../reports/activity-history.js';
import { cleanSalesNotes, combineSalesNotes } from '../../utils/salesNotes.js';
import { syncAppointmentSalesNotes } from '../../services/sales-notes.service.js';
import type {
  CreateProjectInput,
  UpdateProjectInput,
  AssignEngineersInput,
  ReassignProjectSalesInput,
  AssignFabricationInput,
  UpdateFabricationAssistantsInput,
  AssignDeliveryCrewInput,
  TransitionProjectInput,
  SignContractInput,
  SignEngineerContractInput,
  UploadSignedContractInput,
  ReviewInitialDesignInput,
  ResubmitInitialDesignInput,
  BackfillInitialDesignInput,
  SelectPaymentPlanInput,
  SubmitProjectReviewInput,
  SkipProjectReviewInput,
} from './projects.validation.js';
import type { HydratedDocument, Types } from 'mongoose';
import type { IProject } from '../../models/Project.js';
import type { SlotCode } from '../../utils/constants.js';
import { v4 as uuidv4 } from 'uuid';
import { PaymentStageStatus } from '../../utils/constants.js';
import { getInstallmentConfig } from '../config/config.service.js';
import { describeDeliveryFee } from '../delivery/delivery-rates.js';
import { applyFeeCreditsToNewPlans, markDesignFeeNotCharged } from './design-fee.service.js';
import { generateProjectNumber } from '../../utils/projectNumber.js';
import { designItemKey, projectItemFilterForReport } from '../../services/project-item-identity.js';
import { seedFabricationItems } from '../fabrication/fabrication.service.js';
import { prepareProjectOcularSchedule, resolveOcularVisitData } from '../appointments/appointments.service.js';
import { acquireStaffLock, withSalesDayLocks, type SalesDayLocks } from '../appointments/sales-day-lock.js';
import { snapshotConsultationReport } from '../../services/consultation-snapshot.js';
import {
  activeProjectStatusesForRoles,
  assertFabricatorProjectAccess,
  assignedFabricationProjectsFilter,
  customerVisibleProjectsFilter,
  engineerVisibleProjectsFilter,
  maskProjectTotalCostForActor,
  usesFabricationProjectScope,
} from './projects.list-policy.js';
import {
  isProjectListingStage,
  matchesListingStage,
  resolveProjectStages,
  type ProjectWorkflowStage,
} from './project-stage.js';
import { getProjectPaymentDue, NO_PAYMENT_DUE, type ProjectPaymentDue } from '../payments/payment-due.js';
import { applyTargetFinishDate } from './target-finish.js';
import {
  enterPaymentPending, handleInitialFabricationPaymentVerified, paidProjectIds, paidReservations, reconcileFabricationStart,
} from './fabrication-start.js';
import {
  ACTIVE_FABRICATION_STATUSES, WORKSHOP_STATUSES, assertDeliveryCrewFree, assertDeliveryDateAllowed, assertFabricatorsFree,
  deliveryDateUnlockStage, fabricationTrackProgress, findWorkshopConflicts, isDeliveryDateUnlocked, lockFabricators, manilaToday, readableDay,
} from './fabrication-scheduling.js';
import { emitFabricationTeamChanged } from './fabrication-realtime.js';
import { emitPaymentStagesUpdated } from '../reports/payment-stages-realtime.js';
import { triggerFabricationAutoAssign } from './fabrication-auto-assign-trigger.js';

// Stages the Payments page lists even when nothing is due right now (billing history included).
const PAYMENT_VIEW_STAGES = new Set<ProjectWorkflowStage>(['billing', 'fabrication', 'completed']);

function appendAndCondition(filter: Record<string, unknown>, condition: Record<string, unknown>) {
  const andFilters = Array.isArray(filter.$and) ? [...(filter.$and as Record<string, unknown>[])] : [];
  andFilters.push(condition);
  filter.$and = andFilters;
}

function readableServiceTitle(serviceType?: string, custom?: string) {
  if (serviceType === 'custom' && custom?.trim()) return custom.trim();
  return (serviceType || 'Custom')
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeSearchValue(value?: string) {
  return (value || '')
    .toLowerCase()
    .replace(/[_\W]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function buildPersonSearchFilter(search: string) {
  const trimmed = search.trim();
  const escaped = escapeRegex(trimmed);
  const tokens = trimmed
    .split(/\s+/)
    .map((token) => token.trim())
    .filter(Boolean);
  const exactFields = [
    { firstName: { $regex: escaped, $options: 'i' } },
    { lastName: { $regex: escaped, $options: 'i' } },
    { email: { $regex: escaped, $options: 'i' } },
  ];

  if (tokens.length <= 1) return { $or: exactFields };

  return {
    $or: [
      ...exactFields,
      {
        $and: tokens.map((token) => ({
          $or: [
            { firstName: { $regex: escapeRegex(token), $options: 'i' } },
            { lastName: { $regex: escapeRegex(token), $options: 'i' } },
            { email: { $regex: escapeRegex(token), $options: 'i' } },
          ],
        })),
      },
    ],
  };
}

function serviceTypesMatchingSearch(search: string) {
  const normalized = normalizeSearchValue(search);
  if (!normalized) return [];

  return Object.values(ServiceType).filter((serviceType) => {
    const normalizedValue = normalizeSearchValue(serviceType);
    const normalizedLabel = normalizeSearchValue(readableServiceTitle(serviceType));
    return normalizedValue.includes(normalized)
      || normalizedLabel.includes(normalized)
      || normalized.includes(normalizedValue)
      || normalized.includes(normalizedLabel);
  });
}

function appendSearchCondition(
  filter: Record<string, unknown>,
  searchOr: Record<string, unknown>[],
) {
  if (!searchOr.length) return;

  if (filter.$or || filter.$and) {
    const andFilters = Array.isArray(filter.$and)
      ? [...(filter.$and as Record<string, unknown>[])]
      : [];

    if (filter.$or) {
      andFilters.push({ $or: filter.$or as Record<string, unknown>[] });
      delete filter.$or;
    }

    andFilters.push({ $or: searchOr });
    filter.$and = andFilters;
    return;
  }

  filter.$or = searchOr;
}

async function buildProjectSearchConditions(search: string) {
  const trimmed = search.trim();
  const escaped = escapeRegex(trimmed);
  const normalized = normalizeSearchValue(trimmed);
  const normalizedRegex = normalized ? escapeRegex(normalized).replace(/\s+/g, '[_\\W]+') : '';
  const serviceTypeMatches = serviceTypesMatchingSearch(trimmed);

  const [matchingUsers, matchingItems] = await Promise.all([
    User.find(buildPersonSearchFilter(trimmed)).select('_id').lean(),
    ProjectItem.find({
      $or: [
        { title: { $regex: escaped, $options: 'i' } },
        { serviceType: { $regex: escaped, $options: 'i' } },
        { serviceTypeCustom: { $regex: escaped, $options: 'i' } },
        ...(normalizedRegex
          ? [
            { title: { $regex: normalizedRegex, $options: 'i' } },
            { serviceType: { $regex: normalizedRegex, $options: 'i' } },
            { serviceTypeCustom: { $regex: normalizedRegex, $options: 'i' } },
          ]
          : []),
        ...(serviceTypeMatches.length ? [{ serviceType: { $in: serviceTypeMatches } }] : []),
      ],
    }).select('projectId').lean(),
  ]);

  const userIds = matchingUsers.map((user) => user._id);
  const itemProjectIds = matchingItems.map((item) => item.projectId).filter(Boolean);

  return [
    { projectNumber: { $regex: escaped, $options: 'i' } },
    { title: { $regex: escaped, $options: 'i' } },
    { serviceType: { $regex: escaped, $options: 'i' } },
    { description: { $regex: escaped, $options: 'i' } },
    ...(normalizedRegex
      ? [
        { projectNumber: { $regex: normalizedRegex, $options: 'i' } },
        { title: { $regex: normalizedRegex, $options: 'i' } },
        { serviceType: { $regex: normalizedRegex, $options: 'i' } },
        { description: { $regex: normalizedRegex, $options: 'i' } },
      ]
      : []),
    ...(serviceTypeMatches.length ? [{ serviceType: { $in: serviceTypeMatches } }] : []),
    ...(userIds.length
      ? [
        { customerId: { $in: userIds } },
        { salesStaffId: { $in: userIds } },
        { engineerIds: { $in: userIds } },
      ]
      : []),
    ...(itemProjectIds.length ? [{ _id: { $in: itemProjectIds } }] : []),
  ];
}

function buildProjectItemLink(projectId: string, path = '', projectItemId?: string) {
  const basePath = path ? `/projects/${projectId}/${path}` : `/projects/${projectId}`;
  return projectItemId ? `${basePath}?projectItemId=${projectItemId}` : basePath;
}

const SIGNED_CONTRACT_EXTENSIONS = new Set(['pdf', 'jpg', 'jpeg', 'png']);

function getObjectFileName(key: string) {
  return key.split('/').pop() || key;
}

function getObjectFileExtension(key: string) {
  const fileName = getObjectFileName(key);
  const ext = fileName.split('.').pop();
  return ext ? ext.toLowerCase() : '';
}

function inferContractContentType(key: string) {
  switch (getObjectFileExtension(key)) {
    case 'pdf':
      return 'application/pdf';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'png':
      return 'image/png';
    default:
      return undefined;
  }
}

function assertSignedContractKey(key: string) {
  if (!key.startsWith('contracts/')) {
    throw AppError.badRequest('Signed contract must be uploaded to the contracts folder');
  }

  const ext = getObjectFileExtension(key);
  if (!SIGNED_CONTRACT_EXTENSIONS.has(ext)) {
    throw AppError.badRequest('Signed contract must be a PDF, JPG, JPEG, or PNG file');
  }
}

async function notifyProjectSubmittedAfterContract(project: any) {
  // Design work is quoted in costing; proceeding no longer opens a separate design fee.

  await createAndSendNotification(
    project.customerId,
    NotificationCategory.PROJECT,
    'Project Submitted for Review',
    `"${project.title}" has its signed contract and finished ocular visit. Your project is now submitted for engineering review.`,
    `/projects/${project._id}/contract`,
  );

  await notifyRole(
    Role.ADMIN,
    NotificationCategory.PROJECT,
    'Project Submitted',
    `Project "${project.title}" has a signed contract and is ready for engineer assignment.`,
    `/projects/${project._id}`,
  );

  await notifyRole(
    Role.ENGINEER,
    NotificationCategory.PROJECT,
    'New Project Submitted',
    `Project "${project.title}" has a signed contract and is ready for blueprint work.`,
    `/projects/${project._id}`,
  );
}

function generatedContractFlowDisabled(): void {
  throw new AppError(
    'Generated contracts and e-signatures are disabled. Upload the manually signed contract instead.',
    410,
    ErrorCode.GONE,
  );
}

function hasImportValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value as Record<string, unknown>).length > 0;
  return true;
}

function preferProjectInput<T>(inputValue: T | undefined, reportValue: T | undefined): T | undefined {
  return hasImportValue(inputValue) ? inputValue : reportValue;
}

function combinedReportNotes(...reports: any[]): string | undefined {
  const notes = [...new Set(reports.flatMap((report) => [report?.discussionNotes, report?.notes])
    .filter((value): value is string => Boolean(value?.trim())))]
    .join('\n\n');
  return notes || undefined;
}

async function syncProjectItemFromReport(project: any, report: any, relatedReports: any[] = [report]) {
  const serviceType = report.serviceType || 'custom';
  const title = readableServiceTitle(serviceType, report.serviceTypeCustom);
  const designTitle = report.selectedDesignTemplateName?.trim();
  // Reports of the same item: the same design, or the same service when there is no design.
  const itemKey = (candidate: any) => designItemKey(candidate) ?? `type:${candidate.serviceType || 'custom'}`;
  const sameServiceReports = relatedReports.filter((candidate) => itemKey(candidate) === itemKey(report));
  const mediaKeys = [...new Set(sameServiceReports.flatMap((candidate) => [
    ...(candidate.photoKeys || []),
    ...(candidate.videoKeys || []),
    ...(candidate.sketchKeys || []),
    ...(candidate.referenceImageKeys || []),
  ]))];
  const reportDesignId = report.selectedDesignTemplateId?.trim();
  const isPrimaryService = report._id?.toString() === project.visitReportId?.toString()
    || (serviceType === project.serviceType && (!reportDesignId || reportDesignId === project.selectedDesignTemplateId));
  const initialDesignKeys = report.initialDesignKeys?.length
    ? report.initialDesignKeys
    : isPrimaryService ? project.initialDesignKeys || [] : [];
  const initialDesignNotes = isPrimaryService && project.initialDesignNotes !== undefined
    ? cleanSalesNotes(project.initialDesignNotes)
    : cleanSalesNotes(report.initialDesignNotes);
  const hasInitialDesign = Boolean(initialDesignKeys.length || initialDesignNotes?.trim());
  const reportNotes = combinedReportNotes(...sameServiceReports);
  const importedFields: Record<string, unknown> = {
    measurements: report.measurements || (isPrimaryService ? project.measurements : undefined),
    measurementUnit: report.measurementUnit || (isPrimaryService ? project.measurementUnit : undefined),
    lineItems: report.lineItems?.length ? report.lineItems : (isPrimaryService ? project.lineItems : undefined),
    materials: report.materials || (isPrimaryService ? project.materialType : undefined),
    finishes: report.finishes || (isPrimaryService ? project.finishColor : undefined),
    preferredDesign: report.preferredDesign || (isPrimaryService ? project.preferredDesign : undefined),
    customerRequirements: report.customerRequirements || (isPrimaryService ? project.customerRequirements : undefined),
    notes: reportNotes || (isPrimaryService ? project.notes : undefined),
    specifications: hasImportValue(report.specifications)
      ? report.specifications
      : (isPrimaryService ? project.specifications : undefined),
    selectedDesignTemplateId: report.selectedDesignTemplateId
      || (isPrimaryService ? project.selectedDesignTemplateId : undefined),
    selectedDesignTemplateName: report.selectedDesignTemplateName
      || (isPrimaryService ? project.selectedDesignTemplateName : undefined),
    selectedDesignTemplateImageUrl: report.selectedDesignTemplateImageUrl
      || (isPrimaryService ? project.selectedDesignTemplateImageUrl : undefined),
    mediaKeys: mediaKeys.length ? mediaKeys : (isPrimaryService ? project.mediaKeys : undefined),
  };

  const meaningfulImportedFields = Object.fromEntries(
    Object.entries(importedFields).filter(([, value]) => hasImportValue(value)),
  );

  const item = await ProjectItem.findOneAndUpdate(
    await projectItemFilterForReport(project._id, report),
    {
      $set: {
        projectId: project._id,
        appointmentId: project.appointmentId,
        // A design-backed item is named after its design once, when it is created.
        ...(designTitle ? {} : { title }),
        serviceType,
        serviceTypeCustom: report.serviceTypeCustom,
        ...meaningfulImportedFields,
        ...(report.visitType === 'ocular'
          ? { ocularVisitReportId: report._id }
          : { consultationVisitReportId: report._id }),
      },
      $setOnInsert: {
        status: project.status || ProjectStatus.DRAFT,
        ...(designTitle ? { title: designTitle } : {}),
        initialDesignKeys,
        initialDesignNotes,
        designReviewStatus: hasInitialDesign ? 'pending' : 'not_required',
      },
    },
    { upsert: true, new: true },
  );

  // Repair older project items created before project-level designs were scoped
  // to their matching primary item. Never copy the design to a different item.
  if (!hasInitialDesignSubmission(item) && hasInitialDesign) {
    item.initialDesignKeys = initialDesignKeys;
    item.initialDesignNotes = initialDesignNotes;
    item.designReviewStatus = 'pending';
    await item.save();
  }

  const needsProjectItemLink = !report.projectItemId || report.projectItemId.toString() !== item._id.toString();
  const needsProjectLink = !report.linkedProjectId || report.linkedProjectId.toString() !== project._id.toString();
  if (needsProjectItemLink || needsProjectLink) {
    report.projectItemId = item._id;
    report.linkedProjectId = project._id;
    await report.save();
  }

  return item;
}

function buildFallbackProjectItem(project: any, serviceType: string, design?: { id: string; name: string; imageUrl: string }) {
  const isPrimaryService = serviceType === project.serviceType;

  return {
    ...(design && {
      selectedDesignTemplateId: design.id,
      selectedDesignTemplateName: design.name,
      selectedDesignTemplateImageUrl: design.imageUrl,
    }),
    projectId: project._id,
    appointmentId: project.appointmentId,
    serviceType,
    title: design?.name || readableServiceTitle(serviceType, isPrimaryService ? project.serviceTypeCustom : undefined),
    status: project.status || ProjectStatus.DRAFT,
    lineItems: isPrimaryService ? project.lineItems || [] : [],
    initialDesignKeys: isPrimaryService ? project.initialDesignKeys || [] : [],
    designReviewStatus: isPrimaryService && hasInitialDesignSubmission(project) ? 'pending' : 'not_required',
    mediaKeys: isPrimaryService ? project.mediaKeys || [] : [],
    ...(isPrimaryService && {
      measurements: project.measurements,
      serviceTypeCustom: project.serviceTypeCustom,
      measurementUnit: project.measurementUnit,
      specifications: project.specifications,
      preferredDesign: project.preferredDesign,
      customerRequirements: project.customerRequirements,
      selectedDesignTemplateId: project.selectedDesignTemplateId,
      selectedDesignTemplateName: project.selectedDesignTemplateName,
      selectedDesignTemplateImageUrl: project.selectedDesignTemplateImageUrl,
      materials: project.materialType,
      finishes: project.finishColor,
      notes: project.notes,
      initialDesignNotes: project.initialDesignNotes,
    }),
  };
}

const orphanSiblingDetailFields = [
  'measurements',
  'measurementUnit',
  'lineItems',
  'materials',
  'finishes',
  'preferredDesign',
  'customerRequirements',
  'notes',
  'specifications',
  'selectedDesignTemplateId',
  'selectedDesignTemplateName',
  'selectedDesignTemplateImageUrl',
  'mediaKeys',
] as const;

async function repairUnscopedSiblingDetails(project: any, items: any[]) {
  const contaminatedItemIds = items
    .filter((item) => (
      item.serviceType !== project.serviceType
      && !item.consultationVisitReportId
      && !item.ocularVisitReportId
      && orphanSiblingDetailFields.some((field) => hasImportValue(item[field]))
    ))
    .map((item) => item._id);

  if (contaminatedItemIds.length === 0) return;

  await ProjectItem.updateMany(
    { _id: { $in: contaminatedItemIds }, projectId: project._id },
    {
      $unset: Object.fromEntries(orphanSiblingDetailFields.map((field) => [field, 1])),
    },
  );
}

async function ensureProjectItems(project: any) {
  const reports = await VisitReport.find({
    $or: [
      { linkedProjectId: project._id },
      ...(project.visitReportId ? [{ _id: project.visitReportId }] : []),
    ],
  }).sort({ visitType: 1, createdAt: 1 });

  for (const report of reports) {
    if (report.serviceType) {
      await syncProjectItemFromReport(project, report, reports);
    }
  }

  const existingItems = await ProjectItem.find({ projectId: project._id }).sort({ createdAt: 1 });
  await repairUnscopedSiblingDetails(project, existingItems);
  const existingTypes = new Set(existingItems.map((item) => item.serviceType));
  const serviceTypes = (project.serviceTypes?.length ? project.serviceTypes : [project.serviceType])
    .filter((serviceType: string | undefined): serviceType is string => Boolean(serviceType?.trim()));

  for (const serviceType of serviceTypes) {
    if (existingTypes.has(serviceType)) continue;
    await ProjectItem.create(buildFallbackProjectItem(project, serviceType));
  }

  return ProjectItem.find({ projectId: project._id })
    .populate({ path: 'consultationVisitReportId', populate: REPORT_APPOINTMENT_STATUS })
    .populate({ path: 'ocularVisitReportId', populate: REPORT_APPOINTMENT_STATUS })
    .sort({ createdAt: 1 })
    .lean();
}

/**
 * Responses carry each visit report's appointment status, so the project page shows the same
 * report status as the Visit Reports list (a submitted report of a finished visit reads Completed).
 */
const REPORT_APPOINTMENT_STATUS = { path: 'appointmentId', select: 'status' } as const;

async function syncProjectDesignReviewRollup(project: any) {
  const items = await ProjectItem.find({ projectId: project._id }).select('designReviewStatus initialDesignKeys initialDesignNotes').lean();
  const reviewableItems = items.filter((item) => hasInitialDesignSubmission(item));

  if (reviewableItems.length === 0) {
    project.designReviewStatus = hasInitialDesignSubmission(project) ? project.designReviewStatus : 'not_required';
    return;
  }

  if (reviewableItems.some((item) => item.designReviewStatus === 'declined')) {
    project.designReviewStatus = 'declined';
    return;
  }

  if (reviewableItems.every((item) => item.designReviewStatus === 'approved')) {
    project.designReviewStatus = 'approved';
    return;
  }

  project.designReviewStatus = 'pending';
}

async function attachProjectItems(project: any) {
  const projectObject = project.toObject ? project.toObject() : { ...project };
  projectObject.items = await ensureProjectItems(project);
  return projectObject;
}

// Sales fills each secondary item on the create form; that wins over report/appointment prefill.
async function applyAdditionalItemDetails(project: any, additionalItems: CreateProjectInput['additionalItems']) {
  for (const { serviceType: itemServiceType, visitReportId, ...allDetails } of additionalItems || []) {
    // Items from a visit report are matched by that report (one item per design); others by service.
    if (visitReportId ? visitReportId === project.visitReportId?.toString() : itemServiceType === project.serviceType) continue;
    const {
      selectedDesignTemplateId: _designId,
      selectedDesignTemplateName: _designName,
      selectedDesignTemplateImageUrl: _designImage,
      ...reportItemDetails
    } = allDetails;
    // A report-backed item keeps the design it was booked with.
    const details = visitReportId ? reportItemDetails : allDetails;
    const attachmentKeys = [
      ...(details.photoKeys || []),
      ...(details.videoKeys || []),
      ...(details.sketchKeys || []),
      ...(details.referenceImageKeys || []),
    ];
    await ProjectItem.findOneAndUpdate(
      visitReportId
        ? { projectId: project._id, $or: [{ consultationVisitReportId: visitReportId }, { ocularVisitReportId: visitReportId }] }
        : { projectId: project._id, serviceType: itemServiceType },
      {
        $set: {
          ...details,
          ...(attachmentKeys.length && { mediaKeys: [...new Set(attachmentKeys)] }),
          ...(details.initialDesignKeys?.length && { designReviewStatus: 'pending' }),
        },
      },
      { new: true },
    );
  }
}

interface ProjectOcularVisitInput {
  date: string;
  slotCode: SlotCode;
  customerLocation: { lat: number; lng: number };
  formattedAddress?: string;
  /** Schedule Ocular Visit only: the sales staff who takes the visit (default: the project's own). */
  salesStaffId?: string;
}

// Creates the confirmed ocular appointment for a pending project and moves its
// consultation reports onto it. Shared by Create Project and Schedule Ocular Visit.
async function attachOcularAppointmentToProject({
  project,
  customerId,
  salesStaffId,
  sourceAppointment,
  primaryReport,
  reports,
  serviceTypes,
  serviceTypeCustom,
  initialDesignNotes,
  overrideReportNotes,
  ocularVisit,
  ocularSite,
  ocularFeePending,
  actorId,
  ip,
  ua,
}: {
  project: any;
  customerId: string;
  salesStaffId: Types.ObjectId | string;
  sourceAppointment?: any;
  primaryReport?: any;
  reports: any[];
  serviceTypes: string[];
  serviceTypeCustom?: string;
  initialDesignNotes?: string;
  overrideReportNotes: boolean;
  ocularVisit: ProjectOcularVisitInput;
  ocularSite: Awaited<ReturnType<typeof resolveOcularVisitData>> | null;
  ocularFeePending: boolean;
  actorId: string;
  ip?: string;
  ua?: string;
}) {
  // prepareProjectOcularSchedule already validated the slot and sales staff, so this
  // is created confirmed — no separate agent/customer confirmation step is needed.
  const ocularAppointment = await Appointment.create({
    customerId,
    type: AppointmentType.OCULAR,
    date: ocularVisit.date,
    slotCode: ocularVisit.slotCode,
    status: AppointmentStatus.CONFIRMED,
    confirmedBy: actorId,
    salesStaffId,
    bookedBy: actorId,
    sourceConsultationAppointmentId: sourceAppointment?._id,
    sourceConsultationReportId: primaryReport?._id,
    initialDesignNotes,
    serviceTypes,
    serviceTypeCustom: serviceTypeCustom,
    selectedDesignTemplateId: project.selectedDesignTemplateId,
    selectedDesignTemplateName: project.selectedDesignTemplateName,
    selectedDesignTemplateImageUrl: project.selectedDesignTemplateImageUrl,
    customerSiteDetails: {
      serviceTypes,
      serviceTypeCustom: serviceTypeCustom,
    },
    customerNotes: `Ocular visit scheduled for pending project ${project.projectNumber}`,
    ...(ocularSite && {
      latitude: ocularSite.latitude,
      longitude: ocularSite.longitude,
      formattedAddress: ocularSite.formattedAddress,
      customerAddress: ocularSite.formattedAddress,
      customerLocation: ocularSite.customerLocation,
      distanceKm: ocularSite.distanceKm,
      travelDurationMinutes: ocularSite.travelDurationMinutes,
      ocularFee: ocularSite.ocularFee,
      ocularFeeBreakdown: ocularSite.ocularFeeBreakdown,
    }),
    ...(ocularFeePending && {
      ocularFeeStatus: 'pending',
      paymentStatus: 'unpaid',
      bookingStatus: 'pending_payment',
    }),
  });

  project.ocularAppointmentId = ocularAppointment._id;
  await project.save();

  for (const report of reports) {
    snapshotConsultationReport(report);
    report.appointmentId = ocularAppointment._id;
    // The ocular report belongs to whoever takes the visit (may differ from the project's sales staff).
    report.salesStaffId = salesStaffId;
    report.visitType = 'ocular';
    report.status = VisitReportStatus.DRAFT;
    // A new draft for the ocular visit: the consultation's submission time stays in the snapshot.
    report.submittedAt = undefined;
    report.consultationOutcome = undefined;
    report.noOcularReason = undefined;
    report.recommendedOcularDate = undefined;
    report.recommendedOcularSlot = undefined;
    report.recommendedOcularAddressId = undefined;
    report.recommendedOcularAddress = undefined;
    report.actualVisitDateTime = undefined;
    report.linkedProjectId = project._id;
    report.initialDesignNotes = overrideReportNotes ? initialDesignNotes : cleanSalesNotes(report.initialDesignNotes);
    await report.save();

    const item = await syncProjectItemFromReport(project, report, reports);
    if (item.consultationVisitReportId?.toString() === report._id.toString()) {
      item.consultationVisitReportId = undefined;
      await item.save();
    }
  }

  await AuditLog.create({
    action: AuditAction.APPOINTMENT_CREATED,
    actorId,
    targetType: 'appointment',
    targetId: ocularAppointment._id,
    details: {
      triggeredBy: 'project_creation',
      projectId: project._id,
      sourceConsultationAppointmentId: sourceAppointment?._id,
    },
    ipAddress: ip,
    userAgent: ua,
  });

  const readableDate = ocularVisit.date;
  const readableSlot = ocularVisit.slotCode;
  await createAndSendNotification(
    customerId,
    NotificationCategory.APPOINTMENT,
    'Ocular Visit Scheduled',
    `Your ocular visit for project "${project.title}" is scheduled for ${readableDate} at ${readableSlot} at ${ocularSite?.formattedAddress || 'your project site'}.${ocularFeePending ? ' Open the appointment to pay the ocular visit fee.' : ''}`,
    `/appointments/${ocularAppointment._id}`,
  );

  // The sales staff taking the visit always hears it, even when they scheduled it themselves
  // (2026-11-28): it shows under Assigned in their notifications.
  await createAndSendNotification(
    salesStaffId,
    NotificationCategory.APPOINTMENT,
    'Ocular Visit Assigned',
    `You will take the ocular visit for "${project.title}" (${project.projectNumber}) on ${formatNotificationDate(ocularVisit.date, ocularVisit.slotCode)}.`,
    `/appointments/${ocularAppointment._id}`,
  );

  return ocularAppointment;
}

// ── Create Project (optionally linked to a completed appointment) ──

export async function createProject(
  input: CreateProjectInput,
  actorId: string,
  ip?: string,
  ua?: string,
  actorRoles: Role[] = [],
) {
  // The sales staff's day stays locked until the ocular appointment is saved (no double booking).
  return withSalesDayLocks((locks) => createProjectLocked(input, actorId, locks, ip, ua, actorRoles));
}

async function createProjectLocked(
  input: CreateProjectInput,
  actorId: string,
  locks: SalesDayLocks,
  ip?: string,
  ua?: string,
  actorRoles: Role[] = [],
) {
  // The route validates this too; checked here so no caller can create a project without one.
  if (!input.contractFileKey) {
    throw AppError.badRequest('Upload the signed contract to create the project');
  }
  const appointment = input.appointmentId ? await Appointment.findById(input.appointmentId) : null;
  let appointmentReports: any[] = [];
  if (input.appointmentId && !appointment) throw AppError.notFound('Appointment not found');
  if (appointment) {
    if (!actorRoles.includes(Role.ADMIN) && appointment.salesStaffId?.toString() !== actorId) {
      throw AppError.forbidden('Only the assigned sales staff can link this appointment');
    }
    if (appointment.status !== AppointmentStatus.COMPLETED) {
      throw AppError.badRequest('Only completed appointments can be linked to a project');
    }
    if (appointment.attendanceStatus === AppointmentAttendanceStatus.CUSTOMER_DECLINED) {
      throw AppError.badRequest('The customer declined this consultation, so it cannot be linked to a project');
    }
    if (appointment.attendanceStatus === AppointmentAttendanceStatus.NO_SHOW) {
      throw AppError.badRequest('The customer did not show up for this consultation, so it cannot be linked to a project');
    }
    if (input.customerId && appointment.customerId.toString() !== input.customerId) {
      throw AppError.badRequest('The appointment must belong to the selected customer');
    }
    const existing = await Project.findOne({ appointmentId: input.appointmentId });
    if (existing) throw AppError.conflict('A project already exists for this appointment', ErrorCode.DUPLICATE_ENTRY);
    appointmentReports = await VisitReport.find({ appointmentId: input.appointmentId }).sort({ createdAt: 1 });
    if (input.ocularVisit && appointmentReports.length === 0) {
      throw AppError.badRequest('Complete the consultation report before scheduling an ocular visit');
    }
  }

  const customerId = input.customerId || appointment?.customerId.toString();
  if (!customerId) throw AppError.badRequest('Select a customer for the project');
  const customer = await User.findOne({ _id: customerId, roles: Role.CUSTOMER, isActive: true });
  if (!customer) throw AppError.badRequest('Select an active customer for the project');

  if (input.contractFileKey) {
    assertSignedContractKey(input.contractFileKey);
    if (!await verifyFileExists(input.contractFileKey)) {
      throw AppError.badRequest('Uploaded contract file could not be verified. Please upload the file again.');
    }
  }

  // Resolve the site and fee before creating anything so a routing failure leaves no partial project.
  // The route also sets how long the visit keeps its sales staff away (travel + 1.5 hr on site).
  const ocularSite = input.ocularVisit
    ? await resolveOcularVisitData(AppointmentType.OCULAR, input.ocularVisit.formattedAddress, input.ocularVisit.customerLocation)
    : null;
  const salesStaffId = input.ocularVisit
    ? await prepareProjectOcularSchedule({
      customerId,
      ...input.ocularVisit,
      salesStaffId: appointment?.salesStaffId?.toString()
        || (actorRoles.includes(Role.SALES_STAFF) ? actorId : undefined),
      consultationDate: appointment?.type === AppointmentType.OFFICE ? appointment.date : undefined,
      locks,
      lockedBy: actorId,
      route: ocularSite
      ? { travelDurationMinutes: ocularSite.travelDurationMinutes, distanceKm: ocularSite.distanceKm, customerLocation: ocularSite.customerLocation }
      : undefined,
    })
    : appointment?.salesStaffId || actorId;
  const ocularFeePending = Boolean(ocularSite && !ocularSite.ocularFeeBreakdown.isWithinNCR && ocularSite.ocularFee > 0);

  const projectNumber = await generateProjectNumber();
  const contractUploadedAt = input.contractFileKey ? new Date() : undefined;
  const primaryReport = (input.visitReportId
    ? appointmentReports.find((report) => report._id.toString() === input.visitReportId)
    : undefined)
    || appointmentReports.find((report) => (
      report.serviceType === input.serviceType && report.visitType === 'ocular'
    ))
    || appointmentReports.find((report) => report.serviceType === input.serviceType)
    || appointmentReports.find((report) => report.visitType === 'ocular')
    || appointmentReports[0];
  const appointmentServiceTypes = [
    ...(appointment?.serviceTypes || []),
    ...(appointment?.customerSiteDetails?.serviceTypes || []),
  ].filter((serviceType): serviceType is string => Boolean(serviceType?.trim()));
  const linkedServiceTypes = [...new Set([
    ...appointmentServiceTypes,
    ...appointmentReports.map((report) => report.serviceType).filter(Boolean),
  ])];
  const serviceType = input.serviceType || primaryReport?.serviceType || linkedServiceTypes[0] || ServiceType.CUSTOM;
  const requestedServiceTypes = input.additionalItems?.length
    ? input.additionalItems.map((item) => item.serviceType)
    : input.serviceTypes;
  const serviceTypes = requestedServiceTypes?.length
    ? [...new Set([serviceType, ...requestedServiceTypes])]
    : linkedServiceTypes.length ? linkedServiceTypes : [serviceType];
  const photoKeys = preferProjectInput(input.photoKeys, primaryReport?.photoKeys) || [];
  const videoKeys = preferProjectInput(input.videoKeys, primaryReport?.videoKeys) || [];
  const sketchKeys = preferProjectInput(input.sketchKeys, primaryReport?.sketchKeys) || [];
  const referenceImageKeys = preferProjectInput(input.referenceImageKeys, primaryReport?.referenceImageKeys) || [];
  const initialDesignKeys = preferProjectInput(input.initialDesignKeys, primaryReport?.initialDesignKeys) || [];
  const initialDesignNotes = input.initialDesignNotes !== undefined
    ? cleanSalesNotes(input.initialDesignNotes)
    : combineSalesNotes(primaryReport?.initialDesignNotes, appointment?.initialDesignNotes, ...appointmentReports.map((report) => report.initialDesignNotes));

  const project = await Project.create({
    appointmentId: input.appointmentId,
    visitReportId: primaryReport?._id,
    projectNumber,
    customerId,
    salesStaffId,
    title: input.title || (serviceType === ServiceType.CUSTOM ? 'Ocular Visit' : `${readableServiceTitle(serviceType)} Project`),
    serviceType,
    serviceTypes,
    deliveryType: input.deliveryType || DeliveryType.SHOP_FABRICATED,
    description: input.description,
    siteAddress: input.siteAddress || ocularSite?.formattedAddress,
    measurements: preferProjectInput(input.measurements, primaryReport?.measurements),
    materialType: preferProjectInput(input.materialType, primaryReport?.materials),
    finishColor: preferProjectInput(input.finishColor, primaryReport?.finishes),
    quantity: input.quantity,
    notes: preferProjectInput(input.notes, combinedReportNotes(primaryReport)),
    serviceTypeCustom: preferProjectInput(input.serviceTypeCustom, primaryReport?.serviceTypeCustom),
    measurementUnit: preferProjectInput(input.measurementUnit, primaryReport?.measurementUnit),
    lineItems: preferProjectInput(input.lineItems, primaryReport?.lineItems),
    specifications: preferProjectInput(input.specifications, primaryReport?.specifications),
    preferredDesign: preferProjectInput(input.preferredDesign, primaryReport?.preferredDesign),
    customerRequirements: preferProjectInput(input.customerRequirements, primaryReport?.customerRequirements),
    selectedDesignTemplateId: preferProjectInput(input.selectedDesignTemplateId, primaryReport?.selectedDesignTemplateId),
    selectedDesignTemplateName: preferProjectInput(input.selectedDesignTemplateName, primaryReport?.selectedDesignTemplateName),
    selectedDesignTemplateImageUrl: preferProjectInput(input.selectedDesignTemplateImageUrl, primaryReport?.selectedDesignTemplateImageUrl),
    initialDesignKeys,
    initialDesignNotes,
    photoKeys,
    videoKeys,
    sketchKeys,
    referenceImageKeys,
    mediaKeys: [...new Set([...photoKeys, ...videoKeys, ...sketchKeys, ...referenceImageKeys])],
    designReviewStatus: initialDesignKeys.length || initialDesignNotes?.trim() ? 'pending' : 'not_required',
    // Every new project waits for its ocular visit ("For Ocular"); sales then uploads the
    // signed contract, schedules the ocular, and marks it done to send it for review.
    status: ProjectStatus.DRAFT,
    contractStatus: input.contractFileKey ? ContractStatus.UPLOADED : ContractStatus.MISSING,
    contractFileKey: input.contractFileKey,
    contractFileName: input.contractFileName || (input.contractFileKey ? getObjectFileName(input.contractFileKey) : undefined),
    contractContentType: input.contractContentType || (input.contractFileKey ? inferContractContentType(input.contractFileKey) : undefined),
    contractFileSize: input.contractFileSize,
    contractUploadedAt,
    contractUploadedBy: input.contractFileKey ? actorId : undefined,
  });

  // The form's main item IS the chosen report's item. When sales re-classifies it there (e.g.
  // Railings → Custom "Stainless Steel Balcony Railings"), the report follows, so it stays one item
  // instead of a fallback item plus the report's own. The consultation answers stay in its snapshot.
  if (input.visitReportId && primaryReport && primaryReport.serviceType !== serviceType) {
    snapshotConsultationReport(primaryReport);
    primaryReport.serviceType = serviceType;
    primaryReport.serviceTypeCustom = serviceType === ServiceType.CUSTOM
      ? input.serviceTypeCustom || primaryReport.serviceTypeCustom
      : undefined;
    await primaryReport.save();
  }

  for (const report of appointmentReports) {
    if (report.serviceType && serviceTypes.includes(report.serviceType)) {
      await syncProjectItemFromReport(project, report, appointmentReports);
    }
  }

  const reportServiceTypes = new Set(appointmentReports.map((report) => report.serviceType).filter(Boolean));
  for (const serviceType of serviceTypes) {
    if (!reportServiceTypes.has(serviceType)) {
      const design = serviceType === project.serviceType
        ? undefined
        : appointment?.selectedDesignTemplates?.find((template) => template.serviceType === serviceType);
      await ProjectItem.create(buildFallbackProjectItem(project, serviceType, design));
    }
  }

  await applyAdditionalItemDetails(project, input.additionalItems);

  if (input.ocularVisit) {
    await attachOcularAppointmentToProject({
      project,
      customerId,
      salesStaffId,
      sourceAppointment: appointment,
      primaryReport,
      reports: appointmentReports,
      serviceTypes,
      serviceTypeCustom: input.serviceTypeCustom || appointment?.serviceTypeCustom,
      initialDesignNotes,
      overrideReportNotes: input.initialDesignNotes !== undefined,
      ocularVisit: input.ocularVisit,
      ocularSite,
      ocularFeePending,
      actorId,
      ip,
      ua,
    });
  }

  await AuditLog.create({
    action: AuditAction.PROJECT_CREATED,
    actorId,
    targetType: 'project',
    targetId: project._id,
    details: {
      customerId,
      appointmentId: input.appointmentId,
      title: input.title,
      deliveryType: input.deliveryType || DeliveryType.SHOP_FABRICATED,
      contractFileKey: input.contractFileKey,
      contractStatus: project.contractStatus,
    },
    ipAddress: ip,
    userAgent: ua,
  });

  if (input.initialDesignNotes !== undefined && input.appointmentId) {
    await syncAppointmentSalesNotes(input.appointmentId, input.initialDesignNotes);
  }

  // The customer learns the project exists and what comes next.
  await createAndSendNotification(
    project.customerId,
    NotificationCategory.PROJECT,
    'Project Created',
    project.contractStatus === ContractStatus.UPLOADED
      ? `Your project "${project.title}" (${project.projectNumber}) was created and your signed contract is on file.`
      : `Your project "${project.title}" (${project.projectNumber}) was created. Next step: sign the contract with your sales staff.`,
    `/projects/${project._id}`,
  );
  return project;
}

// Complete the existing ocular draft rather than creating another project.
export async function finalizeOcularProject(
  projectId: string,
  input: CreateProjectInput,
  actorId: string,
  actorRoles: Role[],
  ip?: string,
  ua?: string,
) {
  let project = await Project.findById(projectId);
  if (!project) throw AppError.notFound('Project not found');
  if (!actorRoles.includes(Role.ADMIN) && project.salesStaffId.toString() !== actorId) {
    throw AppError.forbidden('Only the assigned sales staff can complete this pending project');
  }
  if (project.status !== ProjectStatus.DRAFT || !project.ocularAppointmentId) {
    throw AppError.conflict('This project is no longer pending ocular');
  }
  if (input.ocularVisit || !input.title || !input.serviceType || !input.contractFileKey) {
    throw AppError.badRequest('Complete the project details and upload the signed contract');
  }
  if (input.customerId && input.customerId !== project.customerId.toString()) {
    throw AppError.badRequest('The customer cannot be changed for a pending ocular');
  }
  const ocular = await Appointment.findById(project.ocularAppointmentId);
  if (!ocular || ocular.status !== AppointmentStatus.COMPLETED) {
    throw AppError.badRequest('Complete the ocular visit before creating the final project');
  }
  const reports = await VisitReport.find({ appointmentId: ocular._id }).sort({ createdAt: 1 });
  if (!reports.length || reports.some((report) => ![VisitReportStatus.SUBMITTED, VisitReportStatus.COMPLETED].includes(report.status))) {
    throw AppError.badRequest('Submit all ocular reports before creating the final project');
  }
  assertSignedContractKey(input.contractFileKey);
  if (!await verifyFileExists(input.contractFileKey)) {
    throw AppError.badRequest('Uploaded contract file could not be verified. Please upload the file again.');
  }

  const { customerId: _customerId, appointmentId: _appointmentId, ocularVisit: _ocularVisit, additionalItems, serviceTypes: _serviceTypes, ...details } = input;
  if (details.initialDesignNotes !== undefined) details.initialDesignNotes = cleanSalesNotes(details.initialDesignNotes);
  Object.assign(project, details);
  project.serviceTypes = [...new Set([input.serviceType, ...reports.map((report) => report.serviceType).filter(Boolean)])];
  project.visitReportId = (reports.find((report) => report.serviceType === input.serviceType) || reports[0])._id;
  project.contractStatus = ContractStatus.UPLOADED;
  project.contractFileName = input.contractFileName || getObjectFileName(input.contractFileKey);
  project.contractContentType = input.contractContentType || inferContractContentType(input.contractFileKey);
  project.contractUploadedAt = new Date();
  project.contractUploadedBy = actorId as unknown as Types.ObjectId;
  project.status = ProjectStatus.SUBMITTED;
  const photoKeys = project.photoKeys || [];
  const videoKeys = project.videoKeys || [];
  const sketchKeys = project.sketchKeys || [];
  const referenceImageKeys = project.referenceImageKeys || [];
  project.mediaKeys = [...new Set([...photoKeys, ...videoKeys, ...sketchKeys, ...referenceImageKeys])];
  project.designReviewStatus = project.initialDesignKeys?.length || project.initialDesignNotes?.trim() ? 'pending' : 'not_required';
  project = await Project.findOneAndUpdate(
    { _id: projectId, status: ProjectStatus.DRAFT, ocularAppointmentId: ocular._id },
    { $set: {
      ...details,
      serviceTypes: project.serviceTypes,
      visitReportId: project.visitReportId,
      contractStatus: project.contractStatus,
      contractFileName: project.contractFileName,
      contractContentType: project.contractContentType,
      contractUploadedAt: project.contractUploadedAt,
      contractUploadedBy: project.contractUploadedBy,
      status: project.status,
      mediaKeys: project.mediaKeys,
      designReviewStatus: project.designReviewStatus,
    } },
    { new: true, runValidators: true },
  );
  if (!project) throw AppError.conflict('This project is no longer pending ocular');
  for (const report of reports) await syncProjectItemFromReport(project, report, reports);
  await ProjectItem.findOneAndUpdate(
    { projectId: project._id, serviceType: project.serviceType },
    { $set: { ...buildFallbackProjectItem(project, project.serviceType), appointmentId: ocular._id } },
    { upsert: true, new: true },
  );
  await applyAdditionalItemDetails(project, additionalItems);
  await ProjectItem.updateMany({ projectId: project._id, status: ProjectStatus.DRAFT }, { $set: { status: ProjectStatus.SUBMITTED } });
  if (input.initialDesignNotes !== undefined) {
    await syncAppointmentSalesNotes(String(ocular._id), input.initialDesignNotes);
    await ProjectItem.updateMany({ projectId: project._id }, { $set: { initialDesignNotes: project.initialDesignNotes || '' } });
  }
  await AuditLog.create({
    action: AuditAction.PROJECT_UPDATED,
    actorId,
    targetType: 'project',
    targetId: project._id,
    details: { action: 'pending_ocular_finalized', from: ProjectStatus.DRAFT, to: ProjectStatus.SUBMITTED },
    ipAddress: ip,
    userAgent: ua,
  });
  await notifyProjectSubmittedAfterContract(project);
  return project;
}

function assertAssignedSalesOrAdmin(project: any, actorId: string, actorRoles: Role[], message: string) {
  if (!actorRoles.includes(Role.ADMIN) && project.salesStaffId?.toString() !== actorId) {
    throw AppError.forbidden(message);
  }
}

// ── Schedule Ocular Visit (sales staff, after the signed contract is uploaded) ──
export async function scheduleProjectOcular(
  projectId: string,
  input: ProjectOcularVisitInput,
  actorId: string,
  actorRoles: Role[],
  ip?: string,
  ua?: string,
) {
  return withSalesDayLocks((locks) => scheduleProjectOcularLocked(projectId, input, actorId, actorRoles, locks, ip, ua));
}

async function scheduleProjectOcularLocked(
  projectId: string,
  input: ProjectOcularVisitInput,
  actorId: string,
  actorRoles: Role[],
  locks: SalesDayLocks,
  ip?: string,
  ua?: string,
) {
  const project = await Project.findById(projectId);
  if (!project) throw AppError.notFound('Project not found');
  assertAssignedSalesOrAdmin(project, actorId, actorRoles, 'Only the assigned sales staff can schedule the ocular visit');
  if (project.status !== ProjectStatus.DRAFT) {
    throw AppError.conflict('Only a project waiting for its ocular visit can be scheduled');
  }
  if (project.ocularAppointmentId) {
    throw AppError.conflict('The ocular visit is already scheduled for this project');
  }
  if (project.contractStatus !== ContractStatus.UPLOADED) {
    throw AppError.badRequest('Upload the signed contract first before scheduling the ocular visit');
  }

  const sourceAppointment = project.appointmentId ? await Appointment.findById(project.appointmentId) : null;
  const reports = await VisitReport.find({
    $or: [
      ...(project.appointmentId ? [{ appointmentId: project.appointmentId }] : []),
      { linkedProjectId: project._id },
    ],
    visitType: 'consultation',
  }).sort({ createdAt: 1 });
  if (sourceAppointment && reports.length === 0) {
    throw AppError.badRequest('Complete the consultation report before scheduling an ocular visit');
  }

  const customerId = project.customerId.toString();
  const projectSalesStaffId = project.salesStaffId.toString();
  // The project's own sales staff always takes the ocular visit. Only an appointment agent (or an
  // admin) can hand it to someone else afterwards, from the appointment (reassignAppointmentSales).
  // prepareProjectOcularSchedule checks they are free for the visit's busy time: from leaving the
  // shop until back, from the site's route.
  const ocularSite = await resolveOcularVisitData(AppointmentType.OCULAR, input.formattedAddress, input.customerLocation);
  const salesStaffId = await prepareProjectOcularSchedule({
    customerId,
    date: input.date,
    slotCode: input.slotCode,
    salesStaffId: projectSalesStaffId,
    consultationDate: sourceAppointment?.date,
    locks,
    lockedBy: actorId,
    route: ocularSite
      ? { travelDurationMinutes: ocularSite.travelDurationMinutes, distanceKm: ocularSite.distanceKm, customerLocation: ocularSite.customerLocation }
      : undefined,
  });
  const ocularFeePending = Boolean(ocularSite && !ocularSite.ocularFeeBreakdown.isWithinNCR && ocularSite.ocularFee > 0);
  if (ocularSite?.formattedAddress) project.siteAddress = ocularSite.formattedAddress;

  const primaryReport = reports.find((report) => report._id.toString() === project.visitReportId?.toString())
    || reports.find((report) => report.serviceType === project.serviceType)
    || reports[0];
  const serviceTypes = project.serviceTypes?.length ? project.serviceTypes : [project.serviceType];

  await attachOcularAppointmentToProject({
    project,
    customerId,
    salesStaffId,
    sourceAppointment,
    primaryReport,
    reports,
    serviceTypes,
    serviceTypeCustom: project.serviceTypeCustom || sourceAppointment?.serviceTypeCustom,
    initialDesignNotes: project.initialDesignNotes,
    overrideReportNotes: false,
    ocularVisit: input,
    ocularSite,
    ocularFeePending,
    actorId,
    ip,
    ua,
  });

  // Record the step on the project too, not only on the new ocular appointment.
  await AuditLog.create({
    action: AuditAction.PROJECT_UPDATED,
    actorId,
    targetType: 'project',
    targetId: project._id,
    details: {
      action: 'ocular_scheduled',
      ocularAppointmentId: project.ocularAppointmentId,
      date: input.date,
      slotCode: input.slotCode,
      ocularFeePending,
      ocularStaffId: salesStaffId,
    },
    ipAddress: ip,
    userAgent: ua,
  });

  // The agent who handled the consultation sees the visit on the schedule; cashiers expect the
  // ocular fee when one is due. The customer is told by attachOcularAppointmentToProject.
  const when = formatNotificationDate(input.date, input.slotCode);
  const link = `/appointments/${project.ocularAppointmentId}`;
  // Whoever takes the visit was told by attachOcularAppointmentToProject ("Ocular Visit Assigned").
  if (sourceAppointment) {
    await notifyBookingAgents(
      sourceAppointment,
      NotificationCategory.APPOINTMENT,
      'Ocular Visit Scheduled',
      `The ocular visit for "${project.title}" (${project.projectNumber}) is scheduled on ${when}.`,
      link,
      actorId,
    );
  }
  if (ocularFeePending) {
    await notifyRoleExcept(
      Role.CASHIER,
      NotificationCategory.PAYMENT,
      'Ocular Fee Due',
      `An ocular fee is due for "${project.title}" (${project.projectNumber}); the visit is on ${when}.`,
      link,
      actorId,
    );
  }

  return project;
}

const SERVICE_TYPE_LABEL: Record<string, string> = {
  railings: 'Railings', grills: 'Grills', gates: 'Gates', fences: 'Fences', kitchen_counter: 'Kitchen Counter',
  kitchen_cabinet: 'Kitchen Cabinet', table: 'Table', chair: 'Chair', shelving: 'Shelving', door: 'Door',
  window_frame: 'Window Frame', canopy: 'Canopy', staircase: 'Staircase', balustrade: 'Balustrade', signage: 'Signage',
};

function hasValue(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === 'object') return Object.values(value as Record<string, unknown>).some(hasValue);
  if (typeof value === 'string') return value.trim().length > 0;
  return value !== undefined && value !== null && value !== false;
}

/** Whether the sales staff entered anything on a visit report. */
function reportHasDetails(report: Record<string, any>): boolean {
  return ['lineItems', 'measurements', 'siteConditions', 'materials', 'finishes', 'preferredDesign', 'customerRequirements',
    'notes', 'specifications', 'discussionNotes', 'photoKeys', 'videoKeys', 'sketchKeys', 'referenceImageKeys']
    .some((key) => hasValue(typeof report.toObject === 'function' ? report.toObject()[key] : report[key]));
}

// ── Done Ocular (sales staff): DRAFT "For Ocular" → SUBMITTED "For Review" ──
export async function markOcularDone(
  projectId: string,
  actorId: string,
  actorRoles: Role[],
  ip?: string,
  ua?: string,
  /** Set when the system sends the project for review on its own after the ocular report. */
  automatic = false,
) {
  const project = await Project.findById(projectId);
  if (!project) throw AppError.notFound('Project not found');
  assertAssignedSalesOrAdmin(project, actorId, actorRoles, 'Only the assigned sales staff can mark the ocular visit as done');
  if (project.status !== ProjectStatus.DRAFT) {
    throw AppError.conflict('This project is no longer waiting for its ocular visit');
  }
  if (project.contractStatus !== ContractStatus.UPLOADED) {
    throw AppError.badRequest('Upload the signed contract first');
  }
  if (!project.ocularAppointmentId) {
    throw AppError.badRequest('An ocular visit is needed. Schedule the ocular visit first.');
  }
  const ocular = await Appointment.findById(project.ocularAppointmentId);
  if (!ocular || ocular.status !== AppointmentStatus.COMPLETED) {
    throw AppError.badRequest('An ocular visit is needed. Finish the ocular visit and submit its report first.');
  }
  const allReports = await VisitReport.find({ appointmentId: ocular._id }).sort({ createdAt: 1 });
  const isSubmitted = (report: { status: string }) => [VisitReportStatus.SUBMITTED, VisitReportStatus.COMPLETED].includes(report.status as VisitReportStatus);
  // Untouched drafts (e.g. placeholders the system created per service) don't block Done Ocular;
  // only drafts the sales staff actually started must be submitted.
  const pendingReports = allReports.filter((report) => !isSubmitted(report) && reportHasDetails(report));
  const reports = allReports.filter(isSubmitted);
  if (pendingReports.length) {
    const items = [...new Set(pendingReports.map((report) => SERVICE_TYPE_LABEL[report.serviceType as string] || report.serviceTypeCustom || 'Custom'))];
    throw AppError.badRequest(`Submit the remaining ocular report before marking the ocular visit as done: ${items.join(', ')}`);
  }
  if (!reports.length) {
    throw AppError.badRequest('Submit all ocular reports before marking the ocular visit as done');
  }

  const serviceTypes = [...new Set([project.serviceType, ...reports.map((report) => report.serviceType).filter(Boolean)])];
  const visitReportId = (reports.find((report) => report._id.toString() === project.visitReportId?.toString())
    || reports.find((report) => report.serviceType === project.serviceType)
    || reports[0])._id;
  const mediaKeys = [...new Set([
    ...(project.mediaKeys || []),
    ...(project.photoKeys || []),
    ...(project.videoKeys || []),
    ...(project.sketchKeys || []),
    ...(project.referenceImageKeys || []),
  ])];
  const designReviewStatus = project.designReviewStatus === 'approved'
    ? 'approved'
    : project.initialDesignKeys?.length || project.initialDesignNotes?.trim() ? 'pending' : 'not_required';

  const updated = await Project.findOneAndUpdate(
    { _id: project._id, status: ProjectStatus.DRAFT, ocularAppointmentId: ocular._id },
    { $set: { serviceTypes, visitReportId, mediaKeys, designReviewStatus, status: ProjectStatus.SUBMITTED } },
    { new: true, runValidators: true },
  );
  if (!updated) throw AppError.conflict('This project is no longer waiting for its ocular visit');

  for (const report of reports) await syncProjectItemFromReport(updated, report, reports);
  await ProjectItem.findOneAndUpdate(
    { projectId: updated._id, serviceType: updated.serviceType },
    { $setOnInsert: { ...buildFallbackProjectItem(updated, updated.serviceType), appointmentId: ocular._id } },
    { upsert: true, new: true },
  );
  await ProjectItem.updateMany({ projectId: updated._id, status: ProjectStatus.DRAFT }, { $set: { status: ProjectStatus.SUBMITTED } });

  await AuditLog.create({
    action: AuditAction.PROJECT_UPDATED,
    actorId,
    targetType: 'project',
    targetId: updated._id,
    details: {
      action: 'ocular_marked_done',
      from: ProjectStatus.DRAFT,
      to: ProjectStatus.SUBMITTED,
      ...(automatic ? { automatic: true, reason: 'ocular_report_submitted' } : {}),
    },
    ipAddress: ip,
    userAgent: ua,
  });
  await notifyProjectSubmittedAfterContract(updated);
  return updated;
}

/**
 * There is no Done Ocular button: once the ocular visit is finished and its reports are in, a
 * For Ocular project with a signed contract moves to For Review on its own. Safe to call any time;
 * it does nothing until those conditions hold. Returns the updated project when it moved.
 */
export async function autoSendOcularProjectForReview(ocularAppointmentId: string | Types.ObjectId) {
  try {
    const project = await Project.findOne({
      ocularAppointmentId,
      status: ProjectStatus.DRAFT,
      contractStatus: ContractStatus.UPLOADED,
    });
    if (!project) return null;
    const ocular = await Appointment.findById(ocularAppointmentId);
    if (ocular?.status !== AppointmentStatus.COMPLETED) return null;
    return await markOcularDone(
      project._id.toString(),
      project.salesStaffId.toString(),
      [Role.SALES_STAFF, Role.ADMIN],
      undefined,
      undefined,
      true,
    );
  } catch (error) {
    // e.g. a started report on this visit is still a draft; the next submission runs this again.
    logger.info(`Project for ocular ${ocularAppointmentId} stays For Ocular: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

// ── Update Project Details ──

export async function updateProject(
  projectId: string,
  input: UpdateProjectInput,
  actorId: string,
  ip?: string,
  ua?: string,
  actorRoles: Role[] = [],
) {
  const project = await Project.findById(projectId);
  if (!project) throw AppError.notFound('Project not found');

  // Only editable in draft/submitted status
  if (![ProjectStatus.DRAFT, ProjectStatus.SUBMITTED].includes(project.status)) {
    throw AppError.badRequest('Project can only be edited in draft or submitted status');
  }

  if (input.deliveryType !== undefined && !actorRoles.includes(Role.ADMIN)) {
    throw AppError.forbidden('Only an admin can change the delivery type');
  }

  const changes: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) {
      (project as any)[key] = value;
      changes[key] = value;
    }
  }

  await project.save();

  await AuditLog.create({
    action: AuditAction.PROJECT_UPDATED,
    actorId,
    targetType: 'project',
    targetId: project._id,
    details: changes,
    ipAddress: ip,
    userAgent: ua,
  });

  if (input.estimatedCompletionDate !== undefined) await triggerFabricationAutoAssign('deadline_changed');
  return project;
}

// ── Assign Engineers ──

export async function assignEngineers(
  projectId: string,
  input: AssignEngineersInput,
  actorId: string,
  ip?: string,
  ua?: string,
) {
  const project = await Project.findById(projectId);
  if (!project) throw AppError.notFound('Project not found');

  if (project.status === ProjectStatus.DRAFT) {
    throw AppError.badRequest('Complete the pending ocular project before assigning engineers');
  }

  if (
    [ProjectStatus.DRAFT, ProjectStatus.SUBMITTED].includes(project.status)
    && project.contractStatus !== ContractStatus.UPLOADED
  ) {
    throw AppError.badRequest('A signed contract must be uploaded before engineers can claim or be assigned');
  }

  // Verify all are engineers
  const engineers = await User.find({
    _id: { $in: input.engineerIds },
    roles: Role.ENGINEER,
    isActive: true,
  });
  if (engineers.length !== input.engineerIds.length) {
    throw AppError.badRequest('One or more engineer IDs are invalid');
  }

  const previousEngineerIds = (project.engineerIds || []).map(String);
  project.engineerIds = input.engineerIds as unknown as Types.ObjectId[];

  // Auto-transition to BLUEPRINT if project is in SUBMITTED status
  if (project.status === ProjectStatus.SUBMITTED) {
    projectStateMachine.assertTransition(project.status, ProjectStatus.BLUEPRINT);
    project.status = ProjectStatus.BLUEPRINT;
  }

  await project.save();
  await ProjectItem.updateMany(
    {
      projectId: project._id,
      status: { $in: [ProjectStatus.DRAFT, ProjectStatus.SUBMITTED] },
    },
    { $set: { status: ProjectStatus.BLUEPRINT } },
  );

  await AuditLog.create({
    action: AuditAction.PROJECT_REASSIGNED,
    actorId,
    targetType: 'project',
    targetId: project._id,
    details: { engineerIds: input.engineerIds },
    ipAddress: ip,
    userAgent: ua,
  });

  // Notify engineers (2026-11-28): only the ones newly on the project, and anyone taken off it
  // (never the person who made the change). These show under Assigned.
  const link = `/projects/${project._id}`;
  for (const eng of engineers) {
    if (previousEngineerIds.includes(String(eng._id))) continue;
    await createAndSendNotification(
      eng._id,
      NotificationCategory.SYSTEM,
      'Project Assigned',
      `You have been assigned to project "${project.title}".`,
      link,
    );
  }
  const nextEngineerIds = input.engineerIds.map(String);
  await notifyUsers(
    previousEngineerIds.filter((id) => !nextEngineerIds.includes(id)),
    NotificationCategory.SYSTEM,
    'Project Assignment Changed',
    `You are no longer assigned to project "${project.title}".`,
    link,
    { excludeUserId: actorId },
  );

  return attachProjectItems(project);
}

export async function reassignProjectSalesStaff(
  projectId: string,
  input: ReassignProjectSalesInput,
  actorId: string,
  actorRoles: Role[],
  ip?: string,
  ua?: string,
) {
  const project = await Project.findById(projectId);
  if (!project) throw AppError.notFound('Project not found');

  if ([ProjectStatus.CANCELLED, ProjectStatus.COMPLETED].includes(project.status)) {
    throw AppError.badRequest('Sales reassignment is not allowed for completed or cancelled projects');
  }

  const previousSalesStaffId = project.salesStaffId.toString();
  if (previousSalesStaffId === input.salesStaffId) {
    return project;
  }

  const isAdmin = actorRoles.includes(Role.ADMIN);
  const isAssignedSales = actorRoles.includes(Role.SALES_STAFF) && previousSalesStaffId === actorId;
  if (!isAdmin && !isAssignedSales) {
    throw AppError.forbidden('Only admins or the assigned sales staff can reassign this project');
  }

  const nextSalesStaff = await User.findOne({
    _id: input.salesStaffId,
    roles: Role.SALES_STAFF,
    isActive: true,
  }).select('availabilityStatus');
  if (!nextSalesStaff) throw AppError.badRequest('Invalid sales staff ID');

  if (
    nextSalesStaff.availabilityStatus === StaffAvailabilityStatus.UNAVAILABLE
    || nextSalesStaff.availabilityStatus === StaffAvailabilityStatus.ON_LEAVE
  ) {
    throw AppError.badRequest('Selected sales staff is currently unavailable');
  }

  project.salesStaffId = input.salesStaffId as unknown as Types.ObjectId;
  await project.save();

  const [appointmentUpdate, visitReportUpdate] = project.appointmentId ? await Promise.all([
    Appointment.updateOne(
      { _id: project.appointmentId, status: { $nin: [AppointmentStatus.CANCELLED, AppointmentStatus.NO_SHOW] } },
      { $set: { salesStaffId: nextSalesStaff._id } },
    ),
    VisitReport.updateMany(
      { appointmentId: project.appointmentId, status: VisitReportStatus.DRAFT },
      { $set: { salesStaffId: nextSalesStaff._id } },
    ),
  ]) : [{ modifiedCount: 0 }, { modifiedCount: 0 }];

  await AuditLog.create({
    action: AuditAction.PROJECT_REASSIGNED,
    actorId,
    targetType: 'project',
    targetId: project._id,
    details: {
      reassigned: true,
      scope: 'sales_staff',
      previousSalesStaffId,
      salesStaffId: input.salesStaffId,
      reason: input.reason || null,
      appointmentUpdated: appointmentUpdate.modifiedCount,
      draftVisitReportsUpdated: visitReportUpdate.modifiedCount,
    },
    ipAddress: ip,
    userAgent: ua,
  });

  await createAndSendNotification(
    input.salesStaffId,
    NotificationCategory.PROJECT,
    'Project Reassigned',
    `You were assigned to project "${project.title}".`,
    `/projects/${project._id}`,
  );

  await createAndSendNotification(
    previousSalesStaffId,
    NotificationCategory.PROJECT,
    'Project Reassignment',
    `Project "${project.title}" was reassigned to another sales staff member.`,
    `/projects/${project._id}`,
  );

  await createAndSendNotification(
    project.customerId,
    NotificationCategory.PROJECT,
    'Project Team Update',
    `Your project "${project.title}" now has an updated assigned sales staff.`,
    `/projects/${project._id}`,
  );

  return project;
}

function hasInitialDesignSubmission(project: {
  initialDesignKeys?: string[];
  initialDesignNotes?: string;
}) {
  return Boolean(project.initialDesignKeys?.length || project.initialDesignNotes?.trim());
}

function isHistoricalInitialDesignBackfillEligible(projectStatus: ProjectStatus, hasBlueprint: boolean) {
  return hasBlueprint || [
    ProjectStatus.APPROVED,
    ProjectStatus.PAYMENT_PENDING,
    ProjectStatus.FABRICATION,
    ProjectStatus.COMPLETED,
  ].includes(projectStatus);
}

function buildContractData(
  project: any,
  blueprint: any,
  paymentPlan: {
    totalAmount: number;
    isPayInFull: boolean;
    stages: Array<{ label: string; percentage: number; amount: number; description?: string }>;
  },
) {
  const customer = project.customerId as any;
  const engineers = project.engineerIds as any[];

  return {
    projectTitle: project.title,
    projectDescription: project.description,
    siteAddress: project.siteAddress,
    serviceType: project.serviceType,
    customerName: `${customer.firstName} ${customer.lastName}`,
    customerEmail: customer.email,
    customerPhone: customer.phone,
    customerAddress: customer.address,
    engineerNames: engineers.map((e: any) => `${e.firstName} ${e.lastName}`),
    totalAmount: paymentPlan.totalAmount,
    paymentType: paymentPlan.isPayInFull ? 'full' : 'installment',
    stages: paymentPlan.stages.map((stage) => ({
      label: stage.label,
      percentage: stage.percentage,
      amount: stage.amount,
      description: stage.description,
    })),
    estimatedDuration: blueprint.quotation?.estimatedDuration,
    materialType: project.materialType,
    finishColor: project.finishColor,
    quantity: project.quantity,
    customerSignatureKey: customer.signatureKey || null,
    engineerSignatureKey: engineers[0]?.signatureKey || null,
    contractSignedAt: project.contractSignedAt || null,
    quotationLineItems: blueprint.quotation?.lineItems?.map((lineItem: any) => ({
      label: lineItem.label,
      quantity: lineItem.quantity,
      materials: lineItem.materials,
      labor: lineItem.labor,
      amount: lineItem.amount,
    })),
    quotationFees: blueprint.quotation?.fees || blueprint.quotation?.discount,
    quotationFeesLabel: blueprint.quotation?.fees ? describeDeliveryFee(blueprint.quotation?.deliveryFee) : undefined,
    quotationValidityDays: blueprint.quotation?.validityDays,
    scopeOfWork: blueprint.quotation?.inclusions || blueprint.quotation?.breakdown,
  } satisfies ContractData;
}

export async function reviewInitialDesign(
  projectId: string,
  input: ReviewInitialDesignInput,
  actorId: string,
  ip?: string,
  ua?: string,
) {
  const project = await Project.findById(projectId);
  if (!project) throw AppError.notFound('Project not found');

  const canReview = project.engineerIds.some((id) => id.toString() === actorId);
  const actor = await User.findById(actorId).select('roles firstName lastName');
  const isAdmin = actor?.roles?.includes(Role.ADMIN);

  if (!canReview && !isAdmin) {
    throw AppError.forbidden('Only an assigned engineer or admin can review the initial design');
  }

  const projectItem = input.projectItemId
    ? await ProjectItem.findOne({ _id: input.projectItemId, projectId: project._id })
    : null;

  if (input.projectItemId && !projectItem) {
    throw AppError.notFound('Project item not found');
  }

  if (
    projectItem
    && !hasInitialDesignSubmission(projectItem)
    && projectItem.serviceType === project.serviceType
    && (!projectItem.selectedDesignTemplateId || projectItem.selectedDesignTemplateId === project.selectedDesignTemplateId)
    && hasInitialDesignSubmission(project)
  ) {
    projectItem.initialDesignKeys = project.initialDesignKeys || [];
    projectItem.initialDesignNotes = project.initialDesignNotes;
    projectItem.designReviewStatus = 'pending';
  }

  const reviewTarget = projectItem || project;
  if (!hasInitialDesignSubmission(reviewTarget)) {
    throw AppError.badRequest('No initial design has been submitted for this item');
  }

  if (reviewTarget.designReviewStatus === 'approved' && input.decision === 'approved') {
    return attachProjectItems(project);
  }
  if (input.decision === 'declined' && !input.notes?.trim()) {
    throw AppError.badRequest('Internal review notes are required when declining the initial design');
  }

  reviewTarget.designReviewStatus = input.decision;
  reviewTarget.designReviewNotes = input.notes;
  reviewTarget.designReviewedBy = actorId as unknown as Types.ObjectId;
  reviewTarget.designReviewedAt = new Date();
  if (projectItem) {
    await projectItem.save();
    await syncProjectDesignReviewRollup(project);
  } else {
    project.designReviewStatus = input.decision;
    project.designReviewNotes = input.notes;
    project.designReviewedBy = actorId as unknown as Types.ObjectId;
    project.designReviewedAt = new Date();
  }
  await project.save();

  await AuditLog.create({
    action: AuditAction.PROJECT_UPDATED,
    actorId,
    targetType: 'project',
    targetId: project._id,
    details: {
      action: 'initial_design_reviewed',
      projectItemId: projectItem?._id || null,
      itemTitle: projectItem?.title || null,
      decision: input.decision,
      notes: input.notes || null,
    },
    ipAddress: ip,
    userAgent: ua,
  });

  await createAndSendNotification(
    project.salesStaffId,
    NotificationCategory.PROJECT,
    input.decision === 'approved' ? 'Initial Design Approved' : 'Initial Design Needs Changes',
    input.decision === 'approved'
      ? `The initial design for "${projectItem?.title || project.title}" has been approved by engineering.`
      : `Engineering declined the initial design for "${projectItem?.title || project.title}".${input.notes ? ` Notes: ${input.notes}` : ''}`,
    `/projects/${project._id}`,
  );

  return attachProjectItems(project);
}

export async function resubmitInitialDesign(
  projectId: string,
  input: ResubmitInitialDesignInput,
  actorId: string,
  ip?: string,
  ua?: string,
) {
  const project = await Project.findById(projectId);
  if (!project) throw AppError.notFound('Project not found');

  const actor = await User.findById(actorId).select('roles');
  const isAdmin = actor?.roles?.includes(Role.ADMIN);
  const isAssignedSales = String(project.salesStaffId) === actorId;
  if (!isAdmin && !isAssignedSales) {
    throw AppError.forbidden('Only the assigned sales staff or an admin can update the initial design');
  }

  if (![ProjectStatus.SUBMITTED, ProjectStatus.BLUEPRINT].includes(project.status)) {
    throw AppError.badRequest('Initial design can only be updated before blueprint review begins');
  }

  const existingBlueprint = await Blueprint.findOne({ projectId }).select('_id');
  if (existingBlueprint) {
    throw AppError.badRequest('Initial design can no longer be updated after the blueprint has been uploaded');
  }

  const projectItem = input.projectItemId
    ? await ProjectItem.findOne({ _id: input.projectItemId, projectId: project._id })
    : null;

  if (input.projectItemId && !projectItem) {
    throw AppError.notFound('Project item not found');
  }

  if (projectItem) {
    projectItem.initialDesignKeys = input.initialDesignKeys || [];
    projectItem.initialDesignNotes = input.initialDesignNotes || undefined;
    projectItem.designReviewStatus = 'pending';
    projectItem.designReviewedBy = undefined;
    projectItem.designReviewedAt = undefined;
    projectItem.designReviewNotes = undefined;
    await projectItem.save();
    project.initialDesignKeys = input.initialDesignKeys || [];
    project.initialDesignNotes = input.initialDesignNotes || undefined;
    await syncProjectDesignReviewRollup(project);
  } else {
    project.initialDesignKeys = input.initialDesignKeys || [];
    project.initialDesignNotes = input.initialDesignNotes || undefined;
    project.designReviewStatus = 'pending';
    project.designReviewedBy = undefined;
    project.designReviewedAt = undefined;
    project.designReviewNotes = undefined;
  }
  await project.save();

  await AuditLog.create({
    action: AuditAction.PROJECT_UPDATED,
    actorId,
    targetType: 'project',
    targetId: project._id,
    details: {
      action: 'initial_design_resubmitted',
      projectItemId: projectItem?._id || null,
      itemTitle: projectItem?.title || null,
      initialDesignKeyCount: projectItem ? projectItem.initialDesignKeys.length : project.initialDesignKeys.length,
      hasNotes: projectItem ? !!projectItem.initialDesignNotes : !!project.initialDesignNotes,
    },
    ipAddress: ip,
    userAgent: ua,
  });

  for (const engineerId of project.engineerIds) {
    await createAndSendNotification(
      engineerId,
      NotificationCategory.PROJECT,
      'Initial Design Resubmitted',
      `Sales staff updated the initial design for "${projectItem?.title || project.title}". Please review it again.`,
      `/projects/${project._id}`,
    );
  }

  return attachProjectItems(project);
}

export async function backfillInitialDesign(
  projectId: string,
  input: BackfillInitialDesignInput,
  actorId: string,
  ip?: string,
  ua?: string,
) {
  const project = await Project.findById(projectId);
  if (!project) throw AppError.notFound('Project not found');

  const existingBlueprint = await Blueprint.findOne({ projectId }).select('_id');
  if (!isHistoricalInitialDesignBackfillEligible(project.status, Boolean(existingBlueprint))) {
    throw AppError.badRequest('Use the standard initial design workflow before blueprint review begins');
  }

  project.initialDesignKeys = input.initialDesignKeys || [];
  project.initialDesignNotes = input.initialDesignNotes || undefined;
  project.initialDesignBackfill = {
    isSyntheticDemo: true,
    reason: input.backfillReason,
    backfilledAt: new Date(),
    backfilledBy: actorId as unknown as Types.ObjectId,
  };

  if (!hasInitialDesignSubmission(project)) {
    throw AppError.badRequest('Provide at least one design file or a note');
  }

  if (project.designReviewStatus === 'pending' || project.designReviewStatus === 'declined') {
    project.designReviewStatus = 'not_required';
    project.designReviewedBy = undefined;
    project.designReviewedAt = undefined;
    project.designReviewNotes = undefined;
  }

  await project.save();

  await AuditLog.create({
    action: AuditAction.PROJECT_UPDATED,
    actorId,
    targetType: 'project',
    targetId: project._id,
    details: {
      action: 'initial_design_backfilled',
      syntheticDemo: true,
      reason: input.backfillReason,
      initialDesignKeyCount: project.initialDesignKeys.length,
      hasNotes: !!project.initialDesignNotes,
    },
    ipAddress: ip,
    userAgent: ua,
  });

  return project;
}

function itemScopedQuery(projectId: string, projectItemId?: string) {
  return projectItemId
    ? { projectId, projectItemId }
    : { projectId, projectItemId: { $exists: false } };
}

type BuiltPaymentStages = Awaited<ReturnType<typeof buildPaymentStages>>;

async function getActiveProjectItems(projectId: string) {
  return ProjectItem.find({ projectId }).sort({ createdAt: 1 });
}

async function buildPaymentStages(projectId: string, paymentType: 'full' | 'installment', projectItemId?: string) {
  const blueprint = await Blueprint.findOne(itemScopedQuery(projectId, projectItemId)).sort({ version: -1 });
  if (!blueprint?.quotation || blueprint.status !== 'approved') {
    throw AppError.badRequest('Customer payment selection is only available after the approved quotation is ready');
  }
  if (blueprint.quotationReviewStatus !== 'sent_to_customer') {
    throw AppError.badRequest('Customer payment selection is available only after the approved quotation is sent to the customer');
  }

  const quotedTotal = Number(blueprint.quotation.total);
  const baseTotal = Number.isFinite(quotedTotal) && quotedTotal > 0 ? quotedTotal : 1;
  const installmentConfig = await getInstallmentConfig();
  const isPayInFull = paymentType === 'full';
  const totalAmount = isPayInFull
    ? baseTotal
    : Math.round(baseTotal * (1 + installmentConfig.surchargePercent / 100) * 100) / 100;

  const stages = isPayInFull
    ? [{
      stageId: uuidv4(),
      label: 'Full Payment',
      description: 'Due before fabrication starts',
      percentage: 100,
      amount: totalAmount,
      status: PaymentStageStatus.PENDING,
      amountPaid: 0,
      creditApplied: 0,
      remainingBalance: totalAmount,
      activatedAt: new Date(),
    }]
    : installmentConfig.split.map((pct, idx) => {
      const amount = Math.round((totalAmount * pct / 100) * 100) / 100;
      const milestone = blueprint.quotation?.paymentMilestones?.[idx];
      return {
        stageId: uuidv4(),
        label: milestone?.label || installmentConfig.stageLabels[idx] || `Stage ${idx + 1}`,
        description: milestone?.description || milestone?.trigger || installmentConfig.stageDescriptions[idx] || '',
        percentage: pct,
        amount,
        status: PaymentStageStatus.PENDING,
        amountPaid: 0,
        creditApplied: 0,
        remainingBalance: amount,
        activatedAt: idx === 0 ? new Date() : null,
      };
    });

  return {
    blueprint,
    baseTotal,
    totalAmount,
    isPayInFull,
    surchargePercent: isPayInFull ? 0 : installmentConfig.surchargePercent,
    stages,
  };
}

async function buildContractItemBuildsFromPlans(
  projectId: string,
  projectItems: any[],
  plans: any[],
) {
  const itemBuilds = await Promise.all(plans.map(async (plan) => {
    const item = projectItems.find((projectItem) => projectItem._id.toString() === plan.projectItemId?.toString());
    const blueprint = await Blueprint.findOne(itemScopedQuery(projectId, plan.projectItemId?.toString())).sort({ version: -1 });

    return blueprint?.quotation
      ? {
        item,
        built: {
          blueprint,
          baseTotal: plan.baseAmount ?? plan.totalAmount,
          totalAmount: plan.totalAmount,
          isPayInFull: plan.isPayInFull,
          surchargePercent: 0,
          stages: plan.stages,
        },
      }
      : null;
  }));

  return itemBuilds.filter(Boolean) as Array<{ item?: any; built: BuiltPaymentStages }>;
}

function buildAggregateContractData(
  project: any,
  itemBuilds: Array<{ item?: any; built: BuiltPaymentStages }>,
  paymentType: 'full' | 'installment',
) {
  const firstBuilt = itemBuilds[0]?.built;
  if (!firstBuilt) {
    throw AppError.badRequest('No approved item quotations are available for contract generation');
  }

  const totalAmount = itemBuilds.reduce((sum, entry) => sum + entry.built.totalAmount, 0);
  const maxStageCount = Math.max(...itemBuilds.map((entry) => entry.built.stages.length));
  const stages = Array.from({ length: maxStageCount }).map((_, index) => {
    const matchingStages = itemBuilds
      .map((entry) => entry.built.stages[index])
      .filter(Boolean);
    const firstStage = matchingStages[0];
    const amount = matchingStages.reduce((sum, stage) => sum + stage.amount, 0);
    const percentage = totalAmount > 0 ? Math.round((amount / totalAmount) * 10000) / 100 : 0;
    return {
      label: paymentType === 'full' ? 'Full Payment' : firstStage?.label || `Stage ${index + 1}`,
      description: firstStage?.description,
      percentage,
      amount,
    };
  });

  const quotationLineItems = itemBuilds.flatMap(({ item, built }) => {
    const itemTitle = item?.title || project.title;
    return (built.blueprint.quotation?.lineItems || []).map((lineItem: any) => ({
      label: `${itemTitle}: ${lineItem.label}`,
      quantity: lineItem.quantity,
      materials: lineItem.materials,
      labor: lineItem.labor,
      amount: lineItem.amount,
    }));
  });

  const lineItems = itemBuilds.flatMap(({ item }) => (
    (item?.lineItems || []).map((lineItem: any) => ({
      label: `${item.title}: ${lineItem.label}`,
      length: lineItem.length,
      width: lineItem.width,
      height: lineItem.height,
      quantity: lineItem.quantity,
      notes: lineItem.notes,
    }))
  ));

  return {
    ...buildContractData(project, firstBuilt.blueprint, {
      totalAmount,
      isPayInFull: paymentType === 'full',
      stages,
    }),
    serviceType: itemBuilds.map(({ item }) => item?.title).filter(Boolean).join(', ') || project.serviceType,
    lineItems,
    quotationLineItems,
    quotationFees: itemBuilds.reduce((sum, entry) => sum + (entry.built.blueprint.quotation?.fees || 0), 0),
    quotationFeesLabel: (() => {
      const deliveryFees = itemBuilds.map((entry) => entry.built.blueprint.quotation?.deliveryFee).filter(Boolean);
      return deliveryFees.length === 1 ? describeDeliveryFee(deliveryFees[0]) : undefined;
    })(),
    scopeOfWork: itemBuilds
      .map(({ item, built }) => {
        const title = item?.title || project.title;
        const scope = built.blueprint.quotation?.inclusions || built.blueprint.quotation?.breakdown;
        return scope ? `${title}: ${scope}` : null;
      })
      .filter(Boolean)
      .join('\n\n') || firstBuilt.blueprint.quotation?.inclusions || firstBuilt.blueprint.quotation?.breakdown,
  };
}

// One project-level plan (no projectItemId) whose stages add up every item's matching stage.
function roundMoney(value: number) {
  return Math.round(value * 100) / 100;
}

function buildCombinedPlan(projectId: unknown, builds: BuiltPaymentStages[], createdBy: string) {
  const first = builds[0]!;
  return {
    projectId,
    baseAmount: roundMoney(builds.reduce((sum, built) => sum + built.baseTotal, 0)),
    surchargePercent: first.surchargePercent,
    totalAmount: roundMoney(builds.reduce((sum, built) => sum + built.totalAmount, 0)),
    isPayInFull: first.isPayInFull,
    stages: first.stages.map((stage, index) => {
      const amount = roundMoney(builds.reduce((sum, built) => sum + (built.stages[index]?.amount || 0), 0));
      return { ...stage, stageId: uuidv4(), amount, remainingBalance: amount };
    }),
    createdBy,
  };
}

export async function selectPaymentPlan(
  projectId: string,
  input: SelectPaymentPlanInput,
  actorId: string,
  ip?: string,
  ua?: string,
) {
  const project = await Project.findById(projectId)
    .populate('customerId', 'firstName lastName email phone address signatureKey')
    .populate('engineerIds', 'firstName lastName phone signatureKey');

  if (!project) throw AppError.notFound('Project not found');
  if (String((project.customerId as any)._id ?? project.customerId) !== actorId) {
    throw AppError.forbidden('Only the project customer can select a payment plan');
  }

  const projectItems = await getActiveProjectItems(projectId);
  // A project with several items is billed and paid once: one combined plan for all items,
  // instead of the customer choosing and paying for each item separately.
  const isCombinedPlan = projectItems.length > 1;

  const selectedItem = input.projectItemId
    ? projectItems.find((item) => item._id.toString() === input.projectItemId)
    : projectItems[0];

  if (input.projectItemId && !selectedItem) {
    throw AppError.notFound('Project item not found');
  }

  const paymentTargets = isCombinedPlan
    ? projectItems.map((item) => ({ item, projectItemId: item._id.toString() }))
    : selectedItem
      ? [{ item: selectedItem, projectItemId: selectedItem._id.toString() }]
      : [{ item: undefined, projectItemId: input.projectItemId }];

  const selectedItemAllowsPayment = selectedItem
    ? [ProjectStatus.APPROVED, ProjectStatus.PAYMENT_PENDING].includes(selectedItem.status)
    : false;
  const projectAllowsPayment = [ProjectStatus.APPROVED, ProjectStatus.PAYMENT_PENDING].includes(project.status);

  if (!projectAllowsPayment && !selectedItemAllowsPayment) {
    throw AppError.badRequest('Payment plan selection is only available after blueprint approval');
  }
  if (isCombinedPlan && !projectItems.every((item) => [ProjectStatus.APPROVED, ProjectStatus.PAYMENT_PENDING].includes(item.status))) {
    throw AppError.badRequest('Payment is available once the blueprint and costing of every item are approved');
  }

  // Throws for any item whose approved quotation has not been sent to the customer yet.
  const itemBuilds = await Promise.all(paymentTargets.map(async (target) => ({
    item: target.item,
    projectItemId: target.projectItemId,
    built: await buildPaymentStages(projectId, input.paymentType, target.projectItemId),
  })));

  const existingPlans = isCombinedPlan
    ? await PaymentPlan.find({ projectId: project._id })
    : await Promise.all(
      paymentTargets.map((target) => PaymentPlan.findOne(itemScopedQuery(String(project._id), target.projectItemId))),
    );

  if (existingPlans.some(Boolean)) {
    throw AppError.conflict(
      isCombinedPlan ? 'A payment plan already exists for this project' : 'A payment plan already exists for this item',
      ErrorCode.DUPLICATE_ENTRY,
    );
  }

  const planDocs = await applyFeeCreditsToNewPlans(project._id, isCombinedPlan
    ? [buildCombinedPlan(project._id, itemBuilds.map(({ built }) => built), actorId)]
    : itemBuilds.map(({ projectItemId, built }) => ({
      projectId: project._id,
      projectItemId,
      baseAmount: built.baseTotal,
      surchargePercent: built.surchargePercent,
      totalAmount: built.totalAmount,
      isPayInFull: built.isPayInFull,
      stages: built.stages,
      createdBy: actorId,
    })));
  const plans = await PaymentPlan.insertMany(planDocs);

  const itemIds = paymentTargets
    .map((target) => target.projectItemId)
    .filter((projectItemId): projectItemId is string => Boolean(projectItemId));
  if (itemIds.length) {
    await ProjectItem.updateMany(
      { _id: { $in: itemIds }, status: ProjectStatus.APPROVED },
      { $set: { status: ProjectStatus.PAYMENT_PENDING } },
    );
  }

  if (project.status === ProjectStatus.APPROVED) await enterPaymentPending(project);
  if (project.status === ProjectStatus.BLUEPRINT) {
    const activeItems = await getActiveProjectItems(projectId);
    const paymentReadyStatuses = new Set([
      ProjectStatus.PAYMENT_PENDING,
      ProjectStatus.FABRICATION,
      ProjectStatus.COMPLETED,
    ]);
    const allItemsPaymentReady = activeItems.length > 0
      && activeItems.every((item) => paymentReadyStatuses.has(item.status));

    if (allItemsPaymentReady) await enterPaymentPending(project);
  }

  const firstPlan = plans[0];
  const refreshed = firstPlan && await handleInitialFabricationPaymentVerified(project._id, firstPlan);
  if (refreshed) {
    project.status = refreshed.status;
    project.estimatedCompletionDate = refreshed.estimatedCompletionDate;
  }

  await AuditLog.create({
    action: AuditAction.PAYMENT_PLAN_CREATED,
    actorId,
    targetType: 'payment_plan',
    targetId: plans[0]?._id || project._id,
    details: {
      projectId,
      paymentType: input.paymentType,
      totalAmount: itemBuilds.reduce((sum, entry) => sum + entry.built.totalAmount, 0),
      surchargePercent: itemBuilds[0]?.built.surchargePercent || 0,
      itemCount: itemBuilds.length,
    },
    ipAddress: ip,
    userAgent: ua,
  });

  await createAndSendNotification(
    actorId,
    NotificationCategory.PAYMENT,
    'Payment Plan Created',
    firstPlan?.stages.every((stage) => stage.status === PaymentStageStatus.VERIFIED)
      ? `Your payment plan for "${project.title}" is settled. There is no project payment due.`
      : `Your ${input.paymentType === 'full' ? 'full payment' : 'installment'} plan for "${project.title}" is ready. You can now continue to payments.`,
    buildProjectItemLink(project._id.toString(), 'payments', paymentTargets[0]?.projectItemId),
  );
  // Realtime: the new stages show on the cashier/admin Payment Stages chart without a refresh.
  emitPaymentStagesUpdated('payment_plan_selected', project._id);

  return { paymentPlan: plans[0], paymentPlans: plans, project };
}

// ── Assign Fabrication Staff ──

export async function assignFabricationStaff(
  projectId: string,
  input: AssignFabricationInput,
  actorId: string,
  ip?: string,
  ua?: string,
) {
  const project = await withSalesDayLocks((locks) => assignFabricationStaffLocked(projectId, input, actorId, locks, ip, ua));
  // Realtime: anyone taken off the team may take a waiting paid project right away (after the locks).
  await triggerFabricationAutoAssign('team_saved');
  return project;
}

async function assignFabricationStaffLocked(
  projectId: string,
  input: AssignFabricationInput,
  actorId: string,
  locks: SalesDayLocks,
  ip?: string,
  ua?: string,
) {
  const project = await Project.findById(projectId);
  if (!project) throw AppError.notFound('Project not found');

  const leadId = String(input.fabricationLeadId);
  const assistantIds = [...new Set(input.fabricationAssistantIds.map(String))];
  if (assistantIds.includes(leadId)) throw AppError.badRequest('The lead cannot also be an assistant');

  // No double assign (2026-11-28). A repeated or unchanged save assigns nothing twice: no second
  // audit or notice, and a system pick stays marked as automatic.
  const current = fabricationTeamOf(project);
  if (current.leadId === leadId && sameMembers(current.assistantIds, assistantIds)) return project;
  // A form opened before the system (or someone else) set the team never replaces it unseen.
  if (teamDiffersFromExpected(current, input)) throw await fabricationTeamChangedConflict(projectId);

  await assertFabricationTeamAssignable(project);

  // Verify lead is fabrication staff
  const lead = await User.findOne({
    _id: leadId,
    roles: Role.FABRICATION_STAFF,
    isActive: true,
  });
  if (!lead) throw AppError.badRequest('Invalid fabrication lead');

  // Verify assistants
  if (assistantIds.length > 0) {
    const assistants = await User.find({
      _id: { $in: assistantIds },
      roles: Role.FABRICATION_STAFF,
      isActive: true,
    });
    if (assistants.length !== assistantIds.length) {
      throw AppError.badRequest('One or more assistant IDs are invalid');
    }
  }

  // One project in the workshop at a time for each lead and assistant; only the people joining need
  // a free slot. A project not started yet is a reservation (QA 2026-11-30, "isusunod siya pag bayad
  // na"): its lead may still be busy elsewhere; the project waits for him and starts once it is paid
  // and he is free (`reconcileFabricationStart`, below). Assistants joining must be free either way.
  const started = WORKSHOP_STATUSES.includes(project.status);
  const joining = [leadId, ...assistantIds].filter((id) => !current.members.has(id));
  await lockFabricators(locks, started ? joining : [leadId, ...joining], actorId);
  await assertFabricatorsFree(projectId, started ? joining : joining.filter((id) => id !== leadId));

  // Saved only if nobody changed the team since it was read (the system's auto-assign included).
  // A person chose this team, so it is no longer the system's pick. The status read must still
  // hold too: a reservation that started meanwhile for its old lead no longer takes a busy lead.
  const saved = await Project.findOneAndUpdate(
    { _id: project._id, status: project.status, fabricationLeadId: current.leadId ?? null, ...assistantsFilter(project.fabricationAssistantIds) },
    { $set: { fabricationLeadId: leadId, fabricationAssistantIds: assistantIds, fabricationAutoAssignedAt: null } },
    { returnDocument: 'after' },
  );
  if (!saved) throw await fabricationTeamChangedConflict(projectId);
  return finishFabricationTeamAssignment(saved, {
    actorId,
    leadId,
    assistantIds,
    previousLeadId: current.leadId,
    previousAssistantIds: current.assistantIds,
    locks,
    ip,
    ua,
  });
}

/** "First Last" of a user, or the fallback when there is no such account. */
async function userDisplayName(userId: string | undefined, fallback: string) {
  if (!userId) return fallback;
  const user = await User.findOne({ _id: userId }, 'firstName lastName');
  return `${user?.firstName ?? ''} ${user?.lastName ?? ''}`.trim() || fallback;
}

/** The team as stored: lead, assistants and everyone on it. */
function fabricationTeamOf(project: { fabricationLeadId?: unknown; fabricationAssistantIds?: unknown[] }) {
  const leadId = project.fabricationLeadId ? String(project.fabricationLeadId) : null;
  const assistantIds = (project.fabricationAssistantIds || []).map(String);
  return { leadId, assistantIds, members: new Set([leadId, ...assistantIds].filter((id): id is string => Boolean(id))) };
}

/** Same people, in any order. */
function sameMembers(a: string[], b: string[]) {
  const left = new Set(a.map(String));
  const right = new Set(b.map(String));
  return left.size === right.size && [...left].every((id) => right.has(id));
}

/** The form's team (`expected*`, sent by the web) is not the stored one any more. */
function teamDiffersFromExpected(
  current: ReturnType<typeof fabricationTeamOf>,
  input: { expectedLeadId?: string | null; expectedAssistantIds?: string[] },
) {
  const leadChanged = input.expectedLeadId !== undefined && (input.expectedLeadId ?? null) !== current.leadId;
  const assistantsChanged = input.expectedAssistantIds !== undefined
    && !sameMembers(input.expectedAssistantIds, current.assistantIds);
  return leadChanged || assistantsChanged;
}

/** Matches the assistants exactly as they were read (an empty list also matches a missing field). */
function assistantsFilter(assistantIds: unknown[] | undefined) {
  return assistantIds?.length
    ? { fabricationAssistantIds: assistantIds }
    : { $or: [{ fabricationAssistantIds: { $size: 0 } }, { fabricationAssistantIds: { $exists: false } }] };
}

/** 409 when the team changed under a save. The web reloads the latest team in realtime. */
async function fabricationTeamChangedConflict(projectId: string) {
  const latest = await Project.findById(projectId);
  const latestLeadId = latest?.fabricationLeadId ? String(latest.fabricationLeadId) : null;
  const lead = latestLeadId ? await User.findOne({ _id: latestLeadId }) : null;
  const leadName = `${lead?.firstName ?? ''} ${lead?.lastName ?? ''}`.trim() || 'another fabricator';
  const what = !latestLeadId
    ? 'This project\'s fabrication team was just changed.'
    : latest?.fabricationAutoAssignedAt
      ? `This project was just assigned automatically to ${leadName}.`
      : `This project's fabrication team was just changed (lead: ${leadName}).`;
  return AppError.conflict(`${what} The latest team is now shown; save again if you still want to change it.`);
}

/** Status and quotation checks shared by the engineer's assignment and the system's. */
async function assertFabricationTeamAssignable(project: { _id: Types.ObjectId; status: ProjectStatus }) {
  if (![ProjectStatus.BLUEPRINT, ProjectStatus.APPROVED, ProjectStatus.PAYMENT_PENDING, ProjectStatus.FABRICATION, ProjectStatus.COMPLETED].includes(project.status)) {
    throw AppError.badRequest('Fabrication team can only be assigned after the blueprint has been approved');
  }

  const latestBlueprint = await Blueprint.findOne({ projectId: project._id }).sort({ version: -1 }).select('status');
  if (!latestBlueprint) {
    throw AppError.badRequest('Fabrication team cannot be assigned until a blueprint exists');
  }

  if (latestBlueprint.status !== 'approved') {
    throw AppError.badRequest('Fabrication team can only be assigned after the quotation is sent to the customer');
  }
}

type AutoAssignFromProject = { _id: string; projectNumber?: string; title?: string; stage?: string | null; progressPercent?: number | null };

/**
 * Why the system picked this lead: free now, every item of their project reached Quality Check, or
 * (nobody free) their workshop project is the furthest along in the lifecycle (2026-12-04, lifecycle
 * only): the project is reserved for them and starts when every item of that project reaches Quality Check.
 */
export type FabricationAutoAssignReason =
  | { kind: 'free' }
  | { kind: 'nearest_completion'; fromProject: AutoAssignFromProject }
  | { kind: 'furthest_along'; fromProject: AutoAssignFromProject };

function autoAssignReasonText(reason: FabricationAutoAssignReason) {
  if (reason.kind === 'free') return 'they were free';
  const from = reason.fromProject;
  const name = from.projectNumber || from.title || 'their current project';
  if (reason.kind === 'furthest_along') {
    return `nobody was free and ${name} is the furthest along${from.progressPercent != null ? ` (${from.progressPercent}% complete)` : ''}`;
  }
  return `${name} reached Quality Check`;
}

type ProjectDocument = HydratedDocument<IProject>;

/** After a team is saved: payment phase, fabrication start, work items, audit and notices. */
async function finishFabricationTeamAssignment(
  project: ProjectDocument,
  options: {
    /** Left out when the system assigned the lead; the audit entry then shows as System. */
    actorId?: string;
    leadId: string;
    assistantIds: string[];
    /** The team before this save (a person's Save Team); none for a waiting project. */
    previousLeadId?: string | null;
    previousAssistantIds?: string[];
    automatic?: FabricationAutoAssignReason & { leadName: string };
    /** A system reservation moved from this busy lead to a free one (2026-12-02); not a second assignment. */
    movedFromLeadId?: string;
    /** The fabricator locks this save holds; the start below reuses them. */
    locks?: SalesDayLocks;
    ip?: string;
    ua?: string;
  },
) {
  if ([ProjectStatus.BLUEPRINT, ProjectStatus.APPROVED].includes(project.status)) await enterPaymentPending(project);

  // Starts now only when paid and the lead is free; otherwise the team is a reservation.
  const start = await reconcileFabricationStart(project._id, { locks: options.locks });
  if (start.project) {
    project.status = start.project.status;
    project.estimatedCompletionDate = start.project.estimatedCompletionDate;
    // Assistants still busy elsewhere came off the team at the start.
    if (start.droppedAssistants?.length) project.fabricationAssistantIds = start.project.fabricationAssistantIds;
  }
  const fabricationUpdatesUnlocked = project.status === ProjectStatus.FABRICATION;
  const waitingForText = start.waitingFor
    ? `This project starts automatically when ${start.waitingFor.projectNumber || start.waitingFor.title || 'the lead\'s current project'} reaches Quality Check (every item).`
    : null;

  try {
    await seedFabricationItems(project._id.toString());
  } catch (err) {
    logger.error(`Failed to seed fabrication items for project ${project._id}`, err);
  }

  const automatic = options.automatic;
  await AuditLog.create({
    action: AuditAction.FABRICATION_ASSIGNED,
    ...(options.actorId ? { actorId: options.actorId } : {}),
    targetType: 'project',
    targetId: project._id,
    details: {
      fabricationLeadId: options.leadId,
      assistantIds: options.assistantIds,
      fabricationUpdatesUnlocked,
      ...(start.waitingFor ? { waitingForProjectNumber: start.waitingFor.projectNumber } : {}),
      ...(automatic ? {
        automatic: true,
        ...(options.movedFromLeadId ? { change: 'auto_reservation_moved', movedFromLeadId: options.movedFromLeadId } : {}),
        reason: automatic.kind,
        ...(automatic.kind !== 'free' ? {
          fromProjectId: automatic.fromProject._id,
          fromProjectNumber: automatic.fromProject.projectNumber,
          fromStage: automatic.fromProject.stage,
          fromProgressPercent: automatic.fromProject.progressPercent ?? null,
        } : {}),
      } : {}),
    },
    ipAddress: options.ip,
    userAgent: options.ua,
  });

  const link = `/projects/${project._id}`;
  const projectLabel = `${project.projectNumber ? `${project.projectNumber} ` : ''}"${project.title}"`;
  const updatesText = fabricationUpdatesUnlocked
    ? 'Fabrication updates are now available.'
    : waitingForText ?? 'Fabrication updates will unlock after the required customer downpayment or full payment is verified.';

  // Notify fabrication staff. A lead who stays on the team is not "assigned" again.
  const previousLeadId = options.previousLeadId ?? null;
  const previousAssistantIds = options.previousAssistantIds ?? [];
  const leadChanged = previousLeadId !== options.leadId;
  if (leadChanged) {
    await createAndSendNotification(
      options.leadId,
      NotificationCategory.FABRICATION,
      automatic ? (options.movedFromLeadId ? 'Reserved Project Moved to You' : 'Auto-assigned as Lead') : 'Fabrication Assignment',
      automatic
        ? automatic.kind !== 'free'
          ? `You were assigned automatically as lead for ${projectLabel}, because ${autoAssignReasonText(automatic)}. Finish that project as usual, then start this one. Add your assistants in the project. ${updatesText}`
          : `You were assigned automatically as lead for ${projectLabel}. Add your assistants in the project. ${updatesText}`
        : `You have been assigned as lead for project "${project.title}". ${updatesText}`,
      link,
    );
  }

  // A person's Save Team (2026-11-28): new assistants and everyone taken off the team hear it too
  // (Assigned), and a lead who stays is told about the assistants instead. Never the actor.
  if (!automatic) {
    const addedAssistantIds = options.assistantIds.filter((id) => !previousAssistantIds.includes(id));
    const team = new Set([options.leadId, ...options.assistantIds]);
    const removedIds = [previousLeadId, ...previousAssistantIds]
      .filter((id): id is string => Boolean(id) && !team.has(id as string));
    if (addedAssistantIds.length || removedIds.length || !leadChanged) {
      const actorName = await userDisplayName(options.actorId, 'The engineer');
      const leadName = await userDisplayName(options.leadId, 'the lead fabricator');
      const notifyOptions = { excludeUserId: options.actorId };
      await notifyUsers(
        addedAssistantIds,
        NotificationCategory.FABRICATION,
        'Fabrication Assignment',
        `${actorName} added you as an assistant for project "${project.title}" (lead: ${leadName}). ${updatesText}`,
        link,
        notifyOptions,
      );
      await notifyUsers(
        removedIds,
        NotificationCategory.FABRICATION,
        'Fabrication Assignment Changed',
        `${actorName} removed you from the fabrication team of project "${project.title}".`,
        link,
        notifyOptions,
      );
      if (!leadChanged) {
        const count = options.assistantIds.length;
        await notifyUsers(
          [options.leadId],
          NotificationCategory.FABRICATION,
          'Fabrication Team Updated',
          `${actorName} updated the assistants of "${project.title}" (${count} assistant${count === 1 ? '' : 's'}).`,
          link,
          notifyOptions,
        );
      }
    }
  }

  if (automatic) {
    await notifyUsers(
      project.engineerIds || [],
      NotificationCategory.FABRICATION,
      'Fabrication Team Assigned Automatically',
      `${automatic.leadName} was assigned automatically as lead for ${projectLabel} (${autoAssignReasonText(automatic)}). You can change the team in the project.`,
      link,
    );
  }

  await createAndSendNotification(
    project.customerId.toString(),
    NotificationCategory.FABRICATION,
    fabricationUpdatesUnlocked ? 'Fabrication Started' : 'Fabrication Team Assigned',
    fabricationUpdatesUnlocked
      ? `The fabrication team has been assigned for "${project.title}". Fabrication can now begin.`
      : start.waitingFor
        ? `The fabrication team has been assigned for "${project.title}". Work starts as soon as your fabricator finishes their current project.`
        : `The fabrication team has been assigned for "${project.title}". Work updates will begin after your required downpayment or full payment is verified.`,
    link,
  );

  // Realtime: every open team card, project page and fabricator picker reloads (no browser refresh).
  emitFabricationTeamChanged(project);
  return project;
}

/**
 * The system's own assignment for a paid project waiting for a team: the lead only (the lead adds
 * assistants). Returns null when the project no longer waits or the fabricator is no longer free,
 * so a person's assignment made a moment earlier always wins.
 */
export async function autoAssignFabricationLead(projectId: string, leadId: string, reason: FabricationAutoAssignReason) {
  return withSalesDayLocks(async (locks) => {
    // SlotLock needs a user id; the fabricator being assigned holds their own lock.
    await lockFabricators(locks, [leadId], leadId);

    const waiting = await Project.findOne({ _id: projectId, status: ProjectStatus.PAYMENT_PENDING, fabricationLeadId: null })
      .select('_id status');
    if (!waiting) return null;
    await assertFabricationTeamAssignable(waiting);

    const lead = await User.findOne({
      _id: leadId,
      roles: Role.FABRICATION_STAFF,
      isActive: true,
      availabilityStatus: { $nin: [StaffAvailabilityStatus.ON_LEAVE, StaffAvailabilityStatus.UNAVAILABLE] },
    }).select('firstName lastName');
    if (!lead) return null;
    // Furthest along (nobody free): the lead may still be busy; the project is then reserved for
    // them and starts once every item of their project reaches Quality Check (startReservedProject keeps it waiting).
    if (reason.kind !== 'furthest_along') {
      try {
        await assertFabricatorsFree(projectId, [leadId]);
      } catch {
        return null;
      }
    }
    // A paid reservation waiting for this fabricator is their next project ("isusunod siya").
    if ((await paidReservations([leadId])).length) return null;

    const project = await Project.findOneAndUpdate(
      { _id: projectId, status: ProjectStatus.PAYMENT_PENDING, fabricationLeadId: null },
      { $set: { fabricationLeadId: leadId, fabricationAssistantIds: [], fabricationAutoAssignedAt: new Date() } },
      { returnDocument: 'after' },
    );
    if (!project) return null;
    const leadName = `${lead.firstName ?? ''} ${lead.lastName ?? ''}`.trim() || 'A fabricator';
    return finishFabricationTeamAssignment(project, { leadId, assistantIds: [], automatic: { ...reason, leadName }, locks });
  });
}

/**
 * A project the SYSTEM reserved for a busy lead (furthest along) goes to someone who became free
 * first, so it starts sooner (2026-12-02). A team chosen by a person is never moved (QA 2026-11-30).
 * Returns null when nothing changed: the project started, was changed by hand, or the old lead or
 * the new one is no longer in that state.
 */
export async function moveAutoReservation(projectId: string, fromLeadId: string, toLeadId: string, reason: FabricationAutoAssignReason) {
  if (fromLeadId === toLeadId) return null;
  return withSalesDayLocks(async (locks) => {
    await lockFabricators(locks, [fromLeadId, toLeadId], toLeadId);

    const reserved = await Project.findOne({
      _id: projectId,
      status: ProjectStatus.PAYMENT_PENDING,
      fabricationLeadId: fromLeadId,
      fabricationAutoAssignedAt: { $ne: null },
    }).select('_id status fabricationAssistantIds');
    if (!reserved) return null;
    // The old lead is free now: the project starts for them (startReadyReservations).
    if (!(await findWorkshopConflicts(projectId, [fromLeadId])).length) return null;

    const lead = await User.findOne({
      _id: toLeadId,
      roles: Role.FABRICATION_STAFF,
      isActive: true,
      availabilityStatus: { $nin: [StaffAvailabilityStatus.ON_LEAVE, StaffAvailabilityStatus.UNAVAILABLE] },
    }).select('firstName lastName');
    if (!lead) return null;
    try {
      await assertFabricatorsFree(projectId, [toLeadId]);
    } catch {
      return null;
    }
    if ((await paidReservations([toLeadId])).length) return null;

    const previousAssistantIds = (reserved.fabricationAssistantIds || []).map(String);
    const project = await Project.findOneAndUpdate(
      {
        _id: projectId,
        status: ProjectStatus.PAYMENT_PENDING,
        fabricationLeadId: fromLeadId,
        fabricationAutoAssignedAt: { $ne: null },
        ...assistantsFilter(reserved.fabricationAssistantIds),
      },
      { $set: { fabricationLeadId: toLeadId, fabricationAssistantIds: [], fabricationAutoAssignedAt: new Date() } },
      { returnDocument: 'after' },
    );
    if (!project) return null;

    const leadName = `${lead.firstName ?? ''} ${lead.lastName ?? ''}`.trim() || 'A fabricator';
    const saved = await finishFabricationTeamAssignment(project, {
      leadId: toLeadId,
      assistantIds: [],
      previousLeadId: fromLeadId,
      previousAssistantIds,
      automatic: { ...reason, leadName },
      movedFromLeadId: fromLeadId,
      locks,
    });
    // The automatic path tells the new lead, the engineers and the customer; the people taken off hear it here.
    await notifyUsers(
      [fromLeadId, ...previousAssistantIds.filter((id) => id !== toLeadId)],
      NotificationCategory.FABRICATION,
      'Fabrication Assignment Changed',
      `${project.projectNumber ? `${project.projectNumber} ` : ''}"${project.title}" was moved automatically to ${leadName}, who became free first, so it can start sooner. It is no longer your next project.`,
      `/projects/${project._id}`,
    );
    return saved;
  });
}

/**
 * The lead fabricator picks the assistants of their own project (checking adds, unchecking
 * removes). Someone joining must not be on another project still in the workshop.
 */
export async function updateFabricationAssistants(
  projectId: string,
  input: UpdateFabricationAssistantsInput,
  actorId: string,
  ip?: string,
  ua?: string,
) {
  const project = await withSalesDayLocks((locks) => updateFabricationAssistantsLocked(projectId, input, actorId, locks, ip, ua));
  // Realtime: an assistant taken off may take a waiting paid project right away (after the locks).
  await triggerFabricationAutoAssign('assistants_saved');
  return project;
}

async function updateFabricationAssistantsLocked(
  projectId: string,
  input: UpdateFabricationAssistantsInput,
  actorId: string,
  locks: SalesDayLocks,
  ip?: string,
  ua?: string,
) {
  {
    const project = await Project.findById(projectId);
    if (!project) throw AppError.notFound('Project not found');
    if (!project.fabricationLeadId || String(project.fabricationLeadId) !== actorId) {
      throw AppError.forbidden('Only the lead fabricator of this project can choose the assistants');
    }
    if (![ProjectStatus.PAYMENT_PENDING, ProjectStatus.FABRICATION].includes(project.status)) {
      throw AppError.badRequest('Assistants can be changed while the project is waiting for payment or in fabrication');
    }

    const assistantIds = [...new Set(input.fabricationAssistantIds.map(String))];
    if (assistantIds.includes(actorId)) throw AppError.badRequest('The lead cannot also be an assistant');
    if (assistantIds.length) {
      const valid = await User.find({ _id: { $in: assistantIds }, roles: Role.FABRICATION_STAFF, isActive: true }).select('_id');
      if (valid.length !== assistantIds.length) throw AppError.badRequest('One or more assistant IDs are invalid');
    }

    const previous = (project.fabricationAssistantIds || []).map(String);
    const added = assistantIds.filter((id) => !previous.includes(id));
    const removed = previous.filter((id) => !assistantIds.includes(id));
    if (!added.length && !removed.length) return project;
    // The list the lead edited is not the stored one any more (e.g. the engineer changed the team).
    if (input.expectedAssistantIds !== undefined && !sameMembers(input.expectedAssistantIds, previous)) {
      throw await fabricationTeamChangedConflict(projectId);
    }

    await lockFabricators(locks, added, actorId);
    await assertFabricatorsFree(projectId, added);

    // Saved only if the lead and the assistants are still the ones read above (no lost update).
    const saved = await Project.findOneAndUpdate(
      { _id: project._id, fabricationLeadId: project.fabricationLeadId, ...assistantsFilter(project.fabricationAssistantIds) },
      { $set: { fabricationAssistantIds: assistantIds } },
      { returnDocument: 'after' },
    );
    if (!saved) throw await fabricationTeamChangedConflict(projectId);
    project.fabricationAssistantIds = saved.fabricationAssistantIds;

    await AuditLog.create({
      action: AuditAction.FABRICATION_ASSIGNED,
      actorId,
      targetType: 'project',
      targetId: project._id,
      details: { change: 'assistants', fabricationLeadId: actorId, assistantIds, added, removed },
      ipAddress: ip,
      userAgent: ua,
    });

    const lead = await User.findOne({ _id: actorId }).select('firstName lastName');
    const leadName = `${lead?.firstName ?? ''} ${lead?.lastName ?? ''}`.trim() || 'The lead fabricator';
    const link = `/projects/${project._id}`;
    for (const assistantId of added) {
      await createAndSendNotification(
        assistantId,
        NotificationCategory.FABRICATION,
        'Fabrication Assignment',
        `${leadName} added you as an assistant for project "${project.title}".`,
        link,
      );
    }
    for (const assistantId of removed) {
      await createAndSendNotification(
        assistantId,
        NotificationCategory.FABRICATION,
        'Fabrication Assignment Changed',
        `${leadName} removed you from the assistants of project "${project.title}".`,
        link,
      );
    }
    await notifyUsers(
      project.engineerIds || [],
      NotificationCategory.FABRICATION,
      'Fabrication Assistants Updated',
      `${leadName} updated the assistants of "${project.title}" (${assistantIds.length} assistant${assistantIds.length === 1 ? '' : 's'}).`,
      link,
      { excludeUserId: actorId },
    );

    emitFabricationTeamChanged(project);
    return project;
  }
}

// ── Fabrication staff workload (shown while the engineer picks a team or a delivery crew) ──

// Only projects in the workshop count as load; a reservation (payment pending) is listed apart.
const FABRICATION_WORKLOAD_STATUSES = WORKSHOP_STATUSES;

export type FabricationWorkloadStatus = 'available' | 'busy' | 'on_leave' | 'unavailable';
export type FabricationWorkloadRole = 'lead' | 'assistant' | 'delivery_crew';
/**
 * Workshop load from lead / assistant work only: free (no team project), finishing ("Eligible for
 * assignment": every item of every team project reached Quality Check, so they can take the next
 * project) or busy ("Assigned"). Lifecycle only (2026-12-04): the target date no longer counts.
 */
export type FabricationTeamStatus = 'free' | 'finishing' | 'busy';

/**
 * Every active fabrication staff member with the projects they are currently on, listed in the
 * order the next project should go to them: free first, then eligible ones furthest along in the
 * lifecycle, then busy ones furthest along, then away.
 */
export async function listFabricationStaffWorkload() {
  const staff = await User.find({ roles: Role.FABRICATION_STAFF, isActive: true })
    .select('firstName lastName availabilityStatus availabilityNote')
    .sort({ firstName: 1, lastName: 1 })
    .lean();
  const staffIds = staff.map((member) => member._id);
  const projects = staffIds.length
    ? await Project.find({
      status: { $in: FABRICATION_WORKLOAD_STATUSES },
      $or: [
        { fabricationLeadId: { $in: staffIds } },
        { fabricationAssistantIds: { $in: staffIds } },
        { deliveryCrewIds: { $in: staffIds } },
      ],
    })
      .select('projectNumber title status fabricationLeadId fabricationAssistantIds deliveryCrewIds deliverySchedule estimatedCompletionDate deliveryType')
      .sort({ createdAt: 1 })
      .lean()
    : [];
  // Teams chosen before the start (QA 2026-11-30): not load, but each paid one is its lead's next project.
  const reservations = staffIds.length
    ? await Project.find({
      status: ProjectStatus.PAYMENT_PENDING,
      $or: [{ fabricationLeadId: { $in: staffIds } }, { fabricationAssistantIds: { $in: staffIds } }],
    })
      .select('projectNumber title fabricationLeadId fabricationAssistantIds')
      .sort({ createdAt: 1 })
      .lean()
    : [];
  const paidReservationIds = await paidProjectIds(reservations.map((project) => project._id));

  // Stage of each active project's slowest part, and whether all of it reached Quality Check.
  const progressByProject = await fabricationTrackProgress(projects);

  const members = staff.map((member) => {
    const memberId = member._id.toString();
    const includesMember = (ids?: unknown[]) => (ids || []).some((id) => String(id) === memberId);
    const activeProjects = projects.flatMap((project) => {
      const roles: FabricationWorkloadRole[] = [];
      if (project.fabricationLeadId && String(project.fabricationLeadId) === memberId) roles.push('lead');
      if (includesMember(project.fabricationAssistantIds)) roles.push('assistant');
      if (includesMember(project.deliveryCrewIds)) roles.push('delivery_crew');
      if (!roles.length) return [];
      // Before fabrication starts (payment pending) nothing is done yet.
      const { nearCompletion, ...progress } = progressByProject.get(String(project._id))
        ?? { nearCompletion: false, ...fabricationProgress(undefined, project.deliveryType), averagePercent: 0, tracks: [] };
      return [{
        _id: project._id.toString(),
        projectNumber: project.projectNumber,
        title: project.title,
        status: project.status,
        deliveryType: project.deliveryType ?? null,
        roles,
        ...progress,
        nearCompletion,
        estimatedCompletionDate: project.estimatedCompletionDate ?? null,
      }];
    });
    // Lead / assistant projects first (in the order they were created), delivery crew duty after.
    const isTeam = (project: typeof activeProjects[number]) => project.roles.some((role) => role !== 'delivery_crew');
    activeProjects.sort((a, b) => Number(isTeam(b)) - Number(isTeam(a)));
    // When this person is free of workshop work: every item of their lead / assistant projects at QC+.
    const teamProjects = activeProjects.filter(isTeam);
    const teamStatus: FabricationTeamStatus = !teamProjects.length
      ? 'free'
      : teamProjects.every((project) => project.nearCompletion) ? 'finishing' : 'busy';
    // One project at a time (2026-12-04): the one still in the workshop, else the newest one.
    const currentProject = teamProjects.find((project) => !project.nearCompletion) ?? teamProjects[teamProjects.length - 1];
    const finishDates = teamProjects.map((project) => project.estimatedCompletionDate);
    const freeAt = teamProjects.length && finishDates.every(Boolean)
      ? new Date(Math.max(...finishDates.map((date) => new Date(date!).getTime())))
      : null;
    const lowestProgress = teamProjects.length ? Math.min(...teamProjects.map((project) => project.progressPercent)) : 100;
    // Same rule as sales staff: available by default, only an admin's On Leave / Unavailable overrides.
    const workloadStatus: FabricationWorkloadStatus = member.availabilityStatus === StaffAvailabilityStatus.ON_LEAVE
      ? 'on_leave'
      : member.availabilityStatus === StaffAvailabilityStatus.UNAVAILABLE
        ? 'unavailable'
        : activeProjects.length > 0 ? 'busy' : 'available';

    const reservedProjects = reservations.flatMap((project) => {
      const role = project.fabricationLeadId && String(project.fabricationLeadId) === memberId
        ? 'lead' as const
        : includesMember(project.fabricationAssistantIds) ? 'assistant' as const : null;
      return role ? [{
        _id: project._id.toString(),
        projectNumber: project.projectNumber,
        title: project.title,
        role,
        paid: paidReservationIds.has(project._id.toString()),
      }] : [];
    });

    // Upcoming delivery days, so the crew picker can show who is already out on a date.
    const today = manilaToday();
    const deliveryDates = projects
      .filter((project) => includesMember(project.deliveryCrewIds) && project.deliverySchedule?.date
        && project.deliverySchedule.date >= today)
      .map((project) => ({
        projectId: project._id.toString(),
        projectNumber: project.projectNumber,
        date: project.deliverySchedule!.date,
      }));

    return {
      _id: memberId,
      firstName: member.firstName,
      lastName: member.lastName,
      availabilityNote: member.availabilityNote,
      workloadStatus,
      activeProjectCount: activeProjects.length,
      activeProjects,
      deliveryDates,
      freeAt,
      lowestProgressPercent: lowestProgress,
      hasTeamProject: teamProjects.length > 0,
      teamStatus,
      /** The one project they are on now, and how far it is (all its items; 100 when every item is Done). */
      currentProjectId: currentProject?._id ?? null,
      progressPercent: currentProject ? currentProject.averagePercent : null,
      reservedProjects,
      /** A paid project reserved for them as lead waits: it is their next project, not the queue's. */
      hasPaidReservation: reservedProjects.some((project) => project.paid && project.role === 'lead'),
    };
  });

  // Free → eligible (every item at Quality Check) → busy → away (lifecycle only, 2026-12-04).
  // Eligible and busy groups: their current project furthest along first; ties keep the name order.
  const group = (member: typeof members[number]) => {
    if (member.workloadStatus === 'on_leave' || member.workloadStatus === 'unavailable') return 3;
    return member.teamStatus === 'free' ? 0 : member.teamStatus === 'finishing' ? 1 : 2;
  };
  return members
    .map((member, index) => ({ member, index }))
    .sort((a, b) => {
      const byGroup = group(a.member) - group(b.member);
      if (byGroup) return byGroup;
      if (group(a.member) === 1 || group(a.member) === 2) {
        return ((b.member.progressPercent ?? 0) - (a.member.progressPercent ?? 0)) || a.index - b.index;
      }
      return a.index - b.index;
    })
    .map(({ member }) => member);
}

// ── Assign Delivery / Installation Crew ──

/**
 * The fabrication staff who go with the delivery or on-site installation. Separate from the
 * workshop team; it never changes the project status or blocks a fabrication stage.
 */
export async function assignDeliveryCrew(
  projectId: string,
  input: AssignDeliveryCrewInput,
  actorId: string,
  actorRoles: Role[],
  ip?: string,
  ua?: string,
) {
  return withSalesDayLocks((locks) => assignDeliveryCrewLocked(projectId, input, actorId, actorRoles, locks, ip, ua));
}

async function assignDeliveryCrewLocked(
  projectId: string,
  input: AssignDeliveryCrewInput,
  actorId: string,
  actorRoles: Role[],
  locks: SalesDayLocks,
  ip?: string,
  ua?: string,
) {
  const project = await Project.findById(projectId);
  if (!project) throw AppError.notFound('Project not found');

  const isAssignedEngineer = (project.engineerIds || []).some((id) => id.toString() === actorId);
  if (!actorRoles.includes(Role.ADMIN) && !isAssignedEngineer) {
    throw AppError.forbidden('Only the assigned engineer can assign the delivery / installation crew');
  }
  if (!project.fabricationLeadId) {
    throw AppError.badRequest('Assign the fabrication team first, then the delivery / installation crew');
  }
  if (!FABRICATION_WORKLOAD_STATUSES.includes(project.status)) {
    throw AppError.badRequest('The delivery / installation crew can only be assigned before the project is completed');
  }

  // Delivery is done by a third-party courier, so only on-site installation needs RMV's own crew.
  const needsCrew = project.deliveryType === DeliveryType.ON_SITE_INSTALLATION;
  const crewIds = needsCrew ? [...new Set(input.deliveryCrewIds)] : [];
  if (needsCrew && crewIds.length === 0) {
    throw AppError.badRequest('Select at least one installation crew member');
  }
  const crew = crewIds.length === 0 ? [] : await User.find({
    _id: { $in: crewIds },
    roles: Role.FABRICATION_STAFF,
    isActive: true,
  }).select('_id');
  if (crew.length !== crewIds.length) {
    throw AppError.badRequest('One or more crew member IDs are invalid');
  }

  // A delivery takes the crew's whole day. Re-saving an unchanged date skips the date rules.
  const previousDate = project.deliverySchedule?.date;
  const dateChanged = previousDate !== input.deliveryDate;
  if (dateChanged) {
    if (!(await isDeliveryDateUnlocked(project))) {
      const { label } = deliveryDateUnlockStage(project.deliveryType);
      throw AppError.badRequest(`The delivery / installation date opens once fabrication reaches ${label}.`);
    }
    await assertDeliveryDateAllowed(input.deliveryDate);
  }
  for (const staffId of [...new Set(crewIds.map((id) => id.toLowerCase()))].sort()) {
    await acquireStaffLock(
      locks,
      { staffId, date: input.deliveryDate, slot: 'delivery-day' },
      actorId,
      'Another crew assignment for this person on this date is being saved right now. Please try again in a moment.',
    );
  }
  await assertDeliveryCrewFree(projectId, crewIds, input.deliveryDate);

  const previousCrewIds = (project.deliveryCrewIds || []).map((id) => id.toString());
  project.deliveryCrewIds = crewIds as unknown as Types.ObjectId[];
  project.deliverySchedule = {
    date: input.deliveryDate,
    scheduledBy: actorId as unknown as Types.ObjectId,
    scheduledAt: dateChanged ? new Date() : project.deliverySchedule?.scheduledAt ?? new Date(),
    distanceKm: null,
    travelDurationMinutes: null,
  };
  // A new date needs the customer's confirmation again.
  if (dateChanged && previousDate) {
    (project as any).installationConfirmedAt = null;
    await ProjectItem.updateMany({ projectId: project._id }, { $set: { installationConfirmedAt: null } });
  }
  await project.save();

  await AuditLog.create({
    action: AuditAction.DELIVERY_CREW_ASSIGNED,
    actorId,
    targetType: 'project',
    targetId: project._id,
    details: { deliveryCrewIds: crewIds, previousCrewIds, deliveryDate: input.deliveryDate, previousDeliveryDate: previousDate ?? null },
    ipAddress: ip,
    userAgent: ua,
  });

  const link = `/projects/${project._id}`;
  if (dateChanged) {
    // On-site: the customer confirms this schedule before Installation. Delivery: they confirm
    // once the order is received (before Done).
    await createAndSendNotification(
      project.customerId.toString(),
      NotificationCategory.FABRICATION,
      needsCrew ? 'Installation Scheduled' : 'Delivery Scheduled',
      needsCrew
        ? `Installation for "${project.title}" is scheduled on ${readableDay(input.deliveryDate)}. Please open the project and confirm the schedule.`
        : `Delivery for "${project.title}" is scheduled on ${readableDay(input.deliveryDate)}. Please confirm in the project once you receive your order.`,
      `${link}/fabrication`,
    );
  }

  // Tell the people newly put on the crew and the fabrication lead; never the one who did it.
  const addedCrewIds = crewIds.filter((id) => !previousCrewIds.includes(id) && id !== actorId);
  for (const crewId of addedCrewIds) {
    await createAndSendNotification(
      crewId,
      NotificationCategory.FABRICATION,
      'Installation Assignment',
      `You were assigned to the installation crew for project "${project.title}" on ${readableDay(input.deliveryDate)}.`,
      link,
    );
  }
  // Taken off the crew (2026-11-28): they hear it too (Assigned).
  await notifyUsers(
    previousCrewIds.filter((id) => !crewIds.includes(id)),
    NotificationCategory.FABRICATION,
    'Installation Assignment Changed',
    `You were removed from the installation crew for project "${project.title}".`,
    link,
    { excludeUserId: actorId },
  );
  const leadId = project.fabricationLeadId.toString();
  if (leadId !== actorId && !addedCrewIds.includes(leadId)) {
    await createAndSendNotification(
      leadId,
      NotificationCategory.FABRICATION,
      needsCrew ? 'Installation Crew Assigned' : 'Delivery Date Set',
      needsCrew
        ? `The installation crew for project "${project.title}" was assigned for ${readableDay(input.deliveryDate)}.`
        : `Delivery for project "${project.title}" is set on ${readableDay(input.deliveryDate)}.`,
      link,
    );
  }

  return project;
}

// ── Transition Project Status ──

export async function transitionProject(
  projectId: string,
  input: TransitionProjectInput,
  actorId: string,
  ip?: string,
  ua?: string,
) {
  const project = await Project.findById(projectId);
  if (!project) throw AppError.notFound('Project not found');

  if (project.status === ProjectStatus.DRAFT && input.status !== ProjectStatus.CANCELLED) {
    throw AppError.badRequest('Complete the pending ocular project details before submitting it');
  }

  if (
    input.status === ProjectStatus.SUBMITTED
    && project.contractStatus !== ContractStatus.UPLOADED
  ) {
    throw AppError.badRequest('Upload the signed contract before submitting this project');
  }

  projectStateMachine.assertTransition(project.status, input.status);

  const oldStatus = project.status;
  project.status = input.status;

  if (input.status === ProjectStatus.CANCELLED && input.cancelReason) {
    project.cancelReason = input.cancelReason;
  }
  if (input.status === ProjectStatus.FABRICATION) await applyTargetFinishDate(project);

  await project.save();
  // A project that stops before the design fee is paid is not charged for it.
  if (input.status === ProjectStatus.CANCELLED) {
    await markDesignFeeNotCharged(project._id);
    // A cancelled project's stages leave the Payment Stages chart and Amounts Receivable at once.
    emitPaymentStagesUpdated('project_cancelled', project._id);
  }
  // Entering or leaving the fabrication phase changes the team cards and every fabricator's load.
  if ([oldStatus, input.status].some((status) => ACTIVE_FABRICATION_STATUSES.includes(status))) {
    emitFabricationTeamChanged(project);
  }

  const actionMap: Partial<Record<ProjectStatus, AuditAction>> = {
    [ProjectStatus.CANCELLED]: AuditAction.PROJECT_CANCELLED,
    [ProjectStatus.COMPLETED]: AuditAction.PROJECT_COMPLETED,
  };
  const action = actionMap[input.status] || AuditAction.PROJECT_UPDATED;

  await AuditLog.create({
    action,
    actorId,
    targetType: 'project',
    targetId: project._id,
    details: { from: oldStatus, to: input.status, cancelReason: input.cancelReason },
    ipAddress: ip,
    userAgent: ua,
  });

  // Notify customer on key transitions
  const notifyStatuses = [ProjectStatus.BLUEPRINT, ProjectStatus.APPROVED, ProjectStatus.FABRICATION, ProjectStatus.COMPLETED, ProjectStatus.CANCELLED];
  if (notifyStatuses.includes(input.status)) {
    const statusMessages: Record<string, string> = {
      [ProjectStatus.BLUEPRINT]: 'is now in the blueprint phase.',
      [ProjectStatus.APPROVED]: 'blueprint has been approved and is ready for payment.',
      [ProjectStatus.FABRICATION]: 'is now in fabrication.',
      [ProjectStatus.COMPLETED]: 'has been completed!',
      [ProjectStatus.CANCELLED]: `has been cancelled.${input.cancelReason ? ` Reason: ${input.cancelReason}` : ''}`,
    };

    await createAndSendNotification(
      project.customerId,
      NotificationCategory.SYSTEM,
      'Project Update',
      `Your project "${project.title}" ${statusMessages[input.status]}`,
      `/projects/${project._id}`,
    );
  }

  // Realtime: a project leaving the workshop (e.g. Cancelled) frees its team for a waiting project.
  if (ACTIVE_FABRICATION_STATUSES.includes(oldStatus) && !ACTIVE_FABRICATION_STATUSES.includes(input.status)) {
    await triggerFabricationAutoAssign('project_left_workshop');
  }

  return project;
}

// ── Get Project by ID ──

/**
 * Every recorded step of one project, its consultation and ocular appointments, their visit
 * reports, and its blueprints (who did what, and when). Staff only.
 */
export async function getProjectHistory(projectId: string, actorId: string, actorRoles: Role[]) {
  const project = await Project.findById(projectId)
    .select('appointmentId ocularAppointmentId visitReportId fabricationLeadId fabricationAssistantIds deliveryCrewIds')
    .lean();
  if (!project) throw AppError.notFound('Project not found');
  assertFabricatorProjectAccess(project, actorId, actorRoles);

  const appointmentIds = [project.appointmentId, project.ocularAppointmentId].filter(Boolean);
  const relatedReports = usesFabricationProjectScope(actorRoles)
    ? (project.visitReportId ? [{ _id: project.visitReportId }] : [])
    : (appointmentIds.length ? [{ appointmentId: { $in: appointmentIds } }] : []);
  const [reports, blueprints] = await Promise.all([
    VisitReport.find({
      $or: [{ linkedProjectId: project._id }, ...relatedReports],
    }).select('_id').lean(),
    Blueprint.find({ projectId: project._id }).select('_id').lean(),
  ]);

  return getActivityHistory([
    { targetType: 'project', ids: [project._id] },
    { targetType: 'appointment', ids: appointmentIds },
    { targetType: 'visit_report', ids: reports.map((report) => report._id) },
    { targetType: 'blueprint', ids: blueprints.map((blueprint) => blueprint._id) },
  ]);
}

export async function getProjectById(
  projectId: string,
  actorId: string,
  actorRoles: Role[],
) {
  const project = await Project.findById(projectId)
    .populate('customerId', 'firstName lastName email phone')
    .populate('salesStaffId', 'firstName lastName')
    .populate('engineerIds', 'firstName lastName phone')
    .populate('designReviewedBy', 'firstName lastName')
    .populate('customerReview.submittedBy', 'firstName lastName')
    .populate('initialDesignBackfill.backfilledBy', 'firstName lastName')
    .populate('fabricationLeadId', 'firstName lastName')
    .populate('fabricationAssistantIds', 'firstName lastName')
    .populate('deliveryCrewIds', 'firstName lastName')
    .populate({ path: 'visitReportId', populate: REPORT_APPOINTMENT_STATUS });

  if (!project) throw AppError.notFound('Project not found');

  assertFabricatorProjectAccess(project, actorId, actorRoles);

  // Projects stuck in For Ocular after their visit and reports were finished move on now.
  if (project.status === ProjectStatus.DRAFT && project.ocularAppointmentId && project.contractStatus === ContractStatus.UPLOADED) {
    const moved = await autoSendOcularProjectForReview(project.ocularAppointmentId);
    if (moved) project.status = moved.status;
  }

  // Recover the explicit report link for projects created before automatic report linking.
  if (!project.visitReportId) {
    const fallbackReport = await VisitReport.findOne({
      linkedProjectId: project._id,
      status: { $in: [VisitReportStatus.SUBMITTED, VisitReportStatus.COMPLETED] },
    }).sort({ createdAt: -1 });

    if (fallbackReport) {
      // Persist the link so future queries don't need the fallback
      project.visitReportId = fallbackReport._id;
      await project.save();
      // Re-populate since we just set it as an ObjectId
      await project.populate({ path: 'visitReportId', populate: REPORT_APPOINTMENT_STATUS });
    }
  }

  // The ocular visit pin is the project site; nobody edits it on the project itself.
  let ocularVisitStatus: string | undefined;
  let ocularAppointmentNumber: string | undefined;
  if (project.ocularAppointmentId) {
    const ocular = await Appointment.findById(project.ocularAppointmentId).select('formattedAddress customerAddress status appointmentNumber').lean();
    ocularVisitStatus = ocular?.status;
    ocularAppointmentNumber = ocular?.appointmentNumber;
    const ocularAddress = ocular?.formattedAddress?.trim() || ocular?.customerAddress?.trim();
    if (ocularAddress && ocularAddress !== project.siteAddress) {
      project.siteAddress = ocularAddress;
      await project.save();
    }
  }

  // Customers can only see their own, with or without a signed contract (user decision 2026-11-26).
  if (
    actorRoles.includes(Role.CUSTOMER) &&
    !usesFabricationProjectScope(actorRoles) &&
    !actorRoles.some(r => [Role.ADMIN, Role.SALES_STAFF, Role.ENGINEER].includes(r))
  ) {
    if (project.customerId._id?.toString() !== actorId) {
      throw AppError.forbidden('Access denied');
    }
  }

  // Public appointment IDs (APT-…) of the source consultation and the ocular visit, for display.
  const consultation = project.appointmentId
    ? await Appointment.findById(project.appointmentId).select('appointmentNumber').lean()
    : null;

  const projectWithItems: any = await attachProjectItems(project);
  if (ocularVisitStatus) projectWithItems.ocularVisitStatus = ocularVisitStatus;
  if (consultation?.appointmentNumber) projectWithItems.appointmentNumber = consultation.appointmentNumber;
  if (ocularAppointmentNumber) projectWithItems.ocularAppointmentNumber = ocularAppointmentNumber;
  projectWithItems.paymentType = (await paymentTypesByProject([project._id])).get(String(project._id)) ?? null;
  if (ACTIVE_FABRICATION_STATUSES.includes(project.status as ProjectStatus)) {
    projectWithItems.deliveryDateUnlocked = await isDeliveryDateUnlocked(project);
    projectWithItems.deliveryDateUnlockStage = deliveryDateUnlockStage(project.deliveryType).label;
  }
  return maskProjectTotalCostForActor(projectWithItems, actorId, actorRoles);
}

// ── List Projects ──

export async function getProjectByVisitReportId(visitReportId: string, actorId: string, actorRoles: Role[]) {
  const scope = usesFabricationProjectScope(actorRoles) ? assignedFabricationProjectsFilter(actorId) : {};
  // Direct match: project was created from this visit report
  const project = await Project.findOne({ visitReportId, ...scope }).select('_id title serviceType status contractStatus').lean();
  if (project) return project;
  // Indirect match: ocular visit report linked to the consultation's project
  const report = await VisitReport.findById(visitReportId).select('linkedProjectId').lean();
  if (report?.linkedProjectId) {
    return Project.findOne({ _id: report.linkedProjectId, ...scope }).select('_id title serviceType status contractStatus').lean();
  }

  return null;
}

export async function listProjects(
  query: {
    status?: string;
    customerId?: string;
    salesStaffId?: string;
    engineerId?: string;
    search?: string;
    /** One of PROJECT_LISTING_STAGES; filtered before paging so every match can be listed. */
    stage?: string;
    /** Initial-design review outcome, independent of the project's lifecycle stage. */
    designReviewStatus?: 'declined';
    /** "relevant": only projects the Payments page lists, each with its paymentDue summary. */
    payment?: string;
    page?: string;
    limit?: string;
    sortBy?: string;
    sortOrder?: string;
  },
  actorId: string,
  actorRoles: Role[],
) {
  const page = parseInt(query.page || '1');
  const limit = Math.min(parseInt(query.limit || '20'), 100);
  const filter: Record<string, unknown> = {};

  // Role-based filtering
  if (usesFabricationProjectScope(actorRoles)) {
    Object.assign(filter, assignedFabricationProjectsFilter(actorId));
  } else if (actorRoles.includes(Role.CUSTOMER) && !actorRoles.some(r => [Role.ADMIN, Role.SALES_STAFF, Role.ENGINEER].includes(r))) {
    Object.assign(filter, customerVisibleProjectsFilter(actorId));
  } else if (actorRoles.includes(Role.SALES_STAFF) && !actorRoles.some(r => [Role.ADMIN].includes(r))) {
    filter.salesStaffId = actorId;
  } else if (actorRoles.includes(Role.ENGINEER) && !actorRoles.some(r => [Role.ADMIN, Role.SALES_STAFF].includes(r))) {
    Object.assign(filter, engineerVisibleProjectsFilter(actorId));
  }

  if (query.status === 'active') {
    filter.status = { $in: activeProjectStatusesForRoles(actorRoles) };
  } else if (query.status) {
    filter.status = query.status;
  }
  if (query.designReviewStatus === 'declined') filter.designReviewStatus = 'declined';
  if (query.customerId && !filter.customerId) filter.customerId = query.customerId;
  if (query.salesStaffId && !filter.salesStaffId) filter.salesStaffId = query.salesStaffId;
  if (query.engineerId && !filter.engineerIds) filter.engineerIds = query.engineerId;
  if (query.search?.trim()) {
    const searchOr = await buildProjectSearchConditions(query.search);
    appendSearchCondition(filter, searchOr);
  }

  // Stage and payment filters depend on item statuses and payment records, so the matching
  // ids are resolved first and the page is taken from them (no match is cut off by the limit).
  const stage = isProjectListingStage(query.stage) ? query.stage : null;
  const isPaymentView = query.payment === 'relevant';
  let paymentDueByProject: Map<string, ProjectPaymentDue> | null = null;
  if (stage || isPaymentView) {
    const candidates = await Project.find(filter).select('_id status designFee').lean();
    const stages = await resolveProjectStages(candidates);
    if (isPaymentView) paymentDueByProject = await getProjectPaymentDue(candidates);

    const matchingIds = candidates
      .filter((project) => {
        const projectId = String(project._id);
        const projectStage = stages.get(projectId) ?? 'review';
        if (stage && !matchesListingStage(projectStage, stage)) return false;
        if (isPaymentView) {
          return PAYMENT_VIEW_STAGES.has(projectStage)
            || Boolean(paymentDueByProject?.get(projectId)?.needsPayment);
        }
        return true;
      })
      .map((project) => project._id);
    appendAndCondition(filter, { _id: { $in: matchingIds } });
  }

  const sortField = query.sortBy || 'createdAt';
  const sortOrder = query.sortOrder === 'asc' ? 1 : -1;

  const [projects, total] = await Promise.all([
    Project.find(filter)
      .populate('customerId', 'firstName lastName email')
      .populate('salesStaffId', 'firstName lastName')
      .populate('engineerIds', 'firstName lastName phone')
      .populate('appointmentId', 'date slotCode')
      .sort({ [sortField]: sortOrder })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    Project.countDocuments(filter),
  ]);

  const items = (await enrichProjectsForList(projects))
    .map((item) => maskProjectTotalCostForActor(item, actorId, actorRoles))
    .map((item) => (paymentDueByProject
      ? { ...item, paymentDue: paymentDueByProject.get(String(item._id)) ?? NO_PAYMENT_DUE }
      : item));

  return {
    items,
    total,
    hasMore: page * limit < total,
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
  };
}

export async function repairMissingProjectNumbers() {
  const projects = await Project.find({
    $or: [
      { projectNumber: { $exists: false } },
      { projectNumber: null },
      { projectNumber: '' },
    ],
  })
    .select('_id')
    .sort({ createdAt: 1 });

  const repaired: Array<{ projectId: string; projectNumber: string }> = [];

  for (const project of projects) {
    const projectNumber = await generateProjectNumber();
    await Project.updateOne(
      { _id: project._id },
      { $set: { projectNumber } },
      { runValidators: false },
    );
    repaired.push({ projectId: project._id.toString(), projectNumber });
  }

  return { repairedCount: repaired.length, repaired };
}

/**
 * Batch-enrich projects for the list view in a single pass.
 * Replaces the previous N+1 pattern (ensureProjectItems per project + enrichWithBlueprintStatus)
 * with 2-4 bulk queries regardless of project count.
 */
export type ProjectPaymentType = 'full' | 'installment';

/**
 * The payment plan the customer chose, per project: 'full' when every plan is pay-in-full (same
 * rule as the contract), else 'installment'. Projects without a plan are left out. The web shows
 * "For Full Payment" / "For Down Payment" / "For Payment" from it (QA 2026-12-03).
 */
export async function paymentTypesByProject(projectIds: Array<Types.ObjectId | string>) {
  const types = new Map<string, ProjectPaymentType>();
  if (!projectIds.length) return types;
  const plans = await PaymentPlan.find({ projectId: { $in: projectIds } }).select('projectId isPayInFull').lean().exec();
  for (const plan of plans) {
    const key = String(plan.projectId);
    types.set(key, plan.isPayInFull && types.get(key) !== 'installment' ? 'full' : 'installment');
  }
  return types;
}

async function enrichProjectsForList(projects: any[]) {
  if (!projects.length) return projects;
  const projectIds = projects.map((p) => p._id);
  const ocularAppointmentIds = [...new Set(projects.map((p) => p.ocularAppointmentId).filter(Boolean))];

  // 1. Batch-fetch latest blueprint status + existing project items in parallel
  const [latestBlueprints, existingItems, ocularAppointments, paymentTypes] = await Promise.all([
    Blueprint.aggregate([
      { $match: { projectId: { $in: projectIds } } },
      { $sort: { version: -1 } },
      { $group: { _id: '$projectId', status: { $first: '$status' } } },
    ]),
    ProjectItem.find({ projectId: { $in: projectIds } })
      .sort({ createdAt: 1 })
      .lean(),
    ocularAppointmentIds.length
      ? Appointment.find({ _id: { $in: ocularAppointmentIds } }).select('_id status').lean()
      : [],
    paymentTypesByProject(projectIds),
  ]);

  const bpMap = new Map(latestBlueprints.map((b) => [String(b._id), b.status]));
  const ocularStatusMap = new Map(ocularAppointments.map((appointment) => [String(appointment._id), appointment.status]));

  // Group existing items by projectId
  const itemMap = new Map<string, any[]>();
  for (const item of existingItems) {
    const key = String(item.projectId);
    const list = itemMap.get(key);
    if (list) list.push(item);
    else itemMap.set(key, [item]);
  }

  // 2. Batch-create missing project items using bulkWrite (only when needed)
  const bulkOps: any[] = [];
  for (const project of projects) {
    const pid = String(project._id);
    const existing = itemMap.get(pid) || [];
    const existingTypes = new Set(existing.map((i: any) => i.serviceType));
    const serviceTypes = (project.serviceTypes?.length ? project.serviceTypes : [project.serviceType])
      .filter((st: string | undefined): st is string => Boolean(st?.trim()));

    for (const serviceType of serviceTypes) {
      if (existingTypes.has(serviceType)) continue;
      bulkOps.push({
        updateOne: {
          filter: { projectId: project._id, serviceType, deletedAt: null },
          update: {
            $setOnInsert: {
              ...buildFallbackProjectItem(project, serviceType),
              deletedAt: null,
            },
          },
          upsert: true,
        },
      });
    }
  }

  if (bulkOps.length > 0) {
    await ProjectItem.bulkWrite(bulkOps, { ordered: false });

    // Re-fetch items for projects that had missing items
    const modifiedIds = [...new Set(bulkOps.map((op) => op.updateOne.filter.projectId))];
    const newItems = await ProjectItem.find({ projectId: { $in: modifiedIds } })
      .sort({ createdAt: 1 })
      .lean();

    // Rebuild item map entries for modified projects
    for (const id of modifiedIds) {
      itemMap.set(String(id), []);
    }
    for (const item of newItems) {
      const key = String(item.projectId);
      itemMap.get(key)!.push(item);
    }
  }

  // 3. Assemble final results
  return projects.map((p) => {
    const obj = { ...p };
    if (obj.ocularAppointmentId) obj.ocularVisitStatus = ocularStatusMap.get(String(obj.ocularAppointmentId));
    obj.latestBlueprintStatus = bpMap.get(String(obj._id)) || null;
    obj.paymentType = paymentTypes.get(String(obj._id)) ?? null;
    obj.items = itemMap.get(String(obj._id)) || [];
    return obj;
  });
}

// ── Add media keys (reference photos) ──

export async function addMediaKeys(
  projectId: string,
  keys: string[],
  actorId: string,
) {
  const project = await Project.findById(projectId);
  if (!project) throw AppError.notFound('Project not found');

  project.mediaKeys.push(...keys);
  await project.save();

  return project;
}

// ── Remove media key ──

export async function removeMediaKey(
  projectId: string,
  key: string,
  actorId: string,
) {
  const project = await Project.findById(projectId);
  if (!project) throw AppError.notFound('Project not found');

  project.mediaKeys = project.mediaKeys.filter(k => k !== key);
  await project.save();

  return project;
}

// ── Upload manually signed contract ──

export async function uploadSignedContract(
  projectId: string,
  input: UploadSignedContractInput,
  actorId: string,
  actorRoles: Role[],
  ip?: string,
  ua?: string,
) {
  const project = await Project.findById(projectId);
  if (!project) throw AppError.notFound('Project not found');

  const isAdmin = actorRoles.includes(Role.ADMIN);
  const isAssignedSales = project.salesStaffId.toString() === actorId;
  if (!isAdmin && !isAssignedSales) {
    throw AppError.forbidden('Only admins or the assigned sales staff can upload the signed contract');
  }

  const engineeringStarted = project.engineerIds.length > 0 || ![ProjectStatus.DRAFT, ProjectStatus.SUBMITTED].includes(project.status);
  if (engineeringStarted) {
    throw AppError.badRequest('Signed contract can only be uploaded or replaced before engineering starts');
  }

  assertSignedContractKey(input.contractFileKey);

  const exists = await verifyFileExists(input.contractFileKey);
  if (!exists) {
    throw AppError.badRequest('Uploaded contract file could not be verified. Please upload the file again.');
  }

  const wasMissing = project.contractStatus !== ContractStatus.UPLOADED;
  const oldStatus = project.status;

  project.contractStatus = ContractStatus.UPLOADED;
  project.contractFileKey = input.contractFileKey;
  project.contractFileName = input.contractFileName || getObjectFileName(input.contractFileKey);
  project.contractContentType = input.contractContentType || inferContractContentType(input.contractFileKey);
  project.contractFileSize = input.contractFileSize;
  project.contractUploadedAt = new Date();
  project.contractUploadedBy = actorId as unknown as Types.ObjectId;

  // A DRAFT project stays "For Ocular": the contract comes first, then the ocular visit is
  // scheduled, and only "Done Ocular" sends the project for review.
  await project.save();

  await AuditLog.create({
    action: AuditAction.PROJECT_UPDATED,
    actorId,
    targetType: 'project',
    targetId: project._id,
    details: {
      action: wasMissing ? 'signed_contract_uploaded' : 'signed_contract_replaced',
      contractFileKey: input.contractFileKey,
      fromStatus: oldStatus,
      toStatus: project.status,
    },
    ipAddress: ip,
    userAgent: ua,
  });

  if (project.status === ProjectStatus.DRAFT) {
    // Confirm receipt; the ocular visit is scheduled next.
    await createAndSendNotification(
      project.customerId,
      NotificationCategory.PROJECT,
      wasMissing ? 'Signed Contract Received' : 'Signed Contract Updated',
      wasMissing
        ? `Your signed contract for "${project.title}" is on file. Your sales staff will schedule the ocular visit next.`
        : `The signed contract for "${project.title}" has been replaced.`,
      `/projects/${project._id}`,
    );
  } else if (wasMissing) {
    await notifyProjectSubmittedAfterContract(project);
  } else {
    await createAndSendNotification(
      project.customerId,
      NotificationCategory.PROJECT,
      'Signed Contract Updated',
      `The signed contract for "${project.title}" has been replaced.`,
      `/projects/${project._id}/contract`,
    );
  }

  return attachProjectItems(project);
}

// ── Generate Contract PDF ──

export async function generateContract(
  projectId: string,
  actorId: string,
  ip?: string,
  ua?: string,
) {
  generatedContractFlowDisabled();

  const project = await Project.findById(projectId)
    .populate('customerId', 'firstName lastName email phone address signatureKey')
    .populate('engineerIds', 'firstName lastName phone signatureKey');

  if (!project) throw AppError.notFound('Project not found');

  // Must be in APPROVED or later
  const allowedStatuses = [
    ProjectStatus.APPROVED,
    ProjectStatus.PAYMENT_PENDING,
    ProjectStatus.FABRICATION,
    ProjectStatus.COMPLETED,
  ];
  if (!allowedStatuses.includes(project.status)) {
    throw AppError.badRequest('Contract can only be generated after blueprint acceptance');
  }

  const projectItems = await getActiveProjectItems(projectId);
  const plans = await PaymentPlan.find({ projectId });
  const relevantPlans = projectItems.length
    ? plans.filter((plan) => projectItems.some((item) => item._id.toString() === plan.projectItemId?.toString()))
    : plans.filter((plan) => !plan.projectItemId);
  if (!relevantPlans.length) {
    throw AppError.badRequest('No payment plan found for this project');
  }

  const customer = project.customerId as any;
  const itemBuilds = await Promise.all(relevantPlans.map(async (plan) => {
    const item = projectItems.find((projectItem) => projectItem._id.toString() === plan.projectItemId?.toString());
    const blueprint = await Blueprint.findOne(itemScopedQuery(projectId, plan.projectItemId?.toString())).sort({ version: -1 });
    return blueprint?.quotation
      ? {
        item,
        built: {
          blueprint,
          baseTotal: plan.baseAmount ?? plan.totalAmount,
          totalAmount: plan.totalAmount,
          isPayInFull: plan.isPayInFull,
          surchargePercent: 0,
          stages: plan.stages,
        },
      }
      : null;
  }));
  const validItemBuilds = itemBuilds.filter(Boolean) as Array<{ item?: any; built: BuiltPaymentStages }>;
  if (!validItemBuilds.length) {
    throw AppError.badRequest('No quotation found for this project');
  }
  const paymentType = relevantPlans.every((plan) => plan.isPayInFull) ? 'full' : 'installment';
  const contractData = buildAggregateContractData(project, validItemBuilds, paymentType);

  const { originalKey, copyKey } = await generateAndUploadContract(contractData);

  // Store the original key on the project
  project.contractKey = originalKey;
  project.contractGeneratedAt = new Date();
  project.originalContractDownloadedAt = undefined as any; // reset one-time download on regeneration
  await project.save();

  await AuditLog.create({
    action: AuditAction.PROJECT_UPDATED,
    actorId,
    targetType: 'project',
    targetId: project._id,
    details: { action: 'contract_generated', originalKey, copyKey },
    ipAddress: ip,
    userAgent: ua,
  });

  // Notify customer
  await createAndSendNotification(
    customer._id,
    NotificationCategory.SYSTEM,
    'Contract Ready',
    `The contract for your project "${project.title}" has been generated and is ready for download.`,
    `/projects/${project._id}`,
  );

  logger.info(`Contract generated for project ${projectId}: ${originalKey}`);

  return { originalKey, copyKey, project };
}

// ── Sign Contract (Customer) ──

export async function signContract(
  projectId: string,
  input: SignContractInput,
  actorId: string,
  ip?: string,
  ua?: string,
) {
  generatedContractFlowDisabled();

  const project = await Project.findById(projectId)
    .populate('customerId', 'firstName lastName email phone address signatureKey')
    .populate('engineerIds', 'firstName lastName phone signatureKey');

  if (!project) throw AppError.notFound('Project not found');

  // Only the customer can sign
  if (String(project.customerId._id ?? project.customerId) !== actorId) {
    throw AppError.forbidden('Only the project customer can sign the contract');
  }

  // Must have a contract generated already
  if (!project.contractKey) {
    throw AppError.badRequest('No contract has been generated for this project yet');
  }

  // Must not already be signed
  if (project.contractSignedAt) {
    throw AppError.badRequest('Contract has already been signed');
  }

  // Save signature key on the user record
  await User.findByIdAndUpdate(actorId, { signatureKey: input.signatureKey });

  // Save signature key + signed timestamp on the project
  project.contractSignatureKey = input.signatureKey;
  project.contractSignedAt = new Date();
  await project.save();

  // Re-generate contract PDF with the signature embedded
  try {
    const projectItems = await getActiveProjectItems(projectId);
    const plans = await PaymentPlan.find({ projectId });
    const relevantPlans = projectItems.length
      ? plans.filter((plan) => projectItems.some((item) => item._id.toString() === plan.projectItemId?.toString()))
      : plans.filter((plan) => !plan.projectItemId);

    if (relevantPlans.length) {
      const itemBuilds = await Promise.all(relevantPlans.map(async (plan) => {
        const item = projectItems.find((projectItem) => projectItem._id.toString() === plan.projectItemId?.toString());
        const blueprint = await Blueprint.findOne(itemScopedQuery(projectId, plan.projectItemId?.toString())).sort({ version: -1 });
        return blueprint?.quotation
          ? {
            item,
            built: {
              blueprint,
              baseTotal: plan.baseAmount ?? plan.totalAmount,
              totalAmount: plan.totalAmount,
              isPayInFull: plan.isPayInFull,
              surchargePercent: 0,
              stages: plan.stages,
            },
          }
          : null;
      }));
      const validItemBuilds = itemBuilds.filter(Boolean) as Array<{ item?: any; built: BuiltPaymentStages }>;
      const paymentType = relevantPlans.every((plan) => plan.isPayInFull) ? 'full' : 'installment';

      if (validItemBuilds.length) {
        const contractData: ContractData = {
          ...buildAggregateContractData(project, validItemBuilds, paymentType),
          customerSignatureKey: input.signatureKey,
          contractSignedAt: project.contractSignedAt,
        };

        const { originalKey } = await generateAndUploadContract(contractData);
        project.contractKey = originalKey;
        project.contractGeneratedAt = new Date();
        project.originalContractDownloadedAt = undefined as any; // reset one-time download
        await project.save();

        logger.info(`Contract re-generated with signature for project ${projectId}: ${originalKey}`);
      }
    }
  } catch (err) {
    logger.error('Failed to re-generate contract with signature', err);
  }

  await AuditLog.create({
    action: AuditAction.PROJECT_UPDATED,
    actorId,
    targetType: 'project',
    targetId: project._id,
    details: { action: 'contract_signed', signatureKey: input.signatureKey },
    ipAddress: ip,
    userAgent: ua,
  });

  // Notify engineer(s) and admin
  const engineerIds = (project.engineerIds as any[]).map((e: any) => e._id ?? e);
  for (const engId of engineerIds) {
    await createAndSendNotification(
      engId,
      NotificationCategory.SYSTEM,
      'Contract Signed',
      `Customer signed the contract for project "${project.title}". Payments can now proceed.`,
      `/projects/${project._id}`,
    );
  }

  await notifyRole(
    Role.ADMIN,
    NotificationCategory.SYSTEM,
    'Contract Signed',
    `Contract for project "${project.title}" has been signed by the customer.`,
    `/projects/${project._id}`,
  );

  return project;
}

export async function signEngineerContract(
  projectId: string,
  input: SignEngineerContractInput,
  actorId: string,
  actorRoles: Role[],
  ip?: string,
  ua?: string,
) {
  generatedContractFlowDisabled();

  const project = await Project.findById(projectId).populate('engineerIds', 'firstName lastName email signatureKey');
  if (!project) throw AppError.notFound('Project not found');

  const isAdmin = actorRoles.includes(Role.ADMIN);
  const isAssignedEngineer = project.engineerIds.some((eng) => String((eng as any)._id ?? eng) === actorId);

  if (!isAdmin && !isAssignedEngineer) {
    throw AppError.forbidden('Only assigned engineers or admins can sign this contract');
  }

  await User.findByIdAndUpdate(actorId, { signatureKey: input.signatureKey });

  project.engineerContractSignatureKey = input.signatureKey;
  project.engineerContractSignedAt = new Date();
  project.engineerContractSignedBy = actorId as unknown as Types.ObjectId;
  await project.save();

  await AuditLog.create({
    action: AuditAction.PROJECT_UPDATED,
    actorId,
    targetType: 'project',
    targetId: project._id,
    details: { action: 'engineer_contract_signed', signatureKey: input.signatureKey },
    ipAddress: ip,
    userAgent: ua,
  });

  await createAndSendNotification(
    project.customerId,
    NotificationCategory.SYSTEM,
    'Engineer Contract Signed',
    `Engineering has signed the contract for project "${project.title}". Design and costing can now be sent for your review.`,
    `/projects/${project._id}`,
  );

  return project;
}

// ── Get Contract Download URL ──

export async function getContractDownloadUrl(
  projectId: string,
  copy: 'original' | 'copy',
  actorId: string,
  actorRoles: Role[],
) {
  const project = await Project.findById(projectId);
  if (!project) throw AppError.notFound('Project not found');
  assertFabricatorProjectAccess(project, actorId, actorRoles);

  const isInternal = actorRoles.some((role) => [
    Role.ADMIN,
    Role.SALES_STAFF,
    Role.APPOINTMENT_AGENT,
    Role.ENGINEER,
    Role.CASHIER,
    Role.FABRICATION_STAFF,
  ].includes(role));
  const isCustomerOwner = actorRoles.includes(Role.CUSTOMER) && project.customerId.toString() === actorId;
  if (!isInternal && !isCustomerOwner) {
    throw AppError.forbidden('Access denied');
  }

  if (project.contractStatus !== ContractStatus.UPLOADED || !project.contractFileKey) {
    throw AppError.badRequest('No signed contract has been uploaded for this project');
  }

  const url = await generateDownloadUrl(project.contractFileKey);
  return { url, key: project.contractFileKey, originalDownloaded: false };
}

// ── Customer: Submit/Skip Internal Project Review ──

export async function submitProjectReview(
  projectId: string,
  input: SubmitProjectReviewInput,
  actorId: string,
  actorRoles: Role[],
  ip?: string,
  ua?: string,
) {
  const project = await Project.findById(projectId);
  if (!project) throw AppError.notFound('Project not found');

  const isAdmin = actorRoles.includes(Role.ADMIN);
  const isCustomerOwner = project.customerId.toString() === actorId;
  if (!isAdmin && !isCustomerOwner) {
    throw AppError.forbidden('Only the project customer can submit a review');
  }

  if (project.status !== ProjectStatus.COMPLETED) {
    throw AppError.badRequest('Reviews are only available after project completion');
  }

  if (project.customerReview?.submittedAt) {
    throw AppError.conflict('A review has already been submitted for this project');
  }

  project.customerReview = {
    rating: input.rating,
    comment: input.comment,
    submittedAt: new Date(),
    submittedBy: actorId as unknown as Types.ObjectId,
    skippedAt: undefined,
    skippedReason: undefined,
  };
  await project.save();

  await AuditLog.create({
    action: AuditAction.PROJECT_UPDATED,
    actorId,
    targetType: 'project',
    targetId: project._id,
    details: {
      action: 'customer_review_submitted',
      rating: input.rating,
      hasComment: !!input.comment,
    },
    ipAddress: ip,
    userAgent: ua,
  });

  await createAndSendNotification(
    project.salesStaffId,
    NotificationCategory.PROJECT,
    'Customer Review Submitted',
    `A ${input.rating}-star review was submitted for project "${project.title}".`,
    `/projects/${project._id}`,
  );

  return project;
}

export async function skipProjectReview(
  projectId: string,
  input: SkipProjectReviewInput,
  actorId: string,
  actorRoles: Role[],
  ip?: string,
  ua?: string,
) {
  const project = await Project.findById(projectId);
  if (!project) throw AppError.notFound('Project not found');

  const isAdmin = actorRoles.includes(Role.ADMIN);
  const isCustomerOwner = project.customerId.toString() === actorId;
  if (!isAdmin && !isCustomerOwner) {
    throw AppError.forbidden('Only the project customer can skip review');
  }

  if (project.status !== ProjectStatus.COMPLETED) {
    throw AppError.badRequest('Review options are only available after project completion');
  }

  if (project.customerReview?.submittedAt) {
    throw AppError.conflict('A review has already been submitted for this project');
  }

  if (project.customerReview?.skippedAt) {
    return project;
  }

  project.customerReview = {
    ...project.customerReview,
    skippedAt: new Date(),
    skippedReason: input.reason,
  };
  await project.save();

  await AuditLog.create({
    action: AuditAction.PROJECT_UPDATED,
    actorId,
    targetType: 'project',
    targetId: project._id,
    details: {
      action: 'customer_review_skipped',
      reason: input.reason || null,
    },
    ipAddress: ip,
    userAgent: ua,
  });

  return project;
}

// ── Customer: Confirm Installation Schedule ──

export async function confirmInstallation(
  projectId: string,
  actorId: string,
  actorRoles: Role[],
  projectItemId?: string,
) {
  const project = await Project.findById(projectId)
    .populate('customerId', 'firstName lastName email')
    .populate('fabricationLeadId', '_id firstName lastName');
  if (!project) throw AppError.notFound('Project not found');

  if (project.status !== ProjectStatus.FABRICATION) {
    throw AppError.badRequest('Project is not currently in the fabrication phase');
  }

  const isAdmin = actorRoles.includes(Role.ADMIN);
  const isCustomer = actorRoles.includes(Role.CUSTOMER) && project.customerId._id?.toString() === actorId;

  if (!isAdmin && !isCustomer) {
    throw AppError.forbidden('Only the project customer or an admin can confirm installation');
  }
  // The customer confirms the installation day RMV set with the crew.
  if (project.deliveryType === DeliveryType.ON_SITE_INSTALLATION && !project.deliverySchedule?.date) {
    throw AppError.badRequest('Wait for RMV to set the installation date before confirming.');
  }

  const projectItems = await ProjectItem.find({ projectId: project._id }).sort({ createdAt: 1 });
  const hasMultipleItems = projectItems.length > 1;
  if (hasMultipleItems && !projectItemId) {
    throw AppError.badRequest('Select a project item before confirming installation');
  }

  const selectedItem = projectItemId
    ? projectItems.find((item) => item._id.toString() === projectItemId)
    : projectItems[0];

  if (projectItemId && !selectedItem) {
    throw AppError.notFound('Project item not found');
  }

  // A delivery is confirmed when the customer has received the order, so only once it has left
  // the shop as Ready for Delivery (the courier hands it over before the team marks it Done).
  const isDelivery = project.deliveryType === DeliveryType.SHOP_FABRICATED;
  const alreadyConfirmed = selectedItem
    ? Boolean((selectedItem as any).installationConfirmedAt)
    : Boolean((project as any).installationConfirmedAt);
  if (isDelivery && !alreadyConfirmed) {
    const latest = await FabricationUpdate.findOne({
      projectId: project._id,
      $or: projectItemId
        ? [{ projectItemId }]
        : [{ projectItemId: { $exists: false } }, ...(selectedItem ? [{ projectItemId: selectedItem._id }] : [])],
    }).sort({ createdAt: -1 }).select('status').lean();
    if (latest?.status !== FabricationStatus.READY_FOR_DELIVERY) {
      throw AppError.badRequest('You can confirm once your order is out for delivery.');
    }
  }

  if (selectedItem) {
    if ((selectedItem as any).installationConfirmedAt) {
      return attachProjectItems(project);
    }

    (selectedItem as any).installationConfirmedAt = new Date();
    await selectedItem.save();

    const allItemsConfirmed = projectItems.every((item) => (
      item._id.toString() === selectedItem._id.toString()
        ? true
        : Boolean((item as any).installationConfirmedAt)
    ));

    if (allItemsConfirmed) {
      (project as any).installationConfirmedAt = new Date();
      await project.save();
    }
  } else {
    if ((project as any).installationConfirmedAt) {
      return attachProjectItems(project);
    }

    (project as any).installationConfirmedAt = new Date();
    await project.save();
  }

  await AuditLog.create({
    action: AuditAction.PROJECT_UPDATED,
    actorId,
    targetType: selectedItem ? 'project_item' : 'project',
    targetId: selectedItem?._id || project._id,
    details: { installationConfirmed: true, projectId, projectItemId: selectedItem?._id || null },
  });

  // Notify fabrication lead and all admin
  const customerRef = project.customerId as any;
  const customerName = `${customerRef.firstName} ${customerRef.lastName}`;
  const confirmedTitle = selectedItem?.title || project.title;
  const isOnSite = project.deliveryType === DeliveryType.ON_SITE_INSTALLATION;
  const confirmationTitle = isDelivery ? 'Order Received' : 'Installation Confirmed';
  const confirmationSummary = isDelivery
    ? `Customer ${customerName} confirmed receiving the order "${confirmedTitle}".`
    : `Customer ${customerName} confirmed installation for "${confirmedTitle}".`;

  if (project.fabricationLeadId) {
    const leadId = (project.fabricationLeadId as any)._id ?? project.fabricationLeadId;
    await createAndSendNotification(
      leadId,
      NotificationCategory.PROJECT,
      confirmationTitle,
      isDelivery
        ? `Customer ${customerName} has confirmed receiving the order "${confirmedTitle}". You may now mark it as Done.`
        : isOnSite
          ? `Customer ${customerName} has confirmed the installation schedule for "${confirmedTitle}". You may now proceed to Installation.`
          : `Customer ${customerName} has confirmed the installation schedule for "${confirmedTitle}". You may now proceed to mark it as Done.`,
      buildProjectItemLink(project._id.toString(), 'fabrication', selectedItem?._id?.toString()),
    );
  }

  await notifyRole(
    Role.ADMIN,
    NotificationCategory.PROJECT,
    confirmationTitle,
    confirmationSummary,
    buildProjectItemLink(project._id.toString(), 'fabrication', selectedItem?._id?.toString()),
  );
  if (project.salesStaffId) {
    await createAndSendNotification(
      (project.salesStaffId as any)._id ?? project.salesStaffId,
      NotificationCategory.PROJECT,
      confirmationTitle,
      confirmationSummary,
      buildProjectItemLink(project._id.toString(), 'fabrication', selectedItem?._id?.toString()),
    );
  }

  return attachProjectItems(project);
}

import {
  VisitReport, Appointment, Project, ProjectItem, User, AuditLog, SlotLock,
} from '../../models/index.js';
import { logger } from '../../utils/logger.js';
import { VisitReportStatus, type IVisitReport } from '../../models/VisitReport.js';
import { assignedFabricationProjectsFilter } from '../projects/projects.list-policy.js';
import { AppError, ErrorCode } from '../../utils/appError.js';
import {
  AppointmentStatus, AppointmentType, AppointmentAttendanceStatus, ContractStatus, ProjectStatus, Role, AuditAction, NotificationCategory,
  MeasurementUnit, ServiceType,
} from '../../utils/constants.js';
import { visitReportStateMachine, appointmentStateMachine } from '../../utils/stateMachine.js';
import { createAndSendNotification, notifyBookingAgentAppointmentSuccessful, notifyRole } from '../notifications/socket.service.js';
import { sendOcularAddressNeededEmail, sendOcularFeeDueEmail, sendOcularVisitScheduledEmail } from '../notifications/email.service.js';
import type { CreateVisitReportInput, UpdateVisitReportInput, ReturnVisitReportInput, ReopenVisitReportInput } from './visit-reports.validation.js';
import { Types, type PipelineStage } from 'mongoose';
import { assertConsultationOcularSchedule, assertOcularWindowFree, resolveOcularVisitData } from '../appointments/appointments.service.js';
import { withSalesDayLocks, type SalesDayLocks } from '../appointments/sales-day-lock.js';
import { snapshotConsultationReport } from '../../services/consultation-snapshot.js';
import { assertOcularAfterConsultation } from '../appointments/ocular-schedule-rules.js';
import { assertAppointmentDayReached } from '../appointments/appointment-date-guards.js';
import { assertOcularLocationAccepted } from '../maps/maps.service.js';
import { synchronizeConsultationAttendanceByTime } from '../appointments/consultation-attendance-automation.js';

import type { ICustomerSiteDetails } from '../../models/Appointment.js';
import type { UserAddressInput } from '../../utils/userAddresses.js';
import { normalizeUserAddress, requirePinnedAddress } from '../../utils/userAddresses.js';
import { normalizeVisitReportStage, visitReportStageCondition, visitReportStatusCondition } from './visit-reports.list-policy.js';
import { syncAppointmentSalesNotes } from '../../services/sales-notes.service.js';
import { cleanSalesNotes } from '../../utils/salesNotes.js';
import { generateProjectNumber } from '../../utils/projectNumber.js';
import { designItemKey, projectItemFilterForReport } from '../../services/project-item-identity.js';
import type { ISelectedDesignTemplate } from '../../models/Appointment.js';

function isNonEmptyString(value?: string | null) {
  return Boolean(value?.trim());
}

interface SelectedDesignSnapshot {
  selectedDesignTemplateId?: string;
  selectedDesignTemplateName?: string;
  selectedDesignTemplateImageUrl?: string;
}

function selectedDesignSnapshot(
  ...sources: Array<SelectedDesignSnapshot | null | undefined>
): SelectedDesignSnapshot {
  const firstValue = (field: keyof SelectedDesignSnapshot) => sources
    .map((source) => source?.[field])
    .find((value): value is string => isNonEmptyString(value));

  return {
    selectedDesignTemplateId: firstValue('selectedDesignTemplateId'),
    selectedDesignTemplateName: firstValue('selectedDesignTemplateName'),
    selectedDesignTemplateImageUrl: firstValue('selectedDesignTemplateImageUrl'),
  };
}

function syncSelectedDesign(target: SelectedDesignSnapshot, source: SelectedDesignSnapshot) {
  let changed = false;

  if (source.selectedDesignTemplateId && target.selectedDesignTemplateId !== source.selectedDesignTemplateId) {
    target.selectedDesignTemplateId = source.selectedDesignTemplateId;
    changed = true;
  }
  if (source.selectedDesignTemplateName && target.selectedDesignTemplateName !== source.selectedDesignTemplateName) {
    target.selectedDesignTemplateName = source.selectedDesignTemplateName;
    changed = true;
  }
  if (
    source.selectedDesignTemplateImageUrl
    && target.selectedDesignTemplateImageUrl !== source.selectedDesignTemplateImageUrl
  ) {
    target.selectedDesignTemplateImageUrl = source.selectedDesignTemplateImageUrl;
    changed = true;
  }

  return changed;
}

function hasSpecificationData(specifications?: {
  measurements?: Record<string, string | number | boolean>;
  siteConditions?: Record<string, string | number | boolean>;
  materialsDesign?: Record<string, string | number | boolean>;
  additional?: Record<string, string | number | boolean>;
}, section?: 'measurements' | 'siteConditions' | 'materialsDesign' | 'additional') {
  if (!specifications) return false;
  if (section) {
    const target = specifications[section];
    return Boolean(target && Object.values(target).some((value) => {
      if (typeof value === 'string') return value.trim().length > 0;
      if (typeof value === 'number') return Number.isFinite(value);
      return value === true;
    }));
  }
  return ['measurements', 'siteConditions', 'materialsDesign', 'additional']
    .some((key) => {
      const target = specifications[key as keyof typeof specifications];
      return Boolean(target && Object.values(target).some((value) => {
        if (typeof value === 'string') return value.trim().length > 0;
        if (typeof value === 'number') return Number.isFinite(value);
        return value === true;
      }));
    });
}

function readableServiceTitle(serviceType?: string, custom?: string) {
  if (serviceType === ServiceType.CUSTOM && custom?.trim()) return custom.trim();
  return (serviceType || ServiceType.CUSTOM)
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function getAddressStructured(address: UserAddressInput) {
  return {
    street: address.street || '',
    barangay: address.barangay || '',
    city: address.city || '',
    province: address.province || '',
    zip: address.zip || '',
  };
}

async function applyRecommendedOcularAddress(appointment: any, addressInput: UserAddressInput) {
  requirePinnedAddress(addressInput);
  const address = normalizeUserAddress(addressInput, addressInput.label || 'Ocular site');
  const ocularVisitData = await resolveOcularVisitData(
    AppointmentType.OCULAR,
    address.formattedAddress,
    { lat: address.lat!, lng: address.lng! },
  );
  if (!ocularVisitData) throw AppError.badRequest('Could not compute ocular visit data');
  // A farther site keeps the sales staff away longer; it must still fit their day.
  await assertOcularWindowFree(appointment, {
    travelDurationMinutes: ocularVisitData.travelDurationMinutes,
    distanceKm: ocularVisitData.distanceKm,
    customerLocation: ocularVisitData.customerLocation,
  });

  appointment.latitude = ocularVisitData.latitude;
  appointment.longitude = ocularVisitData.longitude;
  appointment.formattedAddress = ocularVisitData.formattedAddress;
  appointment.customerAddress = ocularVisitData.formattedAddress;
  appointment.customerLocation = ocularVisitData.customerLocation;
  appointment.distanceKm = ocularVisitData.distanceKm;
  appointment.travelDurationMinutes = ocularVisitData.travelDurationMinutes;
  appointment.ocularFee = ocularVisitData.ocularFee;
  appointment.ocularFeeBreakdown = ocularVisitData.ocularFeeBreakdown;
  appointment.addressStructured = getAddressStructured(address);

  if (!ocularVisitData.ocularFeeBreakdown.isWithinNCR && ocularVisitData.ocularFee > 0) {
    appointment.ocularFeeStatus = 'pending';
    appointment.ocularFeePaid = false;
  } else if (!appointment.ocularFeePaid) {
    appointment.ocularFeeStatus = undefined;
  }

  return { address, ocularVisitData };
}

async function getRelatedOcularAppointmentForConsultation(report: any) {
  if (
    report.visitType !== 'consultation'
    || report.consultationOutcome !== 'schedule_ocular'
    || !report.recommendedOcularDate
    || !report.recommendedOcularSlot
  ) {
    return null;
  }

  const customerId = (report.customerId as any)?._id || report.customerId;
  const recommendedOcularDate = report.recommendedOcularDate.toISOString().split('T')[0];

  return Appointment.findOne({
    customerId,
    type: AppointmentType.OCULAR,
    date: recommendedOcularDate,
    slotCode: report.recommendedOcularSlot,
    status: { $nin: [AppointmentStatus.CANCELLED, AppointmentStatus.NO_SHOW] },
  })
    .select('_id status customerLocation formattedAddress customerAddress distanceKm ocularFee ocularFeeBreakdown ocularFeePaid ocularFeeStatus ocularFeePaymentChoice date slotCode')
    .lean();
}

async function upsertProjectItemFromVisitReport(project: any, report: any) {
  const mediaKeys = [
    ...(report.photoKeys || []),
    ...(report.sketchKeys || []),
    ...(report.referenceImageKeys || []),
  ];

  const designTitle = report.selectedDesignTemplateName?.trim();
  const item = await ProjectItem.findOneAndUpdate(
    await projectItemFilterForReport(project._id, report),
    {
      $set: {
        projectId: project._id,
        appointmentId: project.appointmentId,
        // A design-backed item is named after its design once, when it is created.
        ...(designTitle ? {} : { title: readableServiceTitle(report.serviceType, report.serviceTypeCustom) }),
        serviceType: report.serviceType,
        serviceTypeCustom: report.serviceTypeCustom,
        measurements: report.measurements,
        measurementUnit: report.measurementUnit,
        lineItems: report.lineItems || [],
        materials: report.materials,
        finishes: report.finishes,
        preferredDesign: report.preferredDesign,
        specifications: report.specifications,
        customerRequirements: report.customerRequirements,
        notes: report.notes,
        initialDesignKeys: report.initialDesignKeys || [],
        initialDesignNotes: report.initialDesignNotes,
        selectedDesignTemplateId: report.selectedDesignTemplateId,
        selectedDesignTemplateName: report.selectedDesignTemplateName,
        selectedDesignTemplateImageUrl: report.selectedDesignTemplateImageUrl,
        mediaKeys,
        ...(report.visitType === 'ocular'
          ? { ocularVisitReportId: report._id }
          : { consultationVisitReportId: report._id }),
      },
      $setOnInsert: {
        status: project.status || ProjectStatus.DRAFT,
        ...(designTitle ? { title: designTitle } : {}),
      },
    },
    { upsert: true, new: true },
  );

  if (!report.projectItemId || report.projectItemId.toString() !== item._id.toString()) {
    report.projectItemId = item._id;
    report.linkedProjectId = project._id;
    await report.save();
  }

  return item;
}

function getInitialReportServiceTypes(
  customerSiteDetails?: ICustomerSiteDetails,
  serviceTypesOverride?: string[],
  serviceTypeOverride?: string,
) {
  const rawServiceTypes = serviceTypesOverride?.length
      ? serviceTypesOverride
    : serviceTypeOverride
      ? [serviceTypeOverride]
    : customerSiteDetails?.serviceTypes?.length
      ? customerSiteDetails.serviceTypes
      : [ServiceType.CUSTOM];

  return [...new Set(rawServiceTypes.filter((value): value is string => isNonEmptyString(value)))];
}

function serviceTypeSet(values?: string[]) {
  return new Set((values || []).map((value) => String(value).trim()).filter(Boolean));
}

function sameServiceTypes(a?: string[], b?: string[]) {
  const left = serviceTypeSet(a);
  const right = serviceTypeSet(b);
  if (left.size !== right.size) return false;
  for (const value of left) {
    if (!right.has(value)) return false;
  }
  return true;
}

async function getAppointmentVisitReportServiceTypes(appointmentId: Types.ObjectId | string) {
  const validServiceTypes = new Set<string>(Object.values(ServiceType));
  const appointment = await Appointment.findById(appointmentId)
    .select('serviceTypes serviceType')
    .lean();
  const appointmentServiceTypes = getInitialReportServiceTypes(
    undefined,
    appointment?.serviceTypes,
    (appointment as any)?.serviceType,
  ).filter((serviceType) => (
    serviceType !== ServiceType.CUSTOM && validServiceTypes.has(serviceType)
  ));

  if (appointmentServiceTypes.length > 0) {
    return appointmentServiceTypes;
  }

  const reports = await VisitReport.find({ appointmentId, visitType: 'consultation' })
    .select('serviceType')
    .lean();
  const reportServiceTypes = [...new Set(
    reports
      .map((report) => report.serviceType)
      .filter((value): value is string => (
        isNonEmptyString(value) && validServiceTypes.has(value)
      )),
  )];

  return reportServiceTypes.length > 0
    ? reportServiceTypes
    : [ServiceType.CUSTOM];
}

function hasEditableDraftDetails(report: any) {
  return hasReportValue(report.lineItems)
    || hasReportValue(report.measurements)
    || hasReportValue(report.siteConditions)
    || hasReportValue(report.materials)
    || hasReportValue(report.finishes)
    || hasReportValue(report.preferredDesign)
    || hasReportValue(report.customerRequirements)
    || hasReportValue(report.notes)
    || hasReportValue(report.specifications)
    || hasReportValue(report.discussionNotes)
    || hasReportValue(report.initialDesignKeys)
    || hasReportValue(report.initialDesignNotes)
    || hasReportValue(report.photoKeys)
    || hasReportValue(report.videoKeys)
    || hasReportValue(report.sketchKeys)
    || hasReportValue(report.referenceImageKeys);
}

function isEmptyDraftReport(report: any) {
  return !hasEditableDraftDetails(report)
    && !hasReportValue(report.selectedDesignTemplateId)
    && !hasReportValue(report.selectedDesignTemplateName)
    && !hasReportValue(report.selectedDesignTemplateImageUrl);
}

async function ensureAppointmentServiceTypeReports(
  appointmentId: Types.ObjectId | string,
  customerId: Types.ObjectId | string,
  salesStaffId: Types.ObjectId | string,
  visitType: string,
  customerSiteDetails?: ICustomerSiteDetails,
  serviceTypesOverride?: string[],
  serviceTypeOverride?: string,
  serviceTypeCustomOverride?: string,
  linkedProjectId?: Types.ObjectId | string,
  preferredReportId?: Types.ObjectId | string,
) {
  const requestedServiceTypes = getInitialReportServiceTypes(
    customerSiteDetails,
    serviceTypesOverride,
    serviceTypeOverride,
  );
  const customServiceTypeLabel = customerSiteDetails?.serviceTypeCustom || serviceTypeCustomOverride;
  const appointmentContext = await Appointment.findById(appointmentId)
    .select(
      'serviceTypes sourceConsultationAppointmentId initialDesignNotes selectedDesignTemplateId selectedDesignTemplateName selectedDesignTemplateImageUrl selectedDesignTemplates',
    )
    .lean();
  const sourceConsultationContext = appointmentContext?.sourceConsultationAppointmentId
    ? await Appointment.findById(appointmentContext.sourceConsultationAppointmentId)
      .select('serviceTypes initialDesignNotes selectedDesignTemplateId selectedDesignTemplateName selectedDesignTemplateImageUrl selectedDesignTemplates')
      .lean()
    : undefined;
  const bookingSelectedDesign = selectedDesignSnapshot(appointmentContext, sourceConsultationContext);
  // Every design the customer picked at booking becomes its own report item.
  const bookedDesigns = uniqueBookedDesigns(
    appointmentContext?.selectedDesignTemplates?.length
      ? appointmentContext.selectedDesignTemplates
      : sourceConsultationContext?.selectedDesignTemplates,
    requestedServiceTypes,
  );
  const selectedDesignServiceType = (
    sourceConsultationContext?.serviceTypes?.[0]
    || appointmentContext?.serviceTypes?.[0]
    || requestedServiceTypes[0]
  );

  if (visitType === 'ocular') {
    const sourceConsultationAppointmentId = appointmentContext?.sourceConsultationAppointmentId;
    await promoteConsultationReportsToOcularAppointment(
      appointmentId,
      sourceConsultationAppointmentId || appointmentId,
      customerId,
      salesStaffId,
      requestedServiceTypes,
      linkedProjectId,
      preferredReportId,
    );
  }

  let existingReports = await VisitReport.find({ appointmentId }).sort({ createdAt: 1 });
  existingReports = await collapseDuplicateAppointmentReports(
    appointmentId,
    salesStaffId,
    existingReports,
    preferredReportId,
  );
  if (requestedServiceTypes.length > 0 && !requestedServiceTypes.includes(ServiceType.CUSTOM)) {
    const placeholderReport = existingReports.find((report) => (
      report.serviceType === ServiceType.CUSTOM && !isNonEmptyString(report.selectedDesignTemplateId)
    ));
    if (placeholderReport && !existingReports.some((report) => report.serviceType === requestedServiceTypes[0])) {
      placeholderReport.serviceType = requestedServiceTypes[0];
      placeholderReport.serviceTypeCustom = undefined;
      await placeholderReport.save();
    }
  }

  // Keep manually added report items even when they are not part of the original
  // appointment service list. This prevents add-item regressions where new
  // selections (e.g. Gates/Fences) disappear on the next sync/refetch.

  const designsToCreate = await assignBookedDesignsToReports(
    existingReports,
    bookedDesigns,
    visitType,
    customServiceTypeLabel,
  );
  const designServiceTypes = new Set<string>(designsToCreate.map((design) => design.serviceType));
  const existingServiceTypes = new Set(existingReports.map((report) => report.serviceType));
  const missingServiceTypes = requestedServiceTypes.filter((serviceType) => (
    !existingServiceTypes.has(serviceType) && !designServiceTypes.has(serviceType)
  ));
  const claimedDesignIds = new Set(existingReports
    .map((report) => report.selectedDesignTemplateId)
    .filter((value): value is string => isNonEmptyString(value)));
  // Legacy single-design bookings (no selectedDesignTemplates) keep the old behavior: the one
  // design goes to the first service's report.
  const applyLegacyBookingDesign = bookedDesigns.length === 0
    && !(bookingSelectedDesign.selectedDesignTemplateId && claimedDesignIds.has(bookingSelectedDesign.selectedDesignTemplateId));

  for (const report of existingReports) {
    if (report.status !== VisitReportStatus.DRAFT) {
      continue;
    }

    let changed = false;

    // The appointment is the source of truth for the current assignee. Repair
    // older drafts that were created before an appointment reassignment so the
    // newly assigned sales staff can save and submit them.
    if (report.salesStaffId?.toString() !== salesStaffId.toString()) {
      report.salesStaffId = salesStaffId as Types.ObjectId;
      changed = true;
    }

    if (linkedProjectId && !report.linkedProjectId) {
      report.linkedProjectId = linkedProjectId as Types.ObjectId;
      changed = true;
    }

    if (
      report.serviceType === ServiceType.CUSTOM
      && customServiceTypeLabel
      && !isNonEmptyString(report.serviceTypeCustom)
    ) {
      report.serviceTypeCustom = customServiceTypeLabel;
      changed = true;
    }

    if (applyLegacyBookingDesign && report.serviceType === selectedDesignServiceType) {
      if (!isNonEmptyString(report.selectedDesignTemplateId) && bookingSelectedDesign.selectedDesignTemplateId) {
        report.selectedDesignTemplateId = bookingSelectedDesign.selectedDesignTemplateId;
        changed = true;
      }
      if (!isNonEmptyString(report.selectedDesignTemplateName) && bookingSelectedDesign.selectedDesignTemplateName) {
        report.selectedDesignTemplateName = bookingSelectedDesign.selectedDesignTemplateName;
        changed = true;
      }
      if (
        !isNonEmptyString(report.selectedDesignTemplateImageUrl)
        && bookingSelectedDesign.selectedDesignTemplateImageUrl
      ) {
        report.selectedDesignTemplateImageUrl = bookingSelectedDesign.selectedDesignTemplateImageUrl;
        changed = true;
      }
    }

    if (customerSiteDetails) {
      const canReplaceDefaultMeasurementUnit = !hasEditableDraftDetails(report);

      // Site details can arrive after confirmation. Seed empty draft fields only so
      // a late customer submission never replaces notes already entered by staff.
      if (customerSiteDetails.materials && !isNonEmptyString(report.materials)) {
        report.materials = customerSiteDetails.materials;
        changed = true;
      }
      if (customerSiteDetails.finishes && !isNonEmptyString(report.finishes)) {
        report.finishes = customerSiteDetails.finishes;
        changed = true;
      }
      if (customerSiteDetails.preferredDesign && !isNonEmptyString(report.preferredDesign)) {
        report.preferredDesign = customerSiteDetails.preferredDesign;
        changed = true;
      }
      if (customerSiteDetails.customerRequirements && !isNonEmptyString(report.customerRequirements)) {
        report.customerRequirements = customerSiteDetails.customerRequirements;
        changed = true;
      }
      if (customerSiteDetails.notes && !isNonEmptyString(report.notes)) {
        report.notes = customerSiteDetails.notes;
        changed = true;
      }
      if (
        customerSiteDetails.measurementUnit
        && report.measurementUnit !== customerSiteDetails.measurementUnit
        && (
          !isNonEmptyString(report.measurementUnit)
          || (
            report.measurementUnit === MeasurementUnit.CM
            && canReplaceDefaultMeasurementUnit
          )
        )
      ) {
        report.measurementUnit = customerSiteDetails.measurementUnit;
        changed = true;
      }
      if ((report.lineItems?.length || 0) === 0 && (customerSiteDetails.lineItems?.length || 0) > 0) {
        report.lineItems = customerSiteDetails.lineItems || [];
        changed = true;
      }
      if (!report.siteConditions && customerSiteDetails.siteConditions) {
        report.siteConditions = customerSiteDetails.siteConditions;
        changed = true;
      }
      if ((report.photoKeys?.length || 0) === 0 && (customerSiteDetails.photoKeys?.length || 0) > 0) {
        report.photoKeys = customerSiteDetails.photoKeys || [];
        changed = true;
      }
      if ((report.videoKeys?.length || 0) === 0 && (customerSiteDetails.videoKeys?.length || 0) > 0) {
        report.videoKeys = customerSiteDetails.videoKeys || [];
        changed = true;
      }
      if ((report.sketchKeys?.length || 0) === 0 && (customerSiteDetails.sketchKeys?.length || 0) > 0) {
        report.sketchKeys = customerSiteDetails.sketchKeys || [];
        changed = true;
      }
      if ((report.referenceImageKeys?.length || 0) === 0 && (customerSiteDetails.referenceImageKeys?.length || 0) > 0) {
        report.referenceImageKeys = customerSiteDetails.referenceImageKeys || [];
        changed = true;
      }
    }

    if (changed) {
      await report.save();
    }
  }

  const createDraftReport = async (serviceType: string, design?: ISelectedDesignTemplate) => {
    const report = await VisitReport.create({
      appointmentId,
      customerId,
      salesStaffId,
      status: VisitReportStatus.DRAFT,
      visitType,
      initialDesignNotes: cleanSalesNotes(appointmentContext?.initialDesignNotes ?? sourceConsultationContext?.initialDesignNotes),
      ...(linkedProjectId && { linkedProjectId }),
      serviceType,
      serviceTypeCustom: serviceType === ServiceType.CUSTOM
        ? customServiceTypeLabel || design?.serviceLabel
        : undefined,
      measurementUnit: customerSiteDetails?.measurementUnit,
      lineItems: customerSiteDetails?.lineItems || [],
      siteConditions: customerSiteDetails?.siteConditions,
      materials: customerSiteDetails?.materials,
      finishes: customerSiteDetails?.finishes,
      preferredDesign: customerSiteDetails?.preferredDesign,
      customerRequirements: customerSiteDetails?.customerRequirements,
      notes: customerSiteDetails?.notes,
      ...(design
        ? {
          selectedDesignTemplateId: design.id,
          selectedDesignTemplateName: design.name,
          selectedDesignTemplateImageUrl: design.imageUrl,
        }
        : applyLegacyBookingDesign && serviceType === selectedDesignServiceType && bookingSelectedDesign),
      photoKeys: customerSiteDetails?.photoKeys || [],
      videoKeys: customerSiteDetails?.videoKeys || [],
      sketchKeys: customerSiteDetails?.sketchKeys || [],
      referenceImageKeys: customerSiteDetails?.referenceImageKeys || [],
    });

    await AuditLog.create({
      action: AuditAction.VISIT_REPORT_CREATED,
      actorId: salesStaffId.toString(),
      targetType: 'visit_report',
      targetId: report._id,
      details: {
        appointmentId: appointmentId.toString(),
        autoCreated: true,
        serviceType,
        ...(design && { selectedDesignTemplateId: design.id }),
      },
    });
  };

  for (const design of designsToCreate) {
    await createDraftReport(design.serviceType, design);
  }
  for (const serviceType of missingServiceTypes) {
    await createDraftReport(serviceType);
  }
}

function uniqueBookedDesigns(
  designs: ISelectedDesignTemplate[] | undefined,
  requestedServiceTypes: string[],
): ISelectedDesignTemplate[] {
  const seen = new Set<string>();
  return (designs || []).filter((design) => {
    if (!isNonEmptyString(design?.id) || seen.has(design.id)) return false;
    if (requestedServiceTypes.length > 0 && !requestedServiceTypes.includes(design.serviceType)) return false;
    seen.add(design.id);
    return true;
  });
}

/**
 * Gives each booked design its own report item. A design without a report either takes over the
 * design-less auto-created draft of its service (consultation drafts with no project yet, so older
 * merged drafts are split) or is returned so a new draft is created for it. Submitted or
 * project-linked reports are never split.
 */
async function assignBookedDesignsToReports(
  existingReports: any[],
  bookedDesigns: ISelectedDesignTemplate[],
  visitType: string,
  customServiceTypeLabel?: string,
): Promise<ISelectedDesignTemplate[]> {
  const claimed = new Set(existingReports
    .map((report) => report.selectedDesignTemplateId)
    .filter((value): value is string => isNonEmptyString(value)));
  const toCreate: ISelectedDesignTemplate[] = [];

  for (const design of bookedDesigns) {
    if (claimed.has(design.id)) continue;
    const sameService = existingReports.filter((report) => report.serviceType === design.serviceType);
    if (sameService.length === 0) {
      toCreate.push(design);
      claimed.add(design.id);
      continue;
    }

    const canSplit = visitType === 'consultation' && sameService.every((report) => (
      report.status === VisitReportStatus.DRAFT && !report.linkedProjectId && !report.projectItemId
    ));
    if (!canSplit) continue;

    const adoptable = sameService
      .filter((report) => !isNonEmptyString(report.selectedDesignTemplateId))
      // A manually added and renamed item ("Add Item") is not the booking's auto-created draft.
      .filter((report) => (
        report.serviceType !== ServiceType.CUSTOM
        || !isNonEmptyString(report.serviceTypeCustom)
        || report.serviceTypeCustom === customServiceTypeLabel
      ))
      .sort((a, b) => reportCreatedTime(a) - reportCreatedTime(b))[0];

    if (adoptable) {
      adoptable.selectedDesignTemplateId = design.id;
      adoptable.selectedDesignTemplateName = design.name;
      adoptable.selectedDesignTemplateImageUrl = design.imageUrl;
      if (adoptable.serviceType === ServiceType.CUSTOM && !isNonEmptyString(adoptable.serviceTypeCustom)) {
        adoptable.serviceTypeCustom = design.serviceLabel;
      }
      await adoptable.save();
    } else {
      toCreate.push(design);
    }
    claimed.add(design.id);
  }

  return toCreate;
}

const reportCarryOverFields = [
  'measurementUnit',
  'lineItems',
  'measurements',
  'siteConditions',
  'materials',
  'finishes',
  'preferredDesign',
  'customerRequirements',
  'notes',
  'specifications',
  'discussionNotes',
  'initialDesignKeys',
  'initialDesignNotes',
  'selectedDesignTemplateId',
  'selectedDesignTemplateName',
  'selectedDesignTemplateImageUrl',
  'photoKeys',
  'videoKeys',
  'sketchKeys',
  'referenceImageKeys',
] as const;

function hasReportValue(value: unknown) {
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === 'object') return Object.keys(value as Record<string, unknown>).length > 0;
  if (typeof value === 'string') return value.trim().length > 0;
  return value !== undefined && value !== null;
}

function mergeReportContent(target: any, source: any) {
  for (const field of reportCarryOverFields) {
    const current = target[field];
    const incoming = source[field];
    if (!hasReportValue(current) && hasReportValue(incoming)) {
      target[field] = incoming;
    }
  }
}

function reportCreatedTime(report: any) {
  return new Date(report.createdAt || 0).getTime();
}

function reportUpdatedTime(report: any) {
  return new Date(report.updatedAt || report.createdAt || 0).getTime();
}

function reportHasUserData(report: any) {
  return !isEmptyDraftReport(report);
}

function getMergeConflictFields(target: any, source: any) {
  const conflicts: string[] = [];
  for (const field of reportCarryOverFields) {
    const current = target[field];
    const incoming = source[field];
    if (!hasReportValue(current) || !hasReportValue(incoming)) {
      continue;
    }
    if (JSON.stringify(current) !== JSON.stringify(incoming)) {
      conflicts.push(field);
    }
  }
  return conflicts;
}

function pickCanonicalLifecycleReport(reports: any[]) {
  const sourceWithData = reports
    .filter((report) => report.visitType === 'consultation' && reportHasUserData(report))
    .sort((a, b) => reportCreatedTime(a) - reportCreatedTime(b))[0];
  if (sourceWithData) return sourceWithData;

  const anyWithData = reports
    .filter(reportHasUserData)
    .sort((a, b) => reportCreatedTime(a) - reportCreatedTime(b))[0];
  if (anyWithData) return anyWithData;

  const sourceEmpty = reports
    .filter((report) => report.visitType === 'consultation')
    .sort((a, b) => reportCreatedTime(a) - reportCreatedTime(b))[0];
  if (sourceEmpty) return sourceEmpty;

  return reports.sort((a, b) => reportCreatedTime(a) - reportCreatedTime(b))[0];
}

function reportItemIdentity(report: any) {
  const designKey = designItemKey(report);
  if (designKey) return designKey;
  const serviceType = String(report.serviceType || '').trim();
  if (!serviceType) return `report:${report._id.toString()}`;
  if (serviceType !== ServiceType.CUSTOM) return serviceType;

  const customLabel = String(report.serviceTypeCustom || '').trim().toLowerCase();
  return `${serviceType}:${customLabel}`;
}

async function collapseDuplicateAppointmentReports(
  appointmentId: Types.ObjectId | string,
  salesStaffId: Types.ObjectId | string,
  reports: any[],
  preferredReportId?: Types.ObjectId | string,
) {
  const groups = new Map<string, any[]>();
  for (const report of reports) {
    const key = reportItemIdentity(report);
    groups.set(key, [...(groups.get(key) || []), report]);
  }

  const canonicalReports: any[] = [];
  for (const candidates of groups.values()) {
    if (candidates.length === 1) {
      canonicalReports.push(candidates[0]);
      continue;
    }

    const canonical = preferredReportId
      ? candidates.find((report) => report._id.toString() === preferredReportId.toString())
        || pickCanonicalLifecycleReport(candidates)
      : pickCanonicalLifecycleReport(candidates);
    const duplicates = candidates.filter((report) => report._id.toString() !== canonical._id.toString());
    const conflictFields = new Set<string>();

    for (const duplicate of duplicates) {
      for (const field of getMergeConflictFields(canonical, duplicate)) {
        conflictFields.add(field);
      }
      mergeReportContent(canonical, duplicate);
      if (!canonical.linkedProjectId && duplicate.linkedProjectId) {
        canonical.linkedProjectId = duplicate.linkedProjectId;
      }
      if (!canonical.projectItemId && duplicate.projectItemId) {
        canonical.projectItemId = duplicate.projectItemId;
      }
      await VisitReport.deleteOne({ _id: duplicate._id });
    }

    await canonical.save();
    canonicalReports.push(canonical);
    await AuditLog.create({
      action: AuditAction.VISIT_REPORT_UPDATED,
      actorId: salesStaffId.toString(),
      targetType: 'visit_report',
      targetId: canonical._id,
      details: {
        appointmentId: appointmentId.toString(),
        deduplicatedWithinAppointment: true,
        duplicateIdsRemoved: duplicates.map((duplicate) => duplicate._id.toString()),
        ...(conflictFields.size > 0 && { mergeConflictFields: [...conflictFields] }),
      },
    });
  }

  return canonicalReports.sort((a, b) => reportCreatedTime(a) - reportCreatedTime(b));
}

async function transitionConsultationReportsToOcularAppointment(
  ocularAppointmentId: Types.ObjectId | string,
  sourceConsultationAppointmentId: Types.ObjectId | string,
  customerId: Types.ObjectId | string,
  salesStaffId: Types.ObjectId | string,
  requestedServiceTypes: string[],
  linkedProjectId?: Types.ObjectId | string,
  preferredReportId?: Types.ObjectId | string,
) {
  const serviceTypeFilter = requestedServiceTypes.length > 0
    ? { serviceType: { $in: requestedServiceTypes } }
    : {};

  const sourceFilter: Record<string, unknown> = {
    customerId,
    salesStaffId,
    visitType: 'consultation',
    status: {
      $in: [
        VisitReportStatus.DRAFT,
        VisitReportStatus.RETURNED,
        VisitReportStatus.SUBMITTED,
        VisitReportStatus.COMPLETED,
      ],
    },
    appointmentId: sourceConsultationAppointmentId,
    ...serviceTypeFilter,
  };

  if (linkedProjectId) {
    sourceFilter.$or = [
      { linkedProjectId },
      { linkedProjectId: { $exists: false } },
      { linkedProjectId: null },
    ];
  }

  const [sourceReports, existingOcularReports] = await Promise.all([
    VisitReport.find(sourceFilter).sort({ createdAt: 1 }),
    VisitReport.find({
    appointmentId: ocularAppointmentId,
    visitType: 'ocular',
    ...serviceTypeFilter,
    }).sort({ createdAt: 1 }),
  ]);

  if (sourceReports.length === 0 && existingOcularReports.length === 0) return [];

  const requestedSet = requestedServiceTypes.length > 0 ? new Set(requestedServiceTypes) : null;
  // Each design is its own item; reports without a design still group by service.
  const promotionKey = (report: any) => designItemKey(report) ?? `type:${report.serviceType}`;
  const allReports = [...sourceReports, ...existingOcularReports]
    .filter((report) => report.serviceType && (!requestedSet || requestedSet.has(report.serviceType)));
  const itemKeys = [...new Set(allReports.map(promotionKey))];
  const canonicalReports: any[] = [];

  for (const itemKey of itemKeys) {
    const candidates = allReports.filter((report) => promotionKey(report) === itemKey);
    if (candidates.length === 0) continue;
    const serviceType = candidates[0].serviceType;

    const canonical = preferredReportId
      ? candidates.find((report) => report._id.toString() === preferredReportId.toString()) || pickCanonicalLifecycleReport(candidates)
      : pickCanonicalLifecycleReport(candidates);
    const duplicates = candidates.filter((report) => report._id.toString() !== canonical._id.toString());
    const isConsultationTransition = canonical.visitType === 'consultation';
    const needsProjectLink = linkedProjectId && !canonical.linkedProjectId;
    // Reading an already promoted ocular report must not reopen a submitted report.
    if (!isConsultationTransition && duplicates.length === 0 && !needsProjectLink) {
      canonicalReports.push(canonical);
      continue;
    }
    const conflictFields = new Set<string>();

    for (const duplicate of duplicates) {
      for (const field of getMergeConflictFields(canonical, duplicate)) {
        conflictFields.add(field);
      }
      mergeReportContent(canonical, duplicate);
      await VisitReport.deleteOne({ _id: duplicate._id });
    }

    snapshotConsultationReport(canonical);
    canonical.appointmentId = ocularAppointmentId as Types.ObjectId;
    canonical.visitType = 'ocular';
    if (isConsultationTransition) {
      // A new draft for the ocular visit: the consultation's submission time stays in the snapshot.
      canonical.status = VisitReportStatus.DRAFT;
      canonical.submittedAt = undefined;
    }
    if (linkedProjectId && !canonical.linkedProjectId) {
      canonical.linkedProjectId = linkedProjectId as Types.ObjectId;
    }
    await canonical.save();
    canonicalReports.push(canonical);

    await AuditLog.create({
      action: isConsultationTransition ? AuditAction.VISIT_REPORT_CREATED : AuditAction.VISIT_REPORT_UPDATED,
      actorId: salesStaffId.toString(),
      targetType: 'visit_report',
      targetId: canonical._id,
      details: {
        appointmentId: ocularAppointmentId.toString(),
        transitionedFromConsultation: isConsultationTransition,
        sourceConsultationAppointmentId: sourceConsultationAppointmentId.toString(),
        serviceType,
        duplicateIdsRemoved: duplicates.map((duplicate) => duplicate._id.toString()),
        ...(conflictFields.size > 0 && { mergeConflictFields: [...conflictFields] }),
      },
    });
  }

  return canonicalReports;
}

async function promoteConsultationReportsToOcularAppointment(
  ocularAppointmentId: Types.ObjectId | string,
  sourceConsultationAppointmentId: Types.ObjectId | string,
  customerId: Types.ObjectId | string,
  salesStaffId: Types.ObjectId | string,
  requestedServiceTypes: string[],
  linkedProjectId?: Types.ObjectId | string,
  preferredReportId?: Types.ObjectId | string,
) {
  return transitionConsultationReportsToOcularAppointment(
    ocularAppointmentId,
    sourceConsultationAppointmentId,
    customerId,
    salesStaffId,
    requestedServiceTypes,
    linkedProjectId,
    preferredReportId,
  );
}

const ACTIVE_OCULAR_REPORT_APPOINTMENT_STATUSES = [
  AppointmentStatus.REQUESTED,
  AppointmentStatus.CONFIRMED,
  AppointmentStatus.PREPARING,
  AppointmentStatus.ON_THE_WAY,
  AppointmentStatus.ARRIVED_AT_SITE,
  AppointmentStatus.IN_PROGRESS,
  AppointmentStatus.RESCHEDULE_REQUESTED,
  AppointmentStatus.READY_FOR_OCULAR,
] as const;

function serviceSetKey(appointment: any) {
  const sourceKey = appointment.sourceConsultationAppointmentId
    ? appointment.sourceConsultationAppointmentId.toString()
    : 'no-source';
  const serviceTypes = appointment.serviceTypes?.length
    ? appointment.serviceTypes
    : appointment.customerSiteDetails?.serviceTypes || [];

  const itemKey = serviceTypes
    .map((serviceType: string) => String(serviceType).trim().toLowerCase())
    .filter(Boolean)
    .sort()
    .join('|') || 'custom';

  return `${sourceKey}::${itemKey}`;
}

async function getCanonicalActiveOcularAppointmentsForSalesStaff(salesStaffId: string) {
  const activeOcularAppointments = await Appointment.find({
    salesStaffId,
    type: AppointmentType.OCULAR,
    status: { $in: ACTIVE_OCULAR_REPORT_APPOINTMENT_STATUSES },
  })
    .select('_id customerId salesStaffId serviceTypes serviceTypeCustom customerSiteDetails sourceConsultationAppointmentId updatedAt createdAt')
    .sort({ updatedAt: -1, createdAt: -1 });

  const canonicalByCustomerAndItems = new Map<string, any>();
  const staleIds: Types.ObjectId[] = [];

  for (const appointment of activeOcularAppointments) {
    const key = `${appointment.customerId.toString()}::${serviceSetKey(appointment)}`;
    if (canonicalByCustomerAndItems.has(key)) {
      staleIds.push(appointment._id);
    } else {
      canonicalByCustomerAndItems.set(key, appointment);
    }
  }

  return {
    canonicalAppointments: [...canonicalByCustomerAndItems.values()],
    staleIds,
  };
}

async function getCanonicalActiveOcularAppointment(appointment: any) {
  if (
    appointment.type !== AppointmentType.OCULAR
    || !ACTIVE_OCULAR_REPORT_APPOINTMENT_STATUSES.includes(appointment.status)
    || !appointment.salesStaffId
  ) {
    return null;
  }

  const candidates = await Appointment.find({
    customerId: appointment.customerId,
    salesStaffId: appointment.salesStaffId,
    type: AppointmentType.OCULAR,
    status: { $in: ACTIVE_OCULAR_REPORT_APPOINTMENT_STATUSES },
  })
    .select('_id customerId salesStaffId serviceTypes serviceTypeCustom customerSiteDetails sourceConsultationAppointmentId updatedAt createdAt')
    .sort({ updatedAt: -1, createdAt: -1 });

  const targetKey = serviceSetKey(appointment);
  return candidates.find((candidate) => serviceSetKey(candidate) === targetKey) || null;
}

function getIncompleteOcularFields(report: {
  actualVisitDateTime?: Date | string | null;
  lineItems?: Array<{
    label?: string;
    length?: number;
    width?: number;
    height?: number;
    area?: number;
    thickness?: number;
    quantity?: number;
    notes?: string;
  }>;
  measurements?: {
    length?: number;
    width?: number;
    height?: number;
    area?: number;
    thickness?: number;
    raw?: string;
  };
  siteConditions?: {
    environment?: string;
    floorType?: string;
    wallMaterial?: string;
    hasElectrical?: boolean;
    hasPlumbing?: boolean;
    accessNotes?: string;
    obstaclesOrConstraints?: string;
  };
  specifications?: {
    measurements?: Record<string, string | number | boolean>;
    siteConditions?: Record<string, string | number | boolean>;
  };
  materials?: string;
  finishes?: string;
  preferredDesign?: string;
  photoKeys?: string[];
  initialDesignKeys?: string[];
  initialDesignNotes?: string;
  selectedDesignTemplateImageUrl?: string;
}) {
  const missing: string[] = [];

  if (!report.actualVisitDateTime) {
    missing.push('actual visit date and time');
  }

  const lineItems = report.lineItems || [];
  const hasSpecMeasurements = hasSpecificationData(report.specifications, 'measurements');
  if (lineItems.length > 0 && !hasSpecMeasurements) {
    lineItems.forEach((item, index) => {
      const isComplete = isNonEmptyString(item.label)
        && item.quantity != null
        && item.quantity >= 1
        && item.length != null
        && item.width != null
        && item.height != null
        && item.thickness != null
        && item.area != null
        && isNonEmptyString(item.notes);

      if (!isComplete) {
        missing.push(`complete measurement details for line item ${index + 1}`);
      }
    });
  } else {
    const legacy = report.measurements;
    const hasCompleteLegacyMeasurements = Boolean(
      legacy
      && legacy.length != null
      && legacy.width != null
      && legacy.height != null
      && legacy.thickness != null
      && legacy.area != null
      && isNonEmptyString(legacy.raw),
    );

    if (!hasCompleteLegacyMeasurements && !hasSpecMeasurements) {
      missing.push('at least one complete measurement item');
    }
  }

  if (!hasSpecificationData(report.specifications, 'siteConditions')) {
    if (!isNonEmptyString(report.siteConditions?.environment)) missing.push('site environment');
    if (!isNonEmptyString(report.siteConditions?.floorType)) missing.push('floor type');
    if (!isNonEmptyString(report.siteConditions?.wallMaterial)) missing.push('wall material');
    if (!isNonEmptyString(report.siteConditions?.accessNotes)) missing.push('access notes');
    if (!isNonEmptyString(report.siteConditions?.obstaclesOrConstraints)) missing.push('obstacles or constraints');
  }
  if ((report.photoKeys?.length || 0) === 0) missing.push('site photos');
  return [...new Set(missing)];
}

async function notifySalesContractUploadRequired(project: any, serviceLabel: string, reason: string) {
  const pendingOcular = project.status === ProjectStatus.DRAFT && project.ocularAppointmentId;
  const path = pendingOcular ? `/projects/create?pendingProjectId=${project._id}` : `/projects/${project._id}/contract`;
  await notifyRole(
    Role.ADMIN,
    NotificationCategory.PROJECT,
    'Signed Contract Required',
    `Project "${serviceLabel}" is ready for signed contract upload before engineering can claim it. ${reason}`,
    path,
  );

  await createAndSendNotification(
    project.salesStaffId,
    NotificationCategory.PROJECT,
    pendingOcular ? 'Complete Project' : 'Upload Signed Contract',
    pendingOcular
      ? `Complete the project details and upload the signed contract for "${serviceLabel}" after the ocular visit.`
      : `Upload the manually signed contract for "${serviceLabel}" so engineering can claim the project.`,
    path,
  );
}

async function submitSiblingConsultationReports(
  sourceReport: any,
  _appt: any,
  salesStaffId: string,
  ip?: string,
  ua?: string,
) {
  const siblingReports = await VisitReport.find({
    appointmentId: sourceReport.appointmentId,
    visitType: 'consultation',
    salesStaffId,
    _id: { $ne: sourceReport._id },
    status: { $in: [VisitReportStatus.DRAFT, VisitReportStatus.RETURNED] },
  });

  for (const sibling of siblingReports) {
    if (sourceReport.consultationOutcome === 'no_ocular') {
      sibling.recommendedOcularDate = undefined;
      sibling.recommendedOcularSlot = undefined;
      sibling.recommendedOcularAddressId = undefined;
      sibling.recommendedOcularAddress = undefined;
    } else {
      if (!sibling.recommendedOcularDate && sourceReport.recommendedOcularDate) {
        sibling.recommendedOcularDate = sourceReport.recommendedOcularDate;
      }
      if (!sibling.recommendedOcularSlot && sourceReport.recommendedOcularSlot) {
        sibling.recommendedOcularSlot = sourceReport.recommendedOcularSlot;
      }
      if (!sibling.recommendedOcularAddressId && sourceReport.recommendedOcularAddressId) {
        sibling.recommendedOcularAddressId = sourceReport.recommendedOcularAddressId;
      }
      if (!sibling.recommendedOcularAddress && sourceReport.recommendedOcularAddress) {
        sibling.recommendedOcularAddress = sourceReport.recommendedOcularAddress;
      }
    }
    if (!sibling.actualVisitDateTime && sourceReport.actualVisitDateTime) {
      sibling.actualVisitDateTime = sourceReport.actualVisitDateTime;
    }
    if (sourceReport.consultationOutcome) {
      sibling.consultationOutcome = sourceReport.consultationOutcome;
    }
    if (sourceReport.consultationOutcome === 'no_ocular') {
      sibling.noOcularReason = sourceReport.noOcularReason;
    } else {
      sibling.noOcularReason = undefined;
    }

    visitReportStateMachine.assertTransition(sibling.status, VisitReportStatus.SUBMITTED);
    sibling.status = VisitReportStatus.SUBMITTED;
    sibling.submittedAt = new Date();
    await sibling.save();

    await AuditLog.create({
      action: AuditAction.VISIT_REPORT_SUBMITTED,
      actorId: salesStaffId,
      targetType: 'visit_report',
      targetId: sibling._id,
      details: {
        appointmentId: sourceReport.appointmentId.toString(),
        submittedWith: sourceReport._id.toString(),
      },
      ipAddress: ip,
      userAgent: ua,
    });
  }
}

async function completeOcularAppointmentForReport(appt: any, salesStaffId: string, ip?: string, ua?: string) {
  if (appt.status === AppointmentStatus.COMPLETED) return;

  const fromStatus = appt.status;
  appointmentStateMachine.assertTransition(appt.status, AppointmentStatus.COMPLETED);
  appt.status = AppointmentStatus.COMPLETED;
  await appt.save();

  if (appt.salesStaffId) {
    await SlotLock.deleteOne({
      date: appt.date,
      slotCode: appt.slotCode,
      salesId: appt.salesStaffId,
    });
  }

  await AuditLog.create({
    action: AuditAction.APPOINTMENT_COMPLETED,
    actorId: salesStaffId,
    targetType: 'appointment',
    targetId: appt._id,
    details: { reason: 'ocular_report_submitted', fromStatus, toStatus: AppointmentStatus.COMPLETED },
    ipAddress: ip,
    userAgent: ua,
  });
}

/**
 * Build a filter condition that excludes draft reports whose appointment has been cancelled.
 * Returns a condition to merge into the Mongo query.
 */
async function excludeCancelledDrafts(): Promise<Record<string, unknown>> {
  const cancelledIds = await Appointment.find(
    { status: AppointmentStatus.CANCELLED },
    { _id: 1 },
  ).lean();

  if (cancelledIds.length === 0) return {};

  // Exclude drafts tied to cancelled appointments; non-draft reports are preserved.
  return {
    $nor: [
      {
        status: VisitReportStatus.DRAFT,
        appointmentId: { $in: cancelledIds.map((a) => a._id) },
      },
    ],
  };
}

// ── Auto-create Draft (called when Agent confirms appointment) ──
// Creates one initial draft per booked service type. Sales staff can add more via createReport().
// If customerSiteDetails is provided (customer filled in pre-visit info), pre-populate the report.

export async function autoCreateDraft(
  appointmentId: Types.ObjectId | string,
  customerId: Types.ObjectId | string,
  salesStaffId: Types.ObjectId | string,
  visitType: string,
  customerSiteDetails?: ICustomerSiteDetails,
  serviceTypesOverride?: string[],
  serviceTypeOverride?: string,
  serviceTypeCustomOverride?: string,
  linkedProjectId?: Types.ObjectId | string,
): Promise<void> {
  await ensureAppointmentServiceTypeReports(
    appointmentId,
    customerId,
    salesStaffId,
    visitType,
    customerSiteDetails,
    serviceTypesOverride,
    serviceTypeOverride,
    serviceTypeCustomOverride,
    linkedProjectId,
  );
}

// ── Create Report (Sales Staff adds a service report to an appointment) ──

export async function createReport(
  input: CreateVisitReportInput,
  salesStaffId: string,
  ip?: string,
  ua?: string,
) {
  // Verify the appointment exists and belongs to this sales staff
  const appointment = await Appointment.findById(input.appointmentId);
  if (!appointment) throw AppError.notFound('Appointment not found');

  if (appointment.salesStaffId?.toString() !== salesStaffId) {
    throw AppError.forbidden('You are not assigned to this appointment');
  }

  const inferredVisitType =
    input.visitType
    || (appointment.type === 'ocular' ? 'ocular' : 'consultation');

  const report = await VisitReport.create({
    appointmentId: input.appointmentId,
    customerId: appointment.customerId,
    salesStaffId,
    status: VisitReportStatus.DRAFT,
    visitType: inferredVisitType,
    initialDesignNotes: cleanSalesNotes(appointment.initialDesignNotes),
    serviceType: input.serviceType,
    serviceTypeCustom: input.serviceTypeCustom,
    lineItems: [],
    photoKeys: [],
    videoKeys: [],
    sketchKeys: [],
    referenceImageKeys: [],
  });

  await AuditLog.create({
    action: AuditAction.VISIT_REPORT_CREATED,
    actorId: salesStaffId,
    targetType: 'visit_report',
    targetId: report._id,
    details: { appointmentId: input.appointmentId, serviceType: input.serviceType },
    ipAddress: ip,
    userAgent: ua,
  });

  // Keep mutation responses consistent with the detail endpoint. The frontend
  // needs the populated appointment attendance fields after replacing its
  // cached report with this response.
  return populateVisitReportDetail(VisitReport.findById(report._id));
}

// ── Get by ID ──

/**
 * Appointment fields the report page needs. The ocular fee fields let the sales staff see an unpaid
 * outside-NCR fee (the report cannot be submitted until it is paid) and record the customer's cash.
 */
const REPORT_APPOINTMENT_FIELDS = 'customerId date slotCode type status customerAddress serviceTypes serviceTypeCustom selectedDesignTemplateId selectedDesignTemplateName selectedDesignTemplateImageUrl customerSiteDetails salesStaffId sourceConsultationAppointmentId sourceConsultationReportId attendanceStatus actualArrivalAt consultationStartedAt consultationCompletedAt attendanceNotes attendanceUpdatedAt updatedAt createdAt ocularFee ocularFeeBreakdown ocularFeePaid ocularFeeStatus ocularFeeNonRefundableAckAt';

function populateVisitReportDetail(query: any) {
  return query
    .populate('customerId', 'firstName lastName email phone')
    .populate('salesStaffId', 'firstName lastName email')
    .populate('appointmentId', REPORT_APPOINTMENT_FIELDS);
}

async function findFirstVisitReportForAppointment(appointmentId: string) {
  return populateVisitReportDetail(
    VisitReport.findOne({ appointmentId }).sort({ createdAt: 1 }),
  );
}

async function resolveVisitReportFromAppointmentId(appointmentId: string) {
  let report = await findFirstVisitReportForAppointment(appointmentId);
  if (report) return report;

  const appointment = await Appointment.findById(appointmentId)
    .select('customerId salesStaffId type serviceTypes serviceTypeCustom selectedDesignTemplateId selectedDesignTemplateName selectedDesignTemplateImageUrl customerSiteDetails sourceConsultationAppointmentId');

  if (!appointment?.salesStaffId) return null;

  await ensureAppointmentServiceTypeReports(
    appointment._id,
    appointment.customerId,
    appointment.salesStaffId,
    appointment.type === AppointmentType.OCULAR ? 'ocular' : 'consultation',
    appointment.customerSiteDetails,
    appointment.serviceTypes,
    appointment.serviceTypes?.[0],
    appointment.serviceTypeCustom,
  );

  return findFirstVisitReportForAppointment(appointmentId);
}

async function resolveVisitReportFromAuditLog(reportId: string) {
  const replacementLog = await AuditLog.findOne({
    targetType: 'visit_report',
    'details.duplicateIdsRemoved': reportId,
  })
    .select('targetId details')
    .sort({ createdAt: -1 })
    .lean();

  if (replacementLog?.targetId) {
    const replacementReport = await populateVisitReportDetail(VisitReport.findById(replacementLog.targetId));
    if (replacementReport) return replacementReport;
  }

  const creationLog = await AuditLog.findOne({
    targetType: 'visit_report',
    targetId: reportId,
    'details.appointmentId': { $exists: true },
  })
    .select('details')
    .sort({ createdAt: -1 })
    .lean();
  const appointmentId = (creationLog?.details as { appointmentId?: unknown } | undefined)?.appointmentId;

  return appointmentId ? findFirstVisitReportForAppointment(String(appointmentId)) : null;
}

async function canFabricatorReadVisitReport(report: Pick<IVisitReport, '_id' | 'linkedProjectId'>, fabricatorId: string) {
  const itemProjectIds = await ProjectItem.distinct('projectId', {
    $or: [{ consultationVisitReportId: report._id }, { ocularVisitReportId: report._id }],
  });
  const projectIds = report.linkedProjectId ? [report.linkedProjectId, ...itemProjectIds] : itemProjectIds;
  return Boolean(await Project.exists({
    ...assignedFabricationProjectsFilter(fabricatorId),
    $and: [{ $or: [{ visitReportId: report._id }, { _id: { $in: projectIds } }] }],
  }));
}

export async function getVisitReport(reportId: string, fabricatorId?: string) {
  let report: any = await populateVisitReportDetail(VisitReport.findById(reportId));

  if (!report) {
    report = await resolveVisitReportFromAuditLog(reportId)
      || await resolveVisitReportFromAppointmentId(reportId);
  }

  if (!report) throw AppError.notFound('Visit report not found');
  if (fabricatorId && !await canFabricatorReadVisitReport(report, fabricatorId)) {
    throw AppError.forbidden('You are not assigned to this project');
  }

  const appointment = report.appointmentId as any;
  if (appointment?._id && appointment?.salesStaffId) {
    const canonicalAppointment = await getCanonicalActiveOcularAppointment(appointment);
    if (canonicalAppointment && canonicalAppointment._id.toString() !== appointment._id.toString()) {
      await ensureAppointmentServiceTypeReports(
        canonicalAppointment._id,
        canonicalAppointment.customerId,
        canonicalAppointment.salesStaffId!,
        'ocular',
        canonicalAppointment.customerSiteDetails,
        canonicalAppointment.serviceTypes,
        canonicalAppointment.serviceTypes?.[0],
        canonicalAppointment.serviceTypeCustom,
        report.linkedProjectId,
      );

      const canonicalReport = await VisitReport.findOne({
        appointmentId: canonicalAppointment._id,
        serviceType: report.serviceType,
        ...(isNonEmptyString(report.selectedDesignTemplateId) && { selectedDesignTemplateId: report.selectedDesignTemplateId }),
      })
        .populate('customerId', 'firstName lastName email phone')
        .populate('salesStaffId', 'firstName lastName email')
        .populate('appointmentId', REPORT_APPOINTMENT_FIELDS);

      if (canonicalReport && (!fabricatorId || await canFabricatorReadVisitReport(canonicalReport, fabricatorId))) {
        report = canonicalReport;
      }
    }

    const refreshedAppointment = report.appointmentId as any;
    await ensureAppointmentServiceTypeReports(
      refreshedAppointment._id,
      report.customerId instanceof Object ? (report.customerId as any)._id : report.customerId,
      refreshedAppointment.salesStaffId,
      refreshedAppointment.type === AppointmentType.OCULAR ? 'ocular' : 'consultation',
      refreshedAppointment.customerSiteDetails,
      refreshedAppointment.serviceTypes,
      refreshedAppointment.serviceTypes?.[0],
      refreshedAppointment.serviceTypeCustom,
      report.linkedProjectId,
      report._id,
    );
  }

  await synchronizeConsultationAttendanceByTime(report.appointmentId as any);

  // Fetch sample projects for the customer
  const customerId = report.customerId instanceof Object ? (report.customerId as any)._id : report.customerId;
  const customerProjects = await Project.find({
    customerId,
    ...(fabricatorId ? assignedFabricationProjectsFilter(fabricatorId) : {}),
  })
    .select('title serviceType status')
    .sort({ createdAt: -1 })
    .limit(2);

  const sampleProjects = customerProjects.map((p) => ({
    projectId: String(p._id),
    title: p.title || p.serviceType || 'Project',
    serviceType: p.serviceType,
    status: p.status,
    path: `/projects/${p._id}`,
  }));
  const relatedOcularAppointment = await getRelatedOcularAppointmentForConsultation(report);

  return {
    ...report.toObject(),
    sampleProjects,
    relatedOcularAppointment,
  };
}

// ── Get by Appointment (returns ARRAY — multiple reports per appointment) ──

export async function getByAppointment(appointmentId: string) {
  const appointment = await Appointment.findById(appointmentId)
    .select('customerId salesStaffId type serviceTypes serviceTypeCustom selectedDesignTemplateId selectedDesignTemplateName selectedDesignTemplateImageUrl customerSiteDetails')
    .lean();

  if (appointment?.salesStaffId) {
    await ensureAppointmentServiceTypeReports(
      appointmentId,
      appointment.customerId,
      appointment.salesStaffId,
      appointment.type === AppointmentType.OCULAR ? 'ocular' : 'consultation',
      appointment.customerSiteDetails,
      appointment.serviceTypes,
      appointment.serviceTypes?.[0],
      appointment.serviceTypeCustom,
    );
  }

  const reports = await VisitReport.find({ appointmentId })
    .populate('customerId', 'firstName lastName email phone')
    .populate('salesStaffId', 'firstName lastName email')
    .populate('appointmentId', 'date slotCode type status customerAddress attendanceStatus actualArrivalAt consultationStartedAt consultationCompletedAt attendanceNotes attendanceUpdatedAt')
    .sort({ createdAt: 1 });
  return reports;
}

// ── List for Sales Staff ──

interface VisitReportListQuery {
  status?: string;
  /** "appointment" (before Create Project) or "project" (after); omitted = every report. */
  stage?: string;
  page?: string;
  limit?: string;
}

/** Narrows a list filter to one list: consultation reports (Appointments) or ocular reports (Projects). */
async function withStageFilter(filter: Record<string, unknown>, stageValue?: string) {
  const stage = normalizeVisitReportStage(stageValue);
  if (!stage) return filter;
  return { $and: [filter, visitReportStageCondition(stage)] };
}

export async function listForSalesStaff(salesStaffId: string, query: VisitReportListQuery) {
  const filter = await buildSalesStaffReportFilter(salesStaffId, query.status);
  return listVisitReportsMatching(await withStageFilter(filter, query.stage), query);
}

export async function listForFabricationStaff(fabricatorId: string, query: VisitReportListQuery) {
  const projects = await Project.find(assignedFabricationProjectsFilter(fabricatorId))
    .select('_id visitReportId').lean();
  if (!projects.length) return { items: [], total: 0, hasMore: false };

  const projectIds = projects.map((project) => project._id);
  const items = await ProjectItem.find({ projectId: { $in: projectIds } })
    .select('consultationVisitReportId ocularVisitReportId').lean();
  const reportIds = [
    ...projects.map((project) => project.visitReportId),
    ...items.flatMap((item) => [item.consultationVisitReportId, item.ocularVisitReportId]),
  ].filter(Boolean);
  const status = visitReportStatusCondition(query.status);

  return listVisitReportsMatching({
    $or: [{ linkedProjectId: { $in: projectIds } }, { _id: { $in: reportIds } }],
    ...(status ? { status } : {}),
  }, query);
}

async function listVisitReportsMatching(filter: Record<string, unknown>, query: VisitReportListQuery) {
  const page = parseInt(query.page || '1');
  const limit = Math.min(parseInt(query.limit || '20'), 100);

  const [reports, total] = await Promise.all([
    VisitReport.find(filter)
      .populate('customerId', 'firstName lastName email')
      .populate('appointmentId', 'date slotCode type status customerAddress attendanceStatus actualArrivalAt consultationStartedAt consultationCompletedAt attendanceNotes attendanceUpdatedAt')
      .sort({ updatedAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    VisitReport.countDocuments(filter),
  ]);

  return { items: reports, total, hasMore: page * limit < total };
}

async function buildSalesStaffReportFilter(salesStaffId: string, status?: string) {
  await repairPromotableOcularReportsForSalesStaff(salesStaffId);
  return readSalesStaffReportFilter(salesStaffId, status);
}

/**
 * A Sales Staff's own reports, without stale ocular appointments and drafts of cancelled ones. Only
 * reads (the list and dashboard first run the ocular repair; the read-only diagnose script does not).
 */
export async function readSalesStaffReportFilter(salesStaffId: string, status?: string) {
  const { staleIds } = await getCanonicalActiveOcularAppointmentsForSalesStaff(salesStaffId);
  const filter: Record<string, unknown> = { salesStaffId, ...(await excludeCancelledDrafts()) };
  if (staleIds.length > 0) {
    filter.appointmentId = { $nin: staleIds };
  }

  const statusCondition = visitReportStatusCondition(status);
  if (statusCondition) filter.status = statusCondition;
  return filter;
}

/**
 * Appointments that ended without a report: cancelled, No Show (an ocular as status no_show, an
 * office consultation as attendance no_show), Customer Declined or Rescheduled. submitReport refuses
 * these ("Save notes only"), so their drafts are never pending work. `prefix` reads the fields of a
 * looked-up appointment ("appointment.").
 */
export function closedWithoutReportFilter(prefix = ''): Record<string, unknown> {
  return {
    $or: [
      { [`${prefix}status`]: { $in: [AppointmentStatus.CANCELLED, AppointmentStatus.NO_SHOW] } },
      {
        [`${prefix}attendanceStatus`]: {
          $in: [
            AppointmentAttendanceStatus.NO_SHOW,
            AppointmentAttendanceStatus.CUSTOMER_DECLINED,
            AppointmentAttendanceStatus.RESCHEDULED,
          ],
        },
      },
    ],
  };
}

export type PendingVisitType = 'consultation' | 'ocular';

export function normalizePendingVisitType(value?: unknown): PendingVisitType | undefined {
  return value === 'consultation' || value === 'ocular' ? value : undefined;
}

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface PendingReportGroupRow {
  _id: Types.ObjectId;
  reportIds: Types.ObjectId[];
  visitTypes: string[];
  statuses: string[];
  latestUpdate: Date;
}

export interface PendingReportGroupsResult {
  counts: { all: number; consultation: number; ocular: number };
  total: number;
  rows: PendingReportGroupRow[];
}

/**
 * The Sales Staff's pending visits (QA 2026-11-30: the dashboard said 14, the page it opened showed
 * 9). ONE rule for the dashboard's Pending Reports and the My Pending Reports list: own draft or
 * returned reports (consultation and ocular), one group per appointment, appointments closed without
 * a report left out. A visit-type filter keeps whole groups, and paging is done on groups, so a visit
 * is never split or dropped. `filter` comes from readSalesStaffReportFilter(id, 'pending').
 */
export async function pendingReportGroups(
  salesStaffId: string,
  filter: Record<string, unknown>,
  options: { visitType?: PendingVisitType; search?: string; skip?: number; limit?: number } = {},
): Promise<PendingReportGroupsResult> {
  const search = options.search?.trim().slice(0, 100);
  const searchStages: PipelineStage[] = [];
  if (search) {
    const tokens = search.split(/\s+/).filter(Boolean).map(escapeRegex);
    searchStages.push(
      {
        $lookup: {
          from: User.collection.name,
          localField: 'customerId',
          foreignField: '_id',
          as: 'customer',
          pipeline: [{ $project: { firstName: 1, lastName: 1 } }],
        },
      },
      { $addFields: { reportIdText: { $map: { input: '$reportIds', in: { $toString: '$$this' } } } } },
      {
        $match: {
          $or: [
            {
              $and: tokens.map((token) => ({
                $or: [
                  { 'customer.firstName': { $regex: token, $options: 'i' } },
                  { 'customer.lastName': { $regex: token, $options: 'i' } },
                ],
              })),
            },
            { reportIdText: { $regex: escapeRegex(search), $options: 'i' } },
          ],
        },
      },
    );
  }
  const typeMatch: PipelineStage.FacetPipelineStage[] = options.visitType ? [{ $match: { visitTypes: options.visitType } }] : [];
  const facet: Record<string, PipelineStage.FacetPipelineStage[]> = {
    counts: [{
      $group: {
        _id: null,
        all: { $sum: 1 },
        consultation: { $sum: { $cond: [{ $in: ['consultation', '$visitTypes'] }, 1, 0] } },
        ocular: { $sum: { $cond: [{ $in: ['ocular', '$visitTypes'] }, 1, 0] } },
      },
    }],
    total: [...typeMatch, { $count: 'n' }],
  };
  // The dashboard only needs the counts; the list also reads one page of groups.
  if (options.limit) {
    facet.rows = [
      ...typeMatch,
      { $sort: { latestUpdate: -1, _id: -1 } },
      { $skip: options.skip ?? 0 },
      { $limit: options.limit },
      { $project: { reportIds: 1, visitTypes: 1, statuses: 1, latestUpdate: 1 } },
    ];
  }

  const [result] = await VisitReport.aggregate([
    // Aggregations do not cast: the staff id must be an ObjectId here.
    { $match: { ...filter, salesStaffId: new Types.ObjectId(salesStaffId) } },
    {
      $lookup: {
        from: Appointment.collection.name,
        localField: 'appointmentId',
        foreignField: '_id',
        as: 'appointment',
        pipeline: [{ $project: { status: 1, attendanceStatus: 1 } }],
      },
    },
    // A report without its appointment is not a visit (the old count left these out too).
    { $unwind: '$appointment' },
    { $match: { $nor: [closedWithoutReportFilter('appointment.')] } },
    {
      $group: {
        _id: '$appointmentId',
        reportIds: { $push: '$_id' },
        visitTypes: { $addToSet: '$visitType' },
        statuses: { $addToSet: '$status' },
        latestUpdate: { $max: '$updatedAt' },
        customerId: { $first: '$customerId' },
      },
    },
    ...searchStages,
    { $facet: facet },
  ]).exec();

  const counts = result?.counts?.[0];
  return {
    counts: { all: counts?.all ?? 0, consultation: counts?.consultation ?? 0, ocular: counts?.ocular ?? 0 },
    total: result?.total?.[0]?.n ?? 0,
    rows: result?.rows ?? [],
  };
}

/**
 * The Sales Staff dashboard's Pending Reports: visits with a draft or returned report that can still
 * be completed. Drafts of appointments that ended without a report are left out (user decision
 * 2026-11-27). Same rule and grouping as the My Pending Reports list (QA 2026-11-30).
 */
export async function countPendingReportGroupsForSalesStaff(salesStaffId: string) {
  const filter = await buildSalesStaffReportFilter(salesStaffId, 'pending');
  return (await pendingReportGroups(salesStaffId, filter)).counts.all;
}

const PENDING_STATUS_ORDER: Record<string, number> = {
  [VisitReportStatus.RETURNED]: 0,
  [VisitReportStatus.DRAFT]: 1,
};

/**
 * My Pending Reports (Sales Staff): the visits behind the dashboard's Pending Reports, a page of
 * appointment groups at a time, each with every pending report of that visit (returned first).
 */
export async function listPendingReportGroupsForSalesStaff(
  salesStaffId: string,
  query: { visitType?: string; search?: string; page?: string; limit?: string },
) {
  const page = Math.max(parseInt(query.page || '1') || 1, 1);
  const limit = Math.min(Math.max(parseInt(query.limit || '20') || 20, 1), 50);
  const filter = await buildSalesStaffReportFilter(salesStaffId, 'pending');
  const { counts, total, rows } = await pendingReportGroups(salesStaffId, filter, {
    visitType: normalizePendingVisitType(query.visitType),
    search: typeof query.search === 'string' ? query.search : undefined,
    skip: (page - 1) * limit,
    limit,
  });

  const reports = rows.length
    ? await VisitReport.find({ _id: { $in: rows.flatMap((row) => row.reportIds) } })
      .populate('customerId', 'firstName lastName email')
      .populate('appointmentId', 'date slotCode type status customerAddress attendanceStatus actualArrivalAt consultationStartedAt consultationCompletedAt attendanceNotes attendanceUpdatedAt')
      .lean()
    : [];
  const byId = new Map(reports.map((report) => [String(report._id), report]));

  const items = rows.map((row) => {
    const groupReports = row.reportIds
      .map((id) => byId.get(String(id)))
      .filter((report): report is NonNullable<typeof report> => Boolean(report))
      .sort((a, b) => (PENDING_STATUS_ORDER[a.status] ?? 2) - (PENDING_STATUS_ORDER[b.status] ?? 2)
        || new Date(b.updatedAt as Date).getTime() - new Date(a.updatedAt as Date).getTime());
    return {
      appointmentId: row._id,
      visitTypes: [...row.visitTypes].sort(),
      status: row.statuses.includes(VisitReportStatus.RETURNED) ? VisitReportStatus.RETURNED : VisitReportStatus.DRAFT,
      latestUpdate: row.latestUpdate,
      reports: groupReports,
    };
  });

  return { items, total, counts, page, limit, hasMore: page * limit < total };
}

async function repairPromotableOcularReportsForSalesStaff(salesStaffId: string) {
  const { canonicalAppointments } = await getCanonicalActiveOcularAppointmentsForSalesStaff(salesStaffId);

  for (const appointment of canonicalAppointments) {
    const serviceTypes = appointment.serviceTypes?.length
      ? appointment.serviceTypes
      : appointment.customerSiteDetails?.serviceTypes || [];

    await promoteConsultationReportsToOcularAppointment(
      appointment._id,
      appointment.sourceConsultationAppointmentId || appointment._id,
      appointment.customerId,
      appointment.salesStaffId!,
      serviceTypes,
    );
  }
}

// ── List Submitted (Engineer queue) ──

export async function listSubmitted(query: {
  page?: string;
  limit?: string;
}) {
  const page = parseInt(query.page || '1');
  const limit = Math.min(parseInt(query.limit || '20'), 100);
  const filter = { status: VisitReportStatus.SUBMITTED };

  const [reports, total] = await Promise.all([
    VisitReport.find(filter)
      .populate('customerId', 'firstName lastName email')
      .populate('salesStaffId', 'firstName lastName')
      .populate('appointmentId', 'date slotCode type status customerAddress attendanceStatus actualArrivalAt consultationStartedAt consultationCompletedAt attendanceNotes attendanceUpdatedAt')
      .sort({ updatedAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    VisitReport.countDocuments(filter),
  ]);

  return { items: reports, total, hasMore: page * limit < total };
}

// ── List All (Admin view) ──

export async function listAll(query: {
  status?: string;
  stage?: string;
  salesStaffId?: string;
  page?: string;
  limit?: string;
}) {
  const page = parseInt(query.page || '1');
  const limit = Math.min(parseInt(query.limit || '20'), 100);
  const baseFilter: Record<string, unknown> = { ...(await excludeCancelledDrafts()) };
  if (query.status) baseFilter.status = query.status;
  if (query.salesStaffId) baseFilter.salesStaffId = query.salesStaffId;
  const filter = await withStageFilter(baseFilter, query.stage);

  const [reports, total] = await Promise.all([
    VisitReport.find(filter)
      .populate('customerId', 'firstName lastName email')
      .populate('salesStaffId', 'firstName lastName')
      .populate('appointmentId', 'date slotCode type status customerAddress attendanceStatus actualArrivalAt consultationStartedAt consultationCompletedAt attendanceNotes attendanceUpdatedAt')
      .sort({ updatedAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    VisitReport.countDocuments(filter),
  ]);

  return { items: reports, total, hasMore: page * limit < total };
}

// ── Update Report (Sales Staff fills draft/returned) ──

export async function updateReport(
  reportId: string,
  input: UpdateVisitReportInput,
  salesStaffId: string,
  ip?: string,
  ua?: string,
) {
  const report = await VisitReport.findById(reportId);
  if (!report) throw AppError.notFound('Visit report not found');

  // Only the assigned sales staff can edit
  if (report.salesStaffId.toString() !== salesStaffId) {
    throw AppError.forbidden('You are not assigned to this visit report');
  }

  // Can only edit in DRAFT or RETURNED status
  if (![VisitReportStatus.DRAFT, VisitReportStatus.RETURNED].includes(report.status)) {
    throw AppError.badRequest('Visit report can only be edited in draft or returned status');
  }

  if (report.visitType === 'consultation') {
    const siblingSchedule = await VisitReport.findOne({
      appointmentId: report.appointmentId,
      visitType: 'consultation',
      _id: { $ne: report._id },
      recommendedOcularDate: { $exists: true, $ne: null },
      recommendedOcularSlot: { $exists: true, $ne: null },
    }).select('recommendedOcularDate recommendedOcularSlot recommendedOcularAddressId recommendedOcularAddress');

    if (siblingSchedule) {
      input.recommendedOcularDate = siblingSchedule.recommendedOcularDate as any;
      input.recommendedOcularSlot = siblingSchedule.recommendedOcularSlot;
      input.recommendedOcularAddressId = (siblingSchedule as any).recommendedOcularAddressId;
      input.recommendedOcularAddress = (siblingSchedule as any).recommendedOcularAddress;
    }
  }

  // Each item is tied to one booked design: never move a design onto another item or swap it.
  const incomingDesignId = input.selectedDesignTemplateId?.trim();
  if (incomingDesignId) {
    const ownsDifferentDesign = isNonEmptyString(report.selectedDesignTemplateId)
      && report.selectedDesignTemplateId !== incomingDesignId;
    const siblingOwnsDesign = !ownsDifferentDesign && report.selectedDesignTemplateId !== incomingDesignId
      && await VisitReport.exists({
        appointmentId: report.appointmentId,
        _id: { $ne: report._id },
        selectedDesignTemplateId: incomingDesignId,
      });
    if (ownsDifferentDesign || siblingOwnsDesign) {
      delete input.selectedDesignTemplateId;
      delete input.selectedDesignTemplateName;
      delete input.selectedDesignTemplateImageUrl;
    }
  }

  const changes: Record<string, unknown> = {};
  if (input.initialDesignNotes !== undefined) input.initialDesignNotes = cleanSalesNotes(input.initialDesignNotes);
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) {
      (report as any)[key] = value;
      changes[key] = value;
    }
  }

  if (report.visitType === 'consultation' && report.consultationOutcome === 'no_ocular') {
    report.recommendedOcularDate = undefined;
    report.recommendedOcularSlot = undefined;
    report.recommendedOcularAddressId = undefined;
    report.recommendedOcularAddress = undefined;
    changes.recommendedOcularDate = undefined;
    changes.recommendedOcularSlot = undefined;
    changes.recommendedOcularAddressId = undefined;
    changes.recommendedOcularAddress = undefined;
  }

  await report.save();

  // Only the consultation report's notes represent the appointment stage, so only
  // those are mirrored onto the appointment and its sibling reports. The ocular
  // report keeps its own notes — the two only get combined when a project is created.
  if (input.initialDesignNotes !== undefined && report.visitType === 'consultation') {
    await syncAppointmentSalesNotes(String(report.appointmentId), input.initialDesignNotes);
  }

  await AuditLog.create({
    action: AuditAction.VISIT_REPORT_UPDATED,
    actorId: salesStaffId,
    targetType: 'visit_report',
    targetId: report._id,
    details: changes,
    ipAddress: ip,
    userAgent: ua,
  });

  return populateVisitReportDetail(VisitReport.findById(report._id));
}

// ── Submit Report (Sales Staff → Engineer) ──

export async function submitReport(
  reportId: string,
  salesStaffId: string,
  ip?: string,
  ua?: string,
) {
  // An ocular visit scheduled from this report keeps the sales staff's day locked until it is saved.
  return withSalesDayLocks((locks) => submitReportLocked(reportId, salesStaffId, locks, ip, ua));
}

async function submitReportLocked(
  reportId: string,
  salesStaffId: string,
  locks: SalesDayLocks,
  ip?: string,
  ua?: string,
) {
  const report = await VisitReport.findById(reportId);
  if (!report) throw AppError.notFound('Visit report not found');

  if (report.salesStaffId.toString() !== salesStaffId) {
    throw AppError.forbidden('You are not assigned to this visit report');
  }

  // Ensure the linked appointment is in a valid status before allowing submission
  const appt = await Appointment.findById(report.appointmentId);
  if (!appt) throw AppError.notFound('Linked appointment not found');
  // Submitting the report completes the visit, so it can't happen before the visit day.
  assertAppointmentDayReached(appt.date, 'submit this visit report');
  await synchronizeConsultationAttendanceByTime(appt);

  const isConsultationReport = report.visitType === 'consultation';
  const hasRecommendedOcularSchedule = Boolean(report.recommendedOcularDate && report.recommendedOcularSlot);
  const hasRecommendedOcularAddress = Boolean(
    report.recommendedOcularAddress
    && typeof (report.recommendedOcularAddress as any).lat === 'number'
    && typeof (report.recommendedOcularAddress as any).lng === 'number'
    && (report.recommendedOcularAddress as any).formattedAddress,
  );
  const consultationOutcome = report.consultationOutcome as 'schedule_ocular' | 'no_ocular' | undefined;
  const bypassAttendanceForOcular = consultationOutcome === 'schedule_ocular';
  const saveSourceAppointment = () => (
    bypassAttendanceForOcular
      ? appt.save({ validateBeforeSave: false })
      : appt.save()
  );

  let siblingConsultationReportsSubmitted = false;

  if (isConsultationReport) {
    const attendanceStatus = appt.attendanceStatus || AppointmentAttendanceStatus.SCHEDULED;
    if (attendanceStatus === AppointmentAttendanceStatus.NO_SHOW) {
      throw AppError.badRequest(
        'Consultation report cannot be submitted because the consultation was marked as No Show. Save notes only.',
        ErrorCode.VALIDATION_ERROR,
      );
    }
    if (attendanceStatus === AppointmentAttendanceStatus.RESCHEDULED) {
      throw AppError.badRequest(
        'Consultation report cannot be submitted because the consultation was marked as Rescheduled. Save notes only.',
        ErrorCode.VALIDATION_ERROR,
      );
    }
    if (attendanceStatus === AppointmentAttendanceStatus.CUSTOMER_DECLINED) {
      throw AppError.badRequest(
        'Consultation report cannot be submitted because the customer declined to proceed. Save notes only.',
        ErrorCode.VALIDATION_ERROR,
      );
    }
    // Check-in is no longer required to submit the consultation report (requested bypass);
    // no-show, rescheduled, and customer-declined consultations are still blocked above.
    if (!consultationOutcome) {
      throw AppError.badRequest(
        'Choose whether to schedule an ocular visit or proceed without ocular before submitting the consultation report.',
        ErrorCode.VALIDATION_ERROR,
      );
    }
    if (consultationOutcome === 'schedule_ocular' && !hasRecommendedOcularSchedule) {
      throw AppError.badRequest(
        'Select an ocular visit date and time before scheduling the ocular visit.',
        ErrorCode.VALIDATION_ERROR,
      );
    }
    if (consultationOutcome === 'schedule_ocular' && report.recommendedOcularDate && report.recommendedOcularSlot) {
      const ocularDate = report.recommendedOcularDate.toISOString().split('T')[0]!;
      assertOcularAfterConsultation(ocularDate, appt.date);
      // The ocular visit must not overlap anything else on the sales staff's or customer's day.
      const existingOcular = await Appointment.findOne({
        customerId: report.customerId,
        type: AppointmentType.OCULAR,
        sourceConsultationAppointmentId: appt._id,
        status: { $nin: [AppointmentStatus.COMPLETED, AppointmentStatus.CANCELLED, AppointmentStatus.NO_SHOW] },
      }).select('_id').lean();
      // With a pinned site only the visit's busy time (travel + 1.5 hr on site) must be free; without
      // one (the customer sends the address later) it still needs the staff's whole day.
      const pin = hasRecommendedOcularAddress ? report.recommendedOcularAddress as { lat: number; lng: number; formattedAddress?: string } : null;
      const pinnedSite = pin
        ? await resolveOcularVisitData(AppointmentType.OCULAR, pin.formattedAddress, { lat: pin.lat, lng: pin.lng })
        : null;
      await assertConsultationOcularSchedule({
        customerId: String(report.customerId),
        salesStaffId: String(report.salesStaffId),
        date: ocularDate,
        slotCode: report.recommendedOcularSlot,
        consultationAppointmentId: String(appt._id),
        existingOcularId: existingOcular?._id ? String(existingOcular._id) : undefined,
        locks,
        route: pinnedSite
          ? { travelDurationMinutes: pinnedSite.travelDurationMinutes, distanceKm: pinnedSite.distanceKm, customerLocation: pinnedSite.customerLocation }
          : undefined,
      });
    }
    // Reject sites outside mainland Luzon before the report or ocular appointment is saved.
    if (consultationOutcome === 'schedule_ocular' && hasRecommendedOcularAddress) {
      const pin = report.recommendedOcularAddress as any;
      await assertOcularLocationAccepted({ lat: pin.lat, lng: pin.lng });
    }
    if (consultationOutcome === 'no_ocular' && !report.noOcularReason?.trim()) {
      throw AppError.badRequest(
        'Explain why ocular is not needed before proceeding without ocular.',
        ErrorCode.VALIDATION_ERROR,
      );
    }
  }

  // Block submission for ocular visits with unpaid fees when the site is outside NCR.
  if (
    report.visitType === 'ocular' &&
    !appt.ocularFeeBreakdown?.isWithinNCR &&
    (appt.ocularFee || 0) > 0 &&
    !appt.ocularFeePaid
  ) {
    throw AppError.badRequest(
      'The ocular visit fee must be paid and verified before submitting this report.',
      ErrorCode.VALIDATION_ERROR,
    );
  }

  if (report.visitType === 'ocular') {
    const missingFields = getIncompleteOcularFields(report);
    if (missingFields.length > 0) {
      throw AppError.badRequest(
        `You have not yet provided information on: ${missingFields.join(', ')}.`,
        ErrorCode.VALIDATION_ERROR,
      );
    }
  }

  if (report.visitType === 'ocular' && appt.status !== AppointmentStatus.COMPLETED) {
    // Visits saved as "arrived" before arrival auto-started the visit count as started.
    if (appt.status === AppointmentStatus.ARRIVED_AT_SITE) appt.status = AppointmentStatus.IN_PROGRESS;
    if (appt.status !== AppointmentStatus.IN_PROGRESS) {
      throw AppError.badRequest(
        'Mark Arrived at Site first before submitting the final ocular report.',
        ErrorCode.VALIDATION_ERROR,
      );
    }

    await completeOcularAppointmentForReport(appt, salesStaffId, ip, ua);
  }

  if (!isConsultationReport && appt.status !== AppointmentStatus.COMPLETED) {
    throw AppError.badRequest(
      'The appointment must be marked as complete before submitting reports',
      ErrorCode.VALIDATION_ERROR,
    );
  }

  if (isConsultationReport && consultationOutcome === 'no_ocular') {
    report.recommendedOcularDate = undefined;
    report.recommendedOcularSlot = undefined;
    report.recommendedOcularAddressId = undefined;
    report.recommendedOcularAddress = undefined;
  }

  const alreadySubmittedConsultation = isConsultationReport && report.status === VisitReportStatus.SUBMITTED;

  if (alreadySubmittedConsultation && consultationOutcome === 'no_ocular') {
    await report.save();
    await submitSiblingConsultationReports(report, appt, salesStaffId, ip, ua);
    return populateVisitReportDetail(VisitReport.findById(report._id));
  }

  if (!alreadySubmittedConsultation) {
    visitReportStateMachine.assertTransition(report.status, VisitReportStatus.SUBMITTED);

    report.status = VisitReportStatus.SUBMITTED;
    report.submittedAt = new Date();
    await report.save();

    await AuditLog.create({
      action: AuditAction.VISIT_REPORT_SUBMITTED,
      actorId: salesStaffId,
      targetType: 'visit_report',
      targetId: report._id,
      ipAddress: ip,
      userAgent: ua,
    });
  } else {
    await report.save();
  }

  if (isConsultationReport) {
    // Submitting the consultation report is what finishes the consultation.
    const finishedAt = new Date();
    const consultationStatusBefore = appt.status;
    const attendanceStatusBefore = appt.attendanceStatus || AppointmentAttendanceStatus.SCHEDULED;
    appt.attendanceStatus = AppointmentAttendanceStatus.COMPLETED;
    appt.consultationStartedAt ||= finishedAt;
    appt.consultationCompletedAt = finishedAt;
    appt.attendanceUpdatedAt = finishedAt;
    appt.attendanceUpdatedBy = salesStaffId as unknown as Types.ObjectId;

    // Record the consultation outcome independently of project creation.
    const serviceLabel = report.serviceTypeCustom || report.serviceType || 'General Fabrication';
    const formatOcularSlot = (slot: string) => {
      const h = parseInt(slot.split(':')[0]);
      return `${h > 12 ? h - 12 : h === 0 ? 12 : h}:00 ${h >= 12 ? 'PM' : 'AM'}`;
    };

    if (consultationOutcome === 'schedule_ocular') {
      const ocularDateInfo = report.recommendedOcularDate
        ? ` Recommended ocular date: ${report.recommendedOcularDate.toISOString().split('T')[0]}${report.recommendedOcularSlot ? ` at ${formatOcularSlot(report.recommendedOcularSlot)}` : ''}.`
        : '';
      await notifyRole(
        Role.APPOINTMENT_AGENT,
        NotificationCategory.APPOINTMENT,
        'Consultation Completed — Schedule Ocular',
        `Consultation report submitted for "${serviceLabel}".${ocularDateInfo} Schedule an ocular visit for the customer.`,
        `/appointments/${appt._id}`,
      );

      await createAndSendNotification(
        report.customerId,
        NotificationCategory.APPOINTMENT,
        'Consultation Complete',
        `Your consultation has been completed for "${serviceLabel}". An ocular visit will be scheduled next.`,
        `/appointments/${appt._id}`,
      );

      appt.consultationReportSubmitted = true;
      if (appt.status === AppointmentStatus.COMPLETED) {
        appointmentStateMachine.assertTransition(
          appt.status,
          AppointmentStatus.READY_FOR_OCULAR,
        );
        appt.status = AppointmentStatus.READY_FOR_OCULAR;
      }
      await saveSourceAppointment();

      const recommendedOcularDate = report.recommendedOcularDate
        ? report.recommendedOcularDate.toISOString().split('T')[0]
        : undefined;
      const recommendedOcularSlot = report.recommendedOcularSlot;

      await submitSiblingConsultationReports(report, appt, salesStaffId, ip, ua);
      siblingConsultationReportsSubmitted = true;

      const consultationServiceTypes = await getAppointmentVisitReportServiceTypes(report.appointmentId);
      const activeOcular = await Appointment.findOne({
        customerId: report.customerId,
        type: AppointmentType.OCULAR,
        sourceConsultationAppointmentId: appt._id,
        status: {
          $in: [
            AppointmentStatus.REQUESTED,
            AppointmentStatus.CONFIRMED,
            AppointmentStatus.PREPARING,
            AppointmentStatus.ON_THE_WAY,
            AppointmentStatus.ARRIVED_AT_SITE,
            AppointmentStatus.IN_PROGRESS,
            AppointmentStatus.RESCHEDULE_REQUESTED,
            AppointmentStatus.READY_FOR_OCULAR,
          ],
        },
      }).sort({ updatedAt: -1, createdAt: -1 });

      let ocularAppointment = activeOcular;
      const ocularServiceTypeCustom = report.serviceTypeCustom || appt.serviceTypeCustom;
      const ocularSelectedDesign = selectedDesignSnapshot(report, appt);

      if (!ocularAppointment) {
        // The sales staff who recommended this already owns it, so it's created
        // confirmed — no separate agent/customer confirmation step is needed.
        ocularAppointment = await Appointment.create({
          customerId: report.customerId,
          type: AppointmentType.OCULAR,
          date: recommendedOcularDate!,
          slotCode: recommendedOcularSlot!,
          status: AppointmentStatus.CONFIRMED,
          confirmedBy: report.salesStaffId,
          salesStaffId: report.salesStaffId,
          bookedBy: report.salesStaffId,
          sourceConsultationAppointmentId: appt._id,
          sourceConsultationReportId: report._id,
          serviceTypes: consultationServiceTypes,
          serviceTypeCustom: appt.serviceTypeCustom,
          ...ocularSelectedDesign,
          customerSiteDetails: {
            serviceTypes: consultationServiceTypes,
            serviceTypeCustom: appt.serviceTypeCustom,
          },
          customerNotes: `Ocular follow-up scheduled from consultation report ${report._id}`,
        });

        await AuditLog.create({
          action: AuditAction.APPOINTMENT_CREATED,
          actorId: salesStaffId,
          targetType: 'appointment',
          targetId: ocularAppointment._id,
          details: {
            triggeredBy: 'system',
            reason: 'consultation_report_recommended_ocular',
            sourceVisitReportId: report._id,
          },
          ipAddress: ip,
          userAgent: ua,
        });
      } else {
        let changedExistingOcular = false;
        const previousOcularDate = ocularAppointment.date;
        const previousOcularSlot = ocularAppointment.slotCode;

        if (recommendedOcularDate && ocularAppointment.date !== recommendedOcularDate) {
          ocularAppointment.date = recommendedOcularDate;
          changedExistingOcular = true;
        }
        if (recommendedOcularSlot && ocularAppointment.slotCode !== recommendedOcularSlot) {
          ocularAppointment.slotCode = recommendedOcularSlot as any;
          changedExistingOcular = true;
        }
        if (!ocularAppointment.salesStaffId) {
          ocularAppointment.salesStaffId = report.salesStaffId;
          changedExistingOcular = true;
        }
        if (!ocularAppointment.bookedBy) {
          ocularAppointment.bookedBy = report.salesStaffId;
          changedExistingOcular = true;
        }
        if (ocularAppointment.sourceConsultationAppointmentId?.toString() !== appt._id.toString()) {
          ocularAppointment.sourceConsultationAppointmentId = appt._id;
          changedExistingOcular = true;
        }
        if (ocularAppointment.sourceConsultationReportId?.toString() !== report._id.toString()) {
          ocularAppointment.sourceConsultationReportId = report._id;
          changedExistingOcular = true;
        }
        if (consultationServiceTypes.length > 0 && !sameServiceTypes(ocularAppointment.serviceTypes, consultationServiceTypes)) {
          ocularAppointment.serviceTypes = consultationServiceTypes;
          changedExistingOcular = true;
        }
        if (!ocularAppointment.serviceTypeCustom && ocularServiceTypeCustom) {
          ocularAppointment.serviceTypeCustom = ocularServiceTypeCustom;
          changedExistingOcular = true;
        }
        if (syncSelectedDesign(ocularAppointment, ocularSelectedDesign)) {
          changedExistingOcular = true;
        }
        if (!ocularAppointment.customerSiteDetails) {
          ocularAppointment.customerSiteDetails = {
            serviceTypes: consultationServiceTypes,
            serviceTypeCustom: ocularServiceTypeCustom,
          };
          changedExistingOcular = true;
        } else {
          if (consultationServiceTypes.length > 0 && !sameServiceTypes(ocularAppointment.customerSiteDetails.serviceTypes, consultationServiceTypes)) {
            ocularAppointment.customerSiteDetails.serviceTypes = consultationServiceTypes;
            changedExistingOcular = true;
          }
          if (!ocularAppointment.customerSiteDetails.serviceTypeCustom && ocularServiceTypeCustom) {
            ocularAppointment.customerSiteDetails.serviceTypeCustom = ocularServiceTypeCustom;
            changedExistingOcular = true;
          }
        }

        if (changedExistingOcular) {
          await ocularAppointment.save();
        }
        if (previousOcularDate !== ocularAppointment.date || previousOcularSlot !== ocularAppointment.slotCode) {
          await AuditLog.create({
            action: AuditAction.APPOINTMENT_RESCHEDULED,
            actorId: salesStaffId,
            targetType: 'appointment',
            targetId: ocularAppointment._id,
            details: {
              reason: 'consultation_report_recommended_ocular',
              oldDate: previousOcularDate,
              oldSlotCode: previousOcularSlot,
              newDate: ocularAppointment.date,
              newSlotCode: ocularAppointment.slotCode,
              sourceVisitReportId: report._id,
            },
            ipAddress: ip,
            userAgent: ua,
          });
        }
      }

      if (hasRecommendedOcularAddress) {
        await applyRecommendedOcularAddress(
          ocularAppointment,
          report.recommendedOcularAddress as any,
        );
        await ocularAppointment.save();
      }
      await promoteConsultationReportsToOcularAppointment(
        ocularAppointment._id,
        appt._id,
        report.customerId,
        report.salesStaffId,
        consultationServiceTypes,
        report.linkedProjectId,
        report._id,
      );

      if (appt.status === AppointmentStatus.READY_FOR_OCULAR) {
        appointmentStateMachine.assertTransition(
          appt.status,
          AppointmentStatus.COMPLETED,
        );
        appt.status = AppointmentStatus.COMPLETED;
        await saveSourceAppointment();
      }

      const readableSlot = formatOcularSlot(recommendedOcularSlot!);
      // Also email the customer at these key ocular-visit moments — in-app
      // notifications alone are easy to miss if they're not actively using the app.
      const ocularCustomerUser = await User.findById(report.customerId).select('email');
      if (!hasRecommendedOcularAddress) {
        await createAndSendNotification(
          report.customerId,
          NotificationCategory.SYSTEM,
          'Action Required — Submit Ocular Site Pin & Address',
          `Your ocular visit is scheduled for ${recommendedOcularDate} at ${readableSlot}. Open this appointment to submit your exact map pin and complete site address. We will then confirm whether the visit is free within Metro Manila or requires an ocular fee.`,
          `/appointments/${ocularAppointment._id}`,
        );
        if (ocularCustomerUser?.email) {
          await sendOcularAddressNeededEmail(ocularCustomerUser.email, {
            date: recommendedOcularDate!,
            time: readableSlot,
            appointmentId: String(ocularAppointment._id),
          });
        }
        if (ocularAppointment.salesStaffId) {
          await createAndSendNotification(
            ocularAppointment.salesStaffId.toString(),
            NotificationCategory.APPOINTMENT,
            'Ocular Visit Scheduled — Customer Address Needed',
            `The ocular visit is scheduled for ${recommendedOcularDate} at ${readableSlot}. Waiting for the customer to add and pin the site address.`,
            `/appointments/${ocularAppointment._id}`,
          );
        }
      } else {
        const addressLine = ocularAppointment.formattedAddress || 'the selected project address';
        const requiresOcularFee = !ocularAppointment.ocularFeeBreakdown?.isWithinNCR && (ocularAppointment.ocularFee || 0) > 0;

        if (requiresOcularFee) {
          await createAndSendNotification(
            report.customerId,
            NotificationCategory.PAYMENT,
            'Ocular Visit Payment Required',
            `Your ocular visit for ${recommendedOcularDate} at ${readableSlot} uses ${addressLine}. Please pay the ocular fee of ₱${ocularAppointment.ocularFee?.toLocaleString()} to proceed.`,
            `/appointments/${ocularAppointment._id}/pay-ocular-fee`,
          );
          if (ocularCustomerUser?.email) {
            await sendOcularFeeDueEmail(ocularCustomerUser.email, {
              date: recommendedOcularDate!,
              time: readableSlot,
              address: addressLine,
              amount: `₱${ocularAppointment.ocularFee?.toLocaleString()}`,
              appointmentId: String(ocularAppointment._id),
            });
          }
        } else {
          await createAndSendNotification(
            report.customerId,
            NotificationCategory.APPOINTMENT,
            'Ocular Visit Scheduled',
            `Your ocular visit is scheduled for ${recommendedOcularDate} at ${readableSlot} at ${addressLine}. No ocular fee is required.`,
            `/appointments/${ocularAppointment._id}`,
          );
          if (ocularCustomerUser?.email) {
            await sendOcularVisitScheduledEmail(ocularCustomerUser.email, {
              date: recommendedOcularDate!,
              time: readableSlot,
              address: addressLine,
              appointmentId: String(ocularAppointment._id),
            });
          }
        }

        if (ocularAppointment.salesStaffId) {
          await createAndSendNotification(
            ocularAppointment.salesStaffId.toString(),
            NotificationCategory.APPOINTMENT,
            requiresOcularFee ? 'Ocular Address Selected - Payment Pending' : 'Ocular Address Selected',
            requiresOcularFee
              ? `The customer address is set for ${recommendedOcularDate} at ${readableSlot}. Waiting for ocular fee payment.`
              : `The customer address is set for ${recommendedOcularDate} at ${readableSlot}. You can finalize the ocular visit.`,
            `/appointments/${ocularAppointment._id}`,
          );
        }
      }

      if (appt.status !== AppointmentStatus.COMPLETED) {
        appointmentStateMachine.assertTransition(
          appt.status,
          AppointmentStatus.COMPLETED,
        );
        appt.status = AppointmentStatus.COMPLETED;
        await saveSourceAppointment();
      }
    } else {
      await createAndSendNotification(
        report.customerId,
        NotificationCategory.APPOINTMENT,
        'Consultation Complete',
        `Your consultation has been completed for "${serviceLabel}". The project will be created next, where any required ocular visit will be scheduled.`,
        `/appointments/${appt._id}`,
      );

      appt.consultationReportSubmitted = true;
      if (appt.status !== AppointmentStatus.COMPLETED) {
        appointmentStateMachine.assertTransition(
          appt.status,
          AppointmentStatus.COMPLETED,
        );
        appt.status = AppointmentStatus.COMPLETED;
        await saveSourceAppointment();
      } else {
        await saveSourceAppointment();
      }
    }

    if (!siblingConsultationReportsSubmitted) {
      await submitSiblingConsultationReports(report, appt, salesStaffId, ip, ua);
    }

    // Record that this report finished the consultation appointment (who and when).
    await AuditLog.create({
      action: AuditAction.APPOINTMENT_COMPLETED,
      actorId: salesStaffId,
      targetType: 'appointment',
      targetId: appt._id,
      details: {
        reason: 'consultation_report_submitted',
        visitReportId: report._id,
        consultationOutcome,
        fromStatus: consultationStatusBefore,
        toStatus: appt.status,
        previousAttendanceStatus: attendanceStatusBefore,
        attendanceStatus: AppointmentAttendanceStatus.COMPLETED,
      },
      ipAddress: ip,
      userAgent: ua,
    });
  } else {
    // Use the linked project, or the pending ocular draft for this appointment. Ocular visits
    // booked from a consultation have no project yet, so save a draft the sales staff can return to.
    let linkedProject = (report.linkedProjectId
      ? await Project.findById(report.linkedProjectId)
      : await Project.findOne({ visitReportId: report._id, customerId: report.customerId }))
      || await Project.findOne({ ocularAppointmentId: appt._id });
    if (!linkedProject) {
      linkedProject = await Project.create({
        appointmentId: appt.sourceConsultationAppointmentId,
        visitReportId: report._id,
        projectNumber: await generateProjectNumber(),
        customerId: report.customerId,
        salesStaffId: appt.salesStaffId || salesStaffId,
        title: `${readableServiceTitle(report.serviceType, report.serviceTypeCustom)} Project`,
        serviceType: report.serviceType || ServiceType.CUSTOM,
        serviceTypes: appt.serviceTypes?.length ? appt.serviceTypes : [report.serviceType || ServiceType.CUSTOM],
        serviceTypeCustom: report.serviceTypeCustom,
        siteAddress: appt.formattedAddress,
        status: ProjectStatus.DRAFT,
        contractStatus: ContractStatus.MISSING,
        ocularAppointmentId: appt._id,
      });
      // The system created this draft project from the ocular report: record it like any other.
      await AuditLog.create({
        action: AuditAction.PROJECT_CREATED,
        actorId: salesStaffId,
        targetType: 'project',
        targetId: linkedProject._id,
        details: {
          automatic: true,
          reason: 'ocular_report_submitted',
          ocularAppointmentId: appt._id,
          visitReportId: report._id,
        },
        ipAddress: ip,
        userAgent: ua,
      });
    }

    if (linkedProject) {
      // Update project with ocular data
      if (report.measurements) linkedProject.measurements = report.measurements;
      if (report.materials) linkedProject.materialType = report.materials;
      if (report.finishes) linkedProject.finishColor = report.finishes;
      if (report.notes) linkedProject.notes = report.notes;
      if (report.initialDesignKeys?.length) linkedProject.initialDesignKeys = report.initialDesignKeys;
      if (report.initialDesignNotes !== undefined) linkedProject.initialDesignNotes = cleanSalesNotes(report.initialDesignNotes);
      if (report.initialDesignKeys?.length || report.initialDesignNotes?.trim()) {
        linkedProject.designReviewStatus = linkedProject.designReviewStatus === 'approved'
          ? 'approved'
          : 'pending';
      }
      if (report.siteConditions) (linkedProject as any).siteConditions = report.siteConditions;
      linkedProject.mediaKeys = [...(linkedProject.mediaKeys || []), ...report.photoKeys, ...report.sketchKeys, ...report.referenceImageKeys];
      if (appt.formattedAddress) linkedProject.siteAddress = appt.formattedAddress;
      // Point the project's visitReportId to the ocular report so the project page shows on-site data
      linkedProject.visitReportId = report._id;

      linkedProject.contractStatus = linkedProject.contractStatus || ContractStatus.MISSING;

      const submitProjectAfterOcular = Boolean(
        linkedProject.status === ProjectStatus.DRAFT
        && !linkedProject.ocularAppointmentId
        && linkedProject.contractStatus === ContractStatus.UPLOADED,
      );
      if (submitProjectAfterOcular) {
        linkedProject.status = ProjectStatus.SUBMITTED;
      }

      await linkedProject.save();
      const item = await upsertProjectItemFromVisitReport(linkedProject, report);
      item.status = linkedProject.status;
      await item.save();

      await AuditLog.create({
        action: AuditAction.PROJECT_UPDATED,
        actorId: salesStaffId,
        targetType: 'project',
        targetId: linkedProject._id,
        details: { triggeredBy: 'system', reason: 'ocular_report_submitted', visitReportId: reportId },
        ipAddress: ip,
        userAgent: ua,
      });

      if (submitProjectAfterOcular) {
        await createAndSendNotification(
          linkedProject.customerId,
          NotificationCategory.PROJECT,
          'Ocular Visit Complete',
          `The ocular visit for "${linkedProject.title}" is complete. Your project is now submitted for engineering.`,
          `/projects/${linkedProject._id}`,
        );
        await notifyRole(
          Role.ENGINEER,
          NotificationCategory.PROJECT,
          'New Project Submitted',
          `Project "${linkedProject.title}" completed its ocular visit and is ready for blueprint work.`,
          `/projects/${linkedProject._id}`,
        );
      } else if (linkedProject.contractStatus !== ContractStatus.UPLOADED) {
        await notifySalesContractUploadRequired(
          linkedProject,
          linkedProject.serviceType || linkedProject.title,
          'Ocular measurements have been submitted.',
        );
      }
    }
  }

  // Any report submitted on an ocular visit (ocular or carried-over consultation) may be the last
  // one; once all are in, the project moves to For Review on its own.
  if (appt.type === AppointmentType.OCULAR) {
    const { autoSendOcularProjectForReview } = await import('../projects/projects.service.js');
    await autoSendOcularProjectForReview(appt._id);
  }

  await notifyBookingAgentAppointmentSuccessful(appt);

  return populateVisitReportDetail(VisitReport.findById(report._id));
}

// ── Delete Report (Sales Staff removes an accidental extra report) ──

export async function deleteReport(
  reportId: string,
  salesStaffId: string,
  ip?: string,
  ua?: string,
) {
  const report = await VisitReport.findById(reportId);
  if (!report) throw AppError.notFound('Visit report not found');

  if (report.salesStaffId.toString() !== salesStaffId) {
    throw AppError.forbidden('You are not assigned to this visit report');
  }

  if (![VisitReportStatus.DRAFT, VisitReportStatus.RETURNED].includes(report.status)) {
    throw AppError.badRequest('Only draft or returned reports can be deleted');
  }

  const hasLinkedProject = await Project.exists({ visitReportId: report._id });
  if (hasLinkedProject) {
    throw AppError.badRequest('Cannot delete a report that already has a linked project');
  }

  const reportCountForAppointment = await VisitReport.countDocuments({
    appointmentId: report.appointmentId,
  });

  if (reportCountForAppointment <= 1) {
    throw AppError.badRequest('At least one visit report must remain for this appointment');
  }

  const deletedId = report._id.toString();
  await report.deleteOne();

  await AuditLog.create({
    action: AuditAction.VISIT_REPORT_DELETED,
    actorId: salesStaffId,
    targetType: 'visit_report',
    targetId: report._id,
    details: {
      appointmentId: report.appointmentId.toString(),
      status: report.status,
    },
    ipAddress: ip,
    userAgent: ua,
  });

  return { deletedId };
}

// ── Return Report (Engineer → Sales Staff) ──

export async function returnReport(
  reportId: string,
  input: ReturnVisitReportInput,
  actorId: string,
  ip?: string,
  ua?: string,
) {
  const report = await VisitReport.findById(reportId);
  if (!report) throw AppError.notFound('Visit report not found');

  visitReportStateMachine.assertTransition(report.status, VisitReportStatus.RETURNED);

  report.status = VisitReportStatus.RETURNED;
  report.returnReason = input.reason;
  await report.save();

  await AuditLog.create({
    action: AuditAction.VISIT_REPORT_RETURNED,
    actorId,
    targetType: 'visit_report',
    targetId: report._id,
    details: { reason: input.reason },
    ipAddress: ip,
    userAgent: ua,
  });

  // Notify the sales staff
  await createAndSendNotification(
    report.salesStaffId,
    NotificationCategory.PROJECT,
    'Visit Report Returned',
    `Your visit report has been returned for revision. Reason: ${input.reason}`,
    `/visit-reports/${report._id}`,
  );

  return report;
}

export async function reopenReportForRepair(
  reportId: string,
  input: ReopenVisitReportInput,
  actorId: string,
  actorRoles: Role[],
  ip?: string,
  ua?: string,
) {
  const report = await VisitReport.findById(reportId);
  if (!report) throw AppError.notFound('Visit report not found');

  if (report.visitType !== 'ocular') {
    throw AppError.badRequest('Only ocular reports can be reopened for repair');
  }

  const isAdmin = actorRoles.includes(Role.ADMIN);
  const isAssignedSales = actorRoles.includes(Role.SALES_STAFF) && report.salesStaffId.toString() === actorId;
  if (!isAdmin && !isAssignedSales) {
    throw AppError.forbidden('Only the assigned sales staff or an admin can reopen this ocular report');
  }

  if (![VisitReportStatus.SUBMITTED, VisitReportStatus.COMPLETED].includes(report.status)) {
    throw AppError.badRequest('Only submitted or completed ocular reports can be reopened for repair');
  }

  const reason = input.reason.trim();
  report.status = VisitReportStatus.RETURNED;
  report.returnReason = reason;
  await report.save();

  await AuditLog.create({
    action: AuditAction.VISIT_REPORT_RETURNED,
    actorId,
    targetType: 'visit_report',
    targetId: report._id,
    details: { reason, reopenedForRepair: true },
    ipAddress: ip,
    userAgent: ua,
  });

  const linkedProject = report.linkedProjectId
    ? await Project.findById(report.linkedProjectId)
    : await Project.findOne({ visitReportId: report._id });

  if (linkedProject) {
    await notifyRole(
      Role.ADMIN,
      NotificationCategory.PROJECT,
      'Ocular Report Reopened for Repair',
      `Ocular report for project "${linkedProject.title}" was reopened for repair. Reason: ${reason}`,
      `/visit-reports/${report._id}`,
    );

    for (const engineerId of linkedProject.engineerIds) {
      await createAndSendNotification(
        engineerId,
        NotificationCategory.PROJECT,
        'Ocular Report Under Repair',
        `The ocular report for project "${linkedProject.title}" was reopened for repair. Engineering should wait for the corrected site data before relying on it.`,
        `/projects/${linkedProject._id}`,
      );
    }
  }

  if (isAdmin && report.salesStaffId.toString() !== actorId) {
    await createAndSendNotification(
      report.salesStaffId,
      NotificationCategory.PROJECT,
      'Ocular Report Reopened for Repair',
      `An admin reopened your ocular report for repair. Reason: ${reason}`,
      `/visit-reports/${report._id}`,
    );
  }

  return report;
}

// ── Mark as Completed (when engineer finishes blueprint from this report) ──

export async function markCompleted(
  reportId: string,
  actorId: string,
  ip?: string,
  ua?: string,
) {
  const report = await VisitReport.findById(reportId);
  if (!report) throw AppError.notFound('Visit report not found');

  visitReportStateMachine.assertTransition(report.status, VisitReportStatus.COMPLETED);

  report.status = VisitReportStatus.COMPLETED;
  await report.save();

  await AuditLog.create({
    action: AuditAction.VISIT_REPORT_COMPLETED,
    actorId,
    targetType: 'visit_report',
    targetId: report._id,
    ipAddress: ip,
    userAgent: ua,
  });

  return report;
}

import { z } from 'zod';
import { DeliveryType, ProjectStatus, SLOT_CODES } from '../../utils/constants.js';
import { updateVisitReportSchema } from '../visit-reports/visit-reports.validation.js';

const projectDetailsSchema = updateVisitReportSchema.pick({
  serviceTypeCustom: true,
  measurementUnit: true,
  lineItems: true,
  specifications: true,
  preferredDesign: true,
  customerRequirements: true,
  initialDesignKeys: true,
  initialDesignNotes: true,
  selectedDesignTemplateId: true,
  selectedDesignTemplateName: true,
  selectedDesignTemplateImageUrl: true,
  photoKeys: true,
  videoKeys: true,
  sketchKeys: true,
  referenceImageKeys: true,
});

const objectIdSchema = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid ID');

const additionalProjectItemSchema = projectDetailsSchema.omit({ initialDesignNotes: true }).extend({
  serviceType: z.string().trim().min(1).max(100),
  // The visit report this item came from (one item per customer-selected design).
  visitReportId: objectIdSchema.optional(),
  materials: z.string().trim().max(1000).optional(),
  finishes: z.string().trim().max(500).optional(),
});

const signedContractFileKeySchema = z.string()
  .min(1, 'Contract file is required')
  .refine((key) => key.startsWith('contracts/'), 'Contract file must be uploaded to the contracts folder')
  .refine(
    (key) => /\.(pdf|jpe?g|png)$/i.test(key),
    'Signed contract must be a PDF, JPG, JPEG, or PNG file',
  );

const ocularVisitSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid ocular visit date'),
  slotCode: z.enum(SLOT_CODES),
  // Sales staff pins the project site agreed with the customer face-to-face.
  customerLocation: z.object({
    lat: z.number().min(4.5, 'Location must be within the Philippines').max(21.5, 'Location must be within the Philippines'),
    lng: z.number().min(116, 'Location must be within the Philippines').max(127, 'Location must be within the Philippines'),
  }),
  formattedAddress: z.string().trim().max(500).optional(),
});

export const createProjectSchema = z.object({
  ...projectDetailsSchema.shape,
  customerId: z.string().regex(/^[a-f\d]{24}$/i, 'Invalid customer ID').optional(),
  appointmentId: z.string().regex(/^[a-f\d]{24}$/i, 'Invalid appointment ID').optional(),
  visitReportId: objectIdSchema.optional(),
  title: z.string().trim().min(1).max(100).optional(),
  serviceType: z.string().trim().min(1).max(100).optional(),
  serviceTypes: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
  additionalItems: z.array(additionalProjectItemSchema).max(20).optional(),
  deliveryType: z.nativeEnum(DeliveryType).optional(),
  description: z.string().trim().max(2000).optional(),
  siteAddress: z.string().trim().min(1).max(500).optional(),
  measurements: z.object({
    length: z.number().positive().optional(),
    width: z.number().positive().optional(),
    height: z.number().positive().optional(),
    area: z.number().positive().optional(),
    thickness: z.number().positive().optional(),
    unit: z.string().default('cm'),
  }).optional(),
  materialType: z.string().max(1000).optional(),
  finishColor: z.string().max(500).optional(),
  quantity: z.number().int().min(1).default(1),
  notes: z.string().max(2000).trim().optional(),
  // Every project is created with the contract the customer signed (also on direct API calls).
  contractFileKey: signedContractFileKeySchema,
  contractFileName: z.string().max(255).trim().optional(),
  contractContentType: z.string().max(100).trim().optional(),
  contractFileSize: z.number().int().positive().optional(),
  ocularVisit: ocularVisitSchema.optional(),
}).refine((input) => Boolean(input.customerId || input.appointmentId), {
  message: 'Select a customer for the project',
  path: ['customerId'],
});

// No staff choice (2026-12-02): the project's own sales staff (the appointment's) takes the visit;
// an appointment agent reassigns it afterwards. An old client's extra salesStaffId is stripped.
export const scheduleProjectOcularSchema = ocularVisitSchema;

export const finalizeOcularProjectSchema = createProjectSchema.refine((input) => !input.ocularVisit, {
  message: 'The ocular visit is already scheduled',
  path: ['ocularVisit'],
});

export const updateProjectSchema = z.object({
  title: z.string().min(1).max(100).trim().optional(),
  serviceType: z.string().min(1).max(100).trim().optional(),
  deliveryType: z.nativeEnum(DeliveryType).optional(),
  description: z.string().min(1).max(2000).trim().optional(),
  siteAddress: z.string().min(1).max(500).trim().optional(),
  measurements: z.object({
    length: z.number().positive().optional(),
    width: z.number().positive().optional(),
    height: z.number().positive().optional(),
    area: z.number().positive().optional(),
    thickness: z.number().positive().optional(),
    unit: z.string().default('cm'),
  }).optional(),
  materialType: z.string().max(100).optional(),
  finishColor: z.string().max(50).optional(),
  quantity: z.number().int().min(1).optional(),
  notes: z.string().max(2000).trim().optional(),
  estimatedCompletionDate: z.string().datetime().optional(),
});

export const assignEngineersSchema = z.object({
  engineerIds: z.array(z.string().min(1)).min(1),
});

export const reassignProjectSalesSchema = z.object({
  salesStaffId: z.string().min(1),
  reason: z.string().max(500).trim().optional(),
});

const staffId = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid staff ID');

export const assignFabricationSchema = z.object({
  fabricationLeadId: z.string().min(1),
  fabricationAssistantIds: z.array(z.string().min(1)).default([]),
  /**
   * The team the form showed (lead null = none yet). A save over a team that changed meanwhile,
   * e.g. the system's auto-assign, is refused with 409 instead of replacing it (no double assign).
   * Left out by older web builds.
   */
  expectedLeadId: staffId.nullable().optional(),
  expectedAssistantIds: z.array(staffId).max(20).optional(),
});

/** The lead fabricator's own assistants (the full list: checking adds, unchecking removes). */
export const updateFabricationAssistantsSchema = z.object({
  fabricationAssistantIds: z.array(staffId).max(10, 'Choose up to 10 assistants').default([]),
  /** The assistants the lead's form showed; a change made meanwhile is never overwritten. */
  expectedAssistantIds: z.array(staffId).max(20).optional(),
});

export const assignDeliveryCrewSchema = z.object({
  /** Installation crew; required for on-site installation only (delivery uses a third-party courier). */
  deliveryCrewIds: z.array(z.string().regex(/^[a-f\d]{24}$/i, 'Invalid staff ID')).max(20).default([]),
  /** Delivery / installation day (YYYY-MM-DD, Asia/Manila). */
  deliveryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Choose the delivery / installation date'),
});

export const transitionProjectSchema = z.object({
  status: z.nativeEnum(ProjectStatus),
  cancelReason: z.string().max(500).trim().optional(),
});

export const signContractSchema = z.object({
  signatureKey: z.string().min(1, 'Signature is required'),
});

export const signEngineerContractSchema = z.object({
  signatureKey: z.string().min(1, 'Engineer signature is required'),
});

export const uploadSignedContractSchema = z.object({
  contractFileKey: signedContractFileKeySchema,
  contractFileName: z.string().max(255).trim().optional(),
  contractContentType: z.string().max(100).trim().optional(),
  contractFileSize: z.number().int().positive().optional(),
});

export const reviewInitialDesignSchema = z.object({
  decision: z.enum(['approved', 'declined']),
  notes: z.string().max(2000).trim().optional(),
  projectItemId: z.string().min(1).optional(),
}).refine(
  (data) => data.decision !== 'declined' || Boolean(data.notes?.trim()),
  {
    message: 'Internal review notes are required when declining',
    path: ['notes'],
  },
);

export const resubmitInitialDesignSchema = z.object({
  initialDesignKeys: z.array(z.string()).max(10).optional(),
  initialDesignNotes: z.string().max(2000).trim().optional(),
  projectItemId: z.string().min(1).optional(),
}).refine(
  (data) => (data.initialDesignKeys?.length || 0) > 0 || !!data.initialDesignNotes,
  {
    message: 'Provide at least one design file or a note',
    path: ['initialDesignKeys'],
  },
);

export const backfillInitialDesignSchema = z.object({
  initialDesignKeys: z.array(z.string()).max(10).optional(),
  initialDesignNotes: z.string().max(2000).trim().optional(),
  backfillReason: z.string().min(10).max(2000).trim(),
}).refine(
  (data) => (data.initialDesignKeys?.length || 0) > 0 || !!data.initialDesignNotes,
  {
    message: 'Provide at least one design file or a note',
    path: ['initialDesignKeys'],
  },
);

export const selectPaymentPlanSchema = z.object({
  paymentType: z.enum(['full', 'installment']),
  projectItemId: z.string().min(1).optional(),
});

export const submitProjectReviewSchema = z.object({
  rating: z.number().int().min(1).max(5),
  comment: z.string().max(1200).trim().optional(),
});

export const skipProjectReviewSchema = z.object({
  reason: z.string().max(400).trim().optional(),
});

export type CreateProjectInput = z.infer<typeof createProjectSchema>;
export type UpdateProjectInput = z.infer<typeof updateProjectSchema>;
export type AssignEngineersInput = z.infer<typeof assignEngineersSchema>;
export type ReassignProjectSalesInput = z.infer<typeof reassignProjectSalesSchema>;
export type AssignFabricationInput = z.infer<typeof assignFabricationSchema>;
export type UpdateFabricationAssistantsInput = z.infer<typeof updateFabricationAssistantsSchema>;
export type AssignDeliveryCrewInput = z.infer<typeof assignDeliveryCrewSchema>;
export type TransitionProjectInput = z.infer<typeof transitionProjectSchema>;
export type SignContractInput = z.infer<typeof signContractSchema>;
export type SignEngineerContractInput = z.infer<typeof signEngineerContractSchema>;
export type UploadSignedContractInput = z.infer<typeof uploadSignedContractSchema>;
export type ReviewInitialDesignInput = z.infer<typeof reviewInitialDesignSchema>;
export type ResubmitInitialDesignInput = z.infer<typeof resubmitInitialDesignSchema>;
export type BackfillInitialDesignInput = z.infer<typeof backfillInitialDesignSchema>;
export type SelectPaymentPlanInput = z.infer<typeof selectPaymentPlanSchema>;
export type SubmitProjectReviewInput = z.infer<typeof submitProjectReviewSchema>;
export type SkipProjectReviewInput = z.infer<typeof skipProjectReviewSchema>;

export const recordDesignFeeSchema = z.object({
  method: z.enum(['cash', 'gcash', 'bank_transfer']),
  referenceNumber: z.string().trim().max(100).optional(),
  customerAcknowledgedInPerson: z.boolean().optional(),
}).refine((input) => input.method === 'cash' || Boolean(input.referenceNumber), {
  message: 'Enter the GCash or bank reference number',
  path: ['referenceNumber'],
});

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  projectFind: vi.fn(),
  projectCountDocuments: vi.fn(),
  projectItemFind: vi.fn(),
  projectItemBulkWrite: vi.fn(),
  blueprintAggregate: vi.fn(),
  appointmentFind: vi.fn(),
  planFind: vi.fn(),
}));

vi.mock('../../models/index.js', () => ({
  Project: {
    find: mocks.projectFind,
    countDocuments: mocks.projectCountDocuments,
  },
  ProjectItem: {
    find: mocks.projectItemFind,
    bulkWrite: mocks.projectItemBulkWrite,
  },
  Appointment: { find: mocks.appointmentFind },
  User: {},
  AuditLog: {},
  VisitReport: {},
}));
vi.mock('../../models/Payment.js', () => ({ PaymentPlan: { find: mocks.planFind } }));
vi.mock('../../models/Blueprint.js', () => ({ Blueprint: { aggregate: mocks.blueprintAggregate } }));
vi.mock('../notifications/socket.service.js', () => ({
  createAndSendNotification: vi.fn(), notifyRole: vi.fn(),
}));
vi.mock('../../services/contract.service.js', () => ({ generateAndUploadContract: vi.fn() }));
vi.mock('../uploads/upload.service.js', () => ({ generateDownloadUrl: vi.fn(), verifyFileExists: vi.fn() }));
vi.mock('../../utils/logger.js', () => ({ logger: { info: vi.fn(), error: vi.fn() } }));
vi.mock('../config/config.service.js', () => ({ getInstallmentConfig: vi.fn() }));
vi.mock('../../utils/projectNumber.js', () => ({ generateProjectNumber: vi.fn() }));
vi.mock('../fabrication/fabrication.service.js', () => ({ seedFabricationItems: vi.fn() }));

import { listProjects } from './projects.service.js';
import { ProjectStatus, Role } from '../../utils/constants.js';

function queryChain<T>(result: T) {
  const chain: Record<string, unknown> = {};
  for (const method of ['populate', 'sort', 'skip', 'limit', 'select']) {
    chain[method] = vi.fn(() => chain);
  }
  chain.lean = vi.fn().mockResolvedValue(result);
  return chain;
}

const planQuery = <T>(plans: T) => ({ select: () => ({ lean: () => ({ exec: vi.fn().mockResolvedValue(plans) }) }) });

describe('listProjects project-item fallback', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.planFind.mockReturnValue(planQuery([]));
  });

  it.each([Role.SALES_STAFF, Role.ENGINEER, Role.ADMIN])('filters initial-design declines before paging and counting while keeping %s scope', async (role) => {
    const chain = queryChain([]);
    mocks.projectFind.mockReturnValue(chain);
    mocks.projectCountDocuments.mockResolvedValue(0);

    await listProjects({ designReviewStatus: 'declined', page: '2', limit: '1' }, 'actor-1', [role]);

    const filter = {
      ...(role === Role.SALES_STAFF ? { salesStaffId: 'actor-1' } : role === Role.ENGINEER ? {
        $or: [{ engineerIds: 'actor-1' }, { status: ProjectStatus.SUBMITTED, engineerIds: { $size: 0 }, contractStatus: 'uploaded' }],
      } : {}),
      designReviewStatus: 'declined',
    };
    expect(mocks.projectFind).toHaveBeenCalledExactlyOnceWith(filter);
    expect(mocks.projectCountDocuments).toHaveBeenCalledExactlyOnceWith(filter);
    expect(chain.skip).toHaveBeenCalledWith(1);
    expect(chain.limit).toHaveBeenCalledWith(1);
  });

  it('keeps primary project details off a missing sibling item', async () => {
    const project = {
      _id: 'project-1',
      appointmentId: 'appointment-1',
      title: 'Kitchen Counter & Staircase',
      serviceType: 'kitchen_counter',
      serviceTypes: ['kitchen_counter', 'staircase'],
      status: ProjectStatus.SUBMITTED,
      measurements: { length: 240, unit: 'cm' },
      measurementUnit: 'cm',
      lineItems: [{ label: 'Counter', length: 240, quantity: 1 }],
      specifications: { materialsDesign: { steelGrade: '304' } },
      preferredDesign: 'Kitchen layout A',
      customerRequirements: 'Include sink cutout',
      selectedDesignTemplateId: 'kitchen-template',
      selectedDesignTemplateName: 'Kitchen template',
      selectedDesignTemplateImageUrl: '/kitchen-template.jpg',
      materialType: 'Stainless steel 304',
      finishColor: 'Brushed',
      notes: 'Kitchen-only note',
      initialDesignKeys: ['projects/initial-design/kitchen.pdf'],
      initialDesignNotes: 'Kitchen concept',
      mediaKeys: ['visit-photos/kitchen.jpg'],
    };
    mocks.projectFind.mockReturnValue(queryChain([project]));
    mocks.projectCountDocuments.mockResolvedValue(1);
    mocks.blueprintAggregate.mockResolvedValue([]);

    let insertedItems: Array<Record<string, unknown>> = [];
    mocks.projectItemFind
      .mockReturnValueOnce(queryChain([]))
      .mockImplementationOnce(() => queryChain(insertedItems));
    mocks.projectItemBulkWrite.mockImplementation(async (operations) => {
      insertedItems = operations.map((operation: any, index: number) => ({
        _id: `item-${index + 1}`,
        ...operation.updateOne.update.$setOnInsert,
      }));
      return {};
    });

    const result = await listProjects({}, 'admin-1', [Role.ADMIN]);

    expect(mocks.projectItemBulkWrite).toHaveBeenCalledOnce();
    expect(result.items[0]?.items).toHaveLength(2);

    const primaryItem = result.items[0]?.items?.find((item: any) => item.serviceType === 'kitchen_counter');
    const siblingItem = result.items[0]?.items?.find((item: any) => item.serviceType === 'staircase');
    expect(primaryItem).toMatchObject({
      measurements: project.measurements,
      lineItems: project.lineItems,
      customerRequirements: project.customerRequirements,
      notes: project.notes,
    });
    expect(siblingItem).toMatchObject({
      serviceType: 'staircase',
      title: 'Staircase',
      lineItems: [],
      initialDesignKeys: [],
      mediaKeys: [],
      designReviewStatus: 'not_required',
    });
    expect(siblingItem).not.toHaveProperty('measurements');
    expect(siblingItem).not.toHaveProperty('specifications');
    expect(siblingItem).not.toHaveProperty('customerRequirements');
    expect(siblingItem).not.toHaveProperty('notes');
    expect(mocks.appointmentFind).not.toHaveBeenCalled();
  });

  it('includes each ocular visit status with one batch lookup while preserving appointment IDs', async () => {
    const projects = [
      { _id: 'project-1', serviceType: 'railings', status: ProjectStatus.DRAFT, ocularAppointmentId: 'ocular-1' },
      { _id: 'project-2', serviceType: 'gates', status: ProjectStatus.DRAFT, ocularAppointmentId: 'ocular-2' },
      { _id: 'project-3', serviceType: 'doors', status: ProjectStatus.SUBMITTED },
    ];
    mocks.projectFind.mockReturnValue(queryChain(projects));
    mocks.projectCountDocuments.mockResolvedValue(3);
    mocks.projectItemFind.mockReturnValue(queryChain(projects.map((p) => ({ projectId: p._id, serviceType: p.serviceType }))));
    mocks.blueprintAggregate.mockResolvedValue([]);
    mocks.appointmentFind.mockReturnValue(queryChain([
      { _id: 'ocular-1', status: 'completed' },
      { _id: 'ocular-2', status: 'confirmed' },
    ]));

    const result = await listProjects({}, 'sales-1', [Role.SALES_STAFF]);
    expect(result.items[0]).toMatchObject({ ocularAppointmentId: 'ocular-1', ocularVisitStatus: 'completed' });
    expect(result.items[1]).toMatchObject({ ocularAppointmentId: 'ocular-2', ocularVisitStatus: 'confirmed' });
    expect(result.items[2].ocularVisitStatus).toBeUndefined();
    expect(mocks.appointmentFind).toHaveBeenCalledOnce();
    expect(mocks.appointmentFind).toHaveBeenCalledWith({ _id: { $in: ['ocular-1', 'ocular-2'] } });
  });

  it('tells each project which payment plan the customer chose, with one batch lookup (QA 2026-12-03)', async () => {
    const projects = [
      { _id: 'full-1', serviceType: 'railings', status: ProjectStatus.PAYMENT_PENDING },
      { _id: 'inst-1', serviceType: 'gates', status: ProjectStatus.PAYMENT_PENDING },
      { _id: 'mixed-1', serviceType: 'doors', status: ProjectStatus.PAYMENT_PENDING },
      { _id: 'none-1', serviceType: 'stairs', status: ProjectStatus.APPROVED },
    ];
    mocks.projectFind.mockReturnValue(queryChain(projects));
    mocks.projectCountDocuments.mockResolvedValue(4);
    mocks.projectItemFind.mockReturnValue(queryChain(projects.map((p) => ({ projectId: p._id, serviceType: p.serviceType }))));
    mocks.blueprintAggregate.mockResolvedValue([]);
    mocks.planFind.mockReturnValue(planQuery([
      { projectId: 'full-1', isPayInFull: true },
      { projectId: 'inst-1', isPayInFull: false },
      { projectId: 'mixed-1', isPayInFull: true },
      { projectId: 'mixed-1', isPayInFull: false },
    ]));

    const result = await listProjects({}, 'customer-1', [Role.CUSTOMER]);

    expect(result.items.map((item: any) => item.paymentType)).toEqual(['full', 'installment', 'installment', null]);
    expect(mocks.planFind).toHaveBeenCalledOnce();
    expect(mocks.planFind).toHaveBeenCalledWith({ projectId: { $in: ['full-1', 'inst-1', 'mixed-1', 'none-1'] } });
  });

  it('lists every project of the customer, with or without a signed contract (user decision 2026-11-26)', async () => {
    mocks.projectFind.mockReturnValue(queryChain([]));
    mocks.projectCountDocuments.mockResolvedValue(0);
    mocks.projectItemFind.mockReturnValue(queryChain([]));
    mocks.blueprintAggregate.mockResolvedValue([]);
    mocks.appointmentFind.mockReturnValue(queryChain([]));

    await listProjects({ status: 'draft' }, 'customer-1', [Role.CUSTOMER]);

    // Only "their own": no contract or ocular condition.
    expect(mocks.projectFind).toHaveBeenCalledWith({ customerId: 'customer-1', status: 'draft' });
  });
});

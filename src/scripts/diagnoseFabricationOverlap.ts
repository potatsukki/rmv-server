/**
 * Read-only diagnostic for the fabrication team rules (QA 2026-11-28: "walang overlap, walang
 * double assign"). Run it on the server after a deploy:
 *
 *   npx tsx src/scripts/diagnoseFabricationOverlap.ts
 *
 * Problems:
 * - a fabricator on two or more projects still in the workshop;
 * - a person twice on one team;
 * - a project the system assigned more than once.
 *
 * For information only:
 * - paid projects waiting for a fabricator;
 * - reserved teams (QA 2026-11-30: a lead chosen before the start): paid ones waiting for their
 *   busy lead, and unpaid ones (these make nobody busy);
 * - workshop projects whose lead is inactive, On Leave or Unavailable.
 *
 * Only reads; it never writes to the database.
 */
import mongoose from 'mongoose';
import { connectDB } from '../config/database.js';
import { Project, User } from '../models/index.js';
import { ProjectStatus, StaffAvailabilityStatus } from '../utils/constants.js';
import { listProjectsWaitingForFabricator } from '../modules/projects/fabrication-auto-assign.js';
import { ACTIVE_FABRICATION_STATUSES, findWorkshopConflicts } from '../modules/projects/fabrication-scheduling.js';
import { paidProjectIds } from '../modules/projects/fabrication-start.js';
import { findFabricationTeamProblems } from '../modules/projects/fabrication-team-audit.js';

async function diagnoseFabricationOverlap() {
  await connectDB();
  const problems = await findFabricationTeamProblems();

  console.log('\nFabrication teams: one project in the workshop per fabricator, one assignment per project\n');
  if (!problems.overlaps.length && !problems.doubleOnTeam.length && !problems.repeatedAutoAssign.length) {
    console.log('No overlap: every fabricator has at most one project in the workshop, and no project was assigned twice.');
  }
  for (const overlap of problems.overlaps) {
    console.log(`OVERLAP  ${overlap.name} (${overlap.staffId}) is on ${overlap.projects.length} workshop projects: `
      + overlap.projects.map((project) => `${project.projectNumber ?? project.projectId} (${project.role})`).join(', '));
  }
  for (const double of problems.doubleOnTeam) {
    console.log(`DOUBLE   ${double.projectNumber ?? double.projectId}: ${double.problem === 'lead_is_assistant'
      ? 'the lead is also listed as an assistant'
      : 'an assistant is listed twice'}`);
  }
  for (const repeated of problems.repeatedAutoAssign) {
    console.log(`DOUBLE   ${repeated.projectNumber ?? repeated.projectId} was assigned automatically ${repeated.count} times`);
  }

  const waiting = await listProjectsWaitingForFabricator();
  console.log(`\nInfo: ${waiting.length} paid project(s) waiting for a fabricator${waiting.length
    ? `: ${waiting.map((project) => project.projectNumber ?? String(project._id)).join(', ')}` : ''}.`);

  // Reserved teams: a lead chosen before the start. Unpaid ones make nobody busy; a paid one waits
  // for its lead and starts when the lead's workshop project enters the configured deadline window or reaches Quality Check.
  const reserved = await Project.find({ status: ProjectStatus.PAYMENT_PENDING, fabricationLeadId: { $ne: null } })
    .select('projectNumber fabricationLeadId').lean();
  const paid = await paidProjectIds(reserved.map((project) => project._id));
  const reservedLeads = new Map((await User.find({ _id: { $in: reserved.map((project) => String(project.fabricationLeadId)) } })
    .select('firstName lastName').lean()).map((lead) => [String(lead._id), `${lead.firstName ?? ''} ${lead.lastName ?? ''}`.trim()]));
  const unpaid = reserved.filter((project) => !paid.has(String(project._id)));
  console.log(`Info: ${unpaid.length} team(s) reserved before payment (not counted as busy)${unpaid.length
    ? `: ${unpaid.map((project) => `${project.projectNumber ?? String(project._id)} (lead ${reservedLeads.get(String(project.fabricationLeadId)) || 'unknown'})`).join(', ')}` : ''}.`);
  for (const project of reserved.filter((item) => paid.has(String(item._id)))) {
    const leadId = String(project.fabricationLeadId);
    const [blocking] = await findWorkshopConflicts(String(project._id), [leadId]);
    console.log(`Info: ${project.projectNumber ?? String(project._id)} is paid and waits for its lead ${reservedLeads.get(leadId) || leadId}${blocking
      ? `, who is on ${blocking.projectNumber ?? blocking.projectId} until it enters the configured deadline window or reaches Quality Check.`
      : ', who is free now: it starts on the next minute sweep.'}`);
  }

  const active = await Project.find({ status: { $in: ACTIVE_FABRICATION_STATUSES }, fabricationLeadId: { $ne: null } })
    .select('projectNumber fabricationLeadId').lean();
  const leadIds = active.map((project) => project.fabricationLeadId).filter(Boolean).map(String);
  const leads = await User.find({ _id: { $in: leadIds } })
    .select('firstName lastName isActive availabilityStatus').lean();
  const away = new Map(leads
    .filter((lead) => !lead.isActive || [StaffAvailabilityStatus.ON_LEAVE, StaffAvailabilityStatus.UNAVAILABLE].includes(lead.availabilityStatus as StaffAvailabilityStatus))
    .map((lead) => [String(lead._id), `${lead.firstName ?? ''} ${lead.lastName ?? ''}`.trim() + (lead.isActive ? ` (${lead.availabilityStatus})` : ' (inactive)')]));
  for (const project of active) {
    const lead = away.get(String(project.fabricationLeadId));
    if (lead) console.log(`Info: ${project.projectNumber}: the lead ${lead} cannot work on it now; the engineer or admin can change the team.`);
  }

  const problemCount = problems.overlaps.length + problems.doubleOnTeam.length + problems.repeatedAutoAssign.length;
  if (problemCount) process.exitCode = 2;
}

diagnoseFabricationOverlap()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());

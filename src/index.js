// Every function module in manifest.yml points at an export from this file. Each is wrapped so
// the settings saved on the admin page are loaded before it runs (see src/lib/settings.js).
import { withSettings } from './lib/settings';
import { handler as panelResolver } from './handlers/resolver';
import { githubWebhook as webhook } from './handlers/webhook';
import { processBranchWork as branchWork } from './handlers/work';
import { finalisePr as finalise } from './handlers/finalise';
import { issueUpdated as updated } from './handlers/issueUpdated';
import {
  getReceipts as receipts, getRequirementCatalog as requirementCatalog, getDeliveredWork as deliveredWork,
  updateRequirementPage as updatePage, createRequirementPage as createPage,
} from './handlers/rovo';
import { adminHandler as admin } from './handlers/admin';
import { downstreamValidator as validator } from './handlers/validator';

export const handler = withSettings(panelResolver);
export const githubWebhook = withSettings(webhook);
export const processBranchWork = withSettings(branchWork);
export const finalisePr = withSettings(finalise);
export const issueUpdated = withSettings(updated);
export const getReceipts = withSettings(receipts);
export const getRequirementCatalog = withSettings(requirementCatalog);
export const getDeliveredWork = withSettings(deliveredWork);
export const updateRequirementPage = withSettings(updatePage);
export const createRequirementPage = withSettings(createPage);
export const adminHandler = withSettings(admin);
export const downstreamValidator = withSettings(validator);

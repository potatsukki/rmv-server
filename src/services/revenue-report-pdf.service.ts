import React from 'react';
import { readFile } from 'node:fs/promises';
import { renderToBuffer } from '@react-pdf/renderer';
import { logger } from '../utils/logger.js';
import { RevenueReportDocument, type RevenueReportPdfData } from './revenue-report.document.js';

// Copied next to the build by scripts/copy-static-assets.mjs (src/assets -> dist/assets).
const LOGO_URL = new URL('../assets/rmv-report-logo.png', import.meta.url);
let logoDataUri: Promise<string | null> | undefined;

/** The RMV logo as a data: URI, read once. A missing file only drops the logo from the PDF. */
export function loadReportLogo(url: URL = LOGO_URL): Promise<string | null> {
  if (url !== LOGO_URL) return readLogo(url);
  logoDataUri ??= readLogo(url);
  return logoDataUri;
}

async function readLogo(url: URL): Promise<string | null> {
  try {
    return `data:image/png;base64,${(await readFile(url)).toString('base64')}`;
  } catch (error) {
    logger.warn('Revenue report logo not found; the PDF is printed without it', error);
    return null;
  }
}

export async function generateRevenueReportPdf(data: Omit<RevenueReportPdfData, 'logoSrc'> & { logoSrc?: string | null }): Promise<Buffer> {
  const logoSrc = data.logoSrc === undefined ? await loadReportLogo() : data.logoSrc;
  const element = React.createElement(RevenueReportDocument, { data: { ...data, logoSrc } });
  return Buffer.from(await renderToBuffer(element as any));
}

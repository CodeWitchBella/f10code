import { LEGAL_URL } from "@t3tools/shared/distribution";

/** Whether `value` is the legal page, at any section of it. */
export function isLegalDocumentUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}` === LEGAL_URL;
}

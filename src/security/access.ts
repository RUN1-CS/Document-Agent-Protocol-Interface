// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 RUN1-CS

/**
 * Access-control seam (plan §9: "enforce existing document access permissions").
 *
 * The default policy allows everything, because the permission model of the legacy system is still an
 * open question (plan §12.6). Replace this object (e.g. query the legacy ACL tables, or check a role
 * claim passed by your gateway in `x-user-id`) and every tool call is filtered automatically:
 *  - resolveDocument() calls canRead() before returning a document
 *  - search / similarity results pass through filterDocumentIds() before they reach the agent
 */
export interface DocumentRef {
  id: number;
  source_id: string;
  document_type: string | null;
}

export interface AccessPolicy {
  canRead(actor: string | null, document: DocumentRef): Promise<boolean>;
  filterDocumentIds(
    actor: string | null,
    documentIds: number[],
  ): Promise<number[]>;
}

export const accessPolicy: AccessPolicy = {
  async canRead() {
    return true;
  },
  async filterDocumentIds(_actor, documentIds) {
    return documentIds;
  },
};
